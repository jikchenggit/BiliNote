"""
BiliNote 内置模块：1080p 视频暂停框选视觉问答 (VLM) + 课程级自演进 LLM Wiki 引擎
- 统一复用 BiliNote 前端「设置 → 模型供应商」与「多模型角色分工」（VLM / Wiki 编译 / Wiki 对话）
- 支持按课程隔离 Wiki 知识库（默认课程 kcsm 复用根目录，保持已有词条平滑兼容）
- 支持一键导出 Obsidian 知识包 (.zip)
"""
import io
import os
import re
import json
import zipfile
import mimetypes
import threading
from datetime import datetime
from pathlib import Path
from typing import Optional
from urllib.parse import quote

from dotenv import load_dotenv
from fastapi import APIRouter, HTTPException, UploadFile, File, Form, BackgroundTasks, Query
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field
from openai import OpenAI
from pypdf import PdfReader
from pptx import Presentation

from app.db.provider_dao import get_enabled_providers, get_provider_by_id
from app.db.model_dao import get_all_models
from app.services.storage_config_manager import StorageConfigManager
from app.services.ai_roles_manager import AIRolesConfigManager

load_dotenv()

router = APIRouter(prefix="/api/ext", tags=["Wiki-And-VLM"])

wiki_lock = threading.Lock()
_storage_mgr = StorageConfigManager()
_roles_mgr = AIRolesConfigManager()

# 摄入任务进度追踪（按时间倒序保留最近 30 条）
_ingest_jobs: list[dict] = []
_jobs_lock = threading.Lock()
_paused_wiki_jobs: set[str] = set()
_cancelled_wiki_jobs: set[str] = set()
_wiki_pause_cond = threading.Condition()


class _WikiJobCancelled(Exception):
    pass


def _wait_if_wiki_paused(job_id: Optional[str], resume_stage: str, resume_progress: int, resume_message: str) -> None:
    if not job_id:
        return
    was_paused = False
    with _wiki_pause_cond:
        if job_id in _cancelled_wiki_jobs:
            raise _WikiJobCancelled()
        while job_id in _paused_wiki_jobs:
            if job_id in _cancelled_wiki_jobs:
                raise _WikiJobCancelled()
            if not was_paused:
                was_paused = True
                _update_job(job_id, stage="paused", message="已暂停摄入，点击「继续」恢复")
            _wiki_pause_cond.wait(timeout=1.0)
        if job_id in _cancelled_wiki_jobs:
            raise _WikiJobCancelled()
    if was_paused:
        _update_job(job_id, stage=resume_stage, progress=resume_progress, message=resume_message)


def _create_job(course: str, filename: str) -> str:
    import uuid
    job_id = uuid.uuid4().hex[:10]
    now = datetime.now().strftime("%H:%M:%S")
    job = {
        "id": job_id,
        "course": course,
        "filename": filename,
        "stage": "queued",
        "progress": 10,
        "message": "已加入摄入队列...",
        "touched_pages": [],
        "error": "",
        "created_at": now,
        "updated_at": now,
    }
    with _jobs_lock:
        _ingest_jobs.insert(0, job)
        del _ingest_jobs[30:]
    return job_id


def _update_job(job_id: str, **kwargs) -> None:
    with _jobs_lock:
        for j in _ingest_jobs:
            if j["id"] == job_id:
                j.update(kwargs)
                j["updated_at"] = datetime.now().strftime("%H:%M:%S")
                break


def safe_slug(name: str) -> str:
    return re.sub(r"[^\w\u4e00-\u9fa5-]", "_", name.strip())[:60] or "concept"


def _wiki_paths(course: str = "kcsm") -> tuple[Path, Path, Path, Path, Path]:
    """按课程动态读取当前配置的 Wiki 目录；默认课程 kcsm/default 复用根目录，兼容已有词条。"""
    base = Path(_storage_mgr.get_raw_config()["wiki_store_dir"])
    norm_course = (course or "").strip()
    if norm_course and norm_course.lower() not in {"default", "kcsm"}:
        store = base / "courses" / safe_slug(norm_course)
    else:
        store = base
    raw_dir = store / "raw"
    pages_dir = store / "wiki" / "pages"
    index_file = store / "wiki" / "index.md"
    log_file = store / "wiki" / "log.md"
    for d in (raw_dir, pages_dir):
        d.mkdir(parents=True, exist_ok=True)
    if not index_file.exists():
        title = norm_course or "KCSM"
        index_file.write_text(f"## {title} 课程自演进知识图谱总目录 (index.md)\n\n", encoding="utf-8")
    if not log_file.exists():
        log_file.write_text("## 知识库演进审计账本 (log.md)\n\n", encoding="utf-8")
    return store, raw_dir, pages_dir, index_file, log_file


# 启动时初始化默认目录
_wiki_paths()


def resolve_llm(
    provider_id: Optional[str] = None,
    model_name: Optional[str] = None,
    role: str = "chat",
) -> tuple[OpenAI, str]:
    """按「多模型角色分工 → 请求指定模型 → 数据库默认启用供应商」优先级解析 LLM。"""
    roles = _roles_mgr.get_roles()
    role_cfg = roles.get(role) or {}
    eff_provider_id = role_cfg.get("provider_id") or provider_id
    eff_model_name = role_cfg.get("model_name") or model_name

    provider = None
    if eff_provider_id:
        p = get_provider_by_id(eff_provider_id)
        if p and getattr(p, "api_key", None):
            provider = p

    if provider is None:
        for p in get_enabled_providers():
            if getattr(p, "api_key", None) and str(p.api_key).strip():
                provider = p
                break

    if provider is None:
        raise HTTPException(
            status_code=400,
            detail="尚未配置可用的模型供应商，请先在前端「设置 → 模型供应商」中添加并启用供应商及 API Key",
        )

    resolved_model = (eff_model_name or "").strip()
    if not resolved_model:
        all_models = get_all_models()
        matched = [m for m in all_models if m.provider_id == provider.id]
        if matched:
            resolved_model = matched[0].model_name
        elif all_models:
            resolved_model = all_models[0].model_name
        else:
            raise HTTPException(
                status_code=400,
                detail=f"供应商「{provider.name}」下未配置模型，请在「设置 → 模型供应商」中勾选或添加模型",
            )

    client = OpenAI(api_key=provider.api_key, base_url=provider.base_url)
    return client, resolved_model


def parse_courseware(path: Path) -> str:
    """解析不可变原始课件 (.pptx / .pdf / .md / .txt) 纯文本"""
    ext = path.suffix.lower()
    if ext == ".pptx":
        prs = Presentation(str(path))
        out = []
        for i, s in enumerate(prs.slides, 1):
            txt = [sh.text_frame.text.strip() for sh in s.shapes if sh.has_text_frame]
            for sh in (sh for sh in s.shapes if sh.has_table):
                txt.extend(" | ".join(c.text.strip() for c in r.cells) for r in sh.table.rows)
            if any(txt):
                out.append(f"[Slide {i}]\n" + "\n".join(filter(None, txt)))
        return "\n\n".join(out)
    if ext == ".pdf":
        return "\n\n".join(
            f"[Page {i + 1}]\n{p.extract_text() or ''}"
            for i, p in enumerate(PdfReader(str(path)).pages)
        )
    return path.read_text(encoding="utf-8-sig", errors="replace")


def commit_wiki_changes(data: dict, op_tag: str, course: str = "kcsm") -> list[str]:
    """原子更新 wiki/pages/*.md、刷新 index.md 目录并追加 log.md 审计记录"""
    if not data.get("should_update", True) or not data.get("pages"):
        return []
    touched = []
    with wiki_lock:
        _, _, pages_dir, index_file, log_file = _wiki_paths(course)
        catalog = {
            m.group(1): m.group(2)
            for line in index_file.read_text(encoding="utf-8").splitlines()
            if (m := re.match(r"^-\s*\[\[(.+?)\]\]\s*\|\s*(.+)$", line.strip()))
        }
        for p in data["pages"]:
            slug = safe_slug(p.get("slug") or "concept")
            body = (p.get("content") or "").strip()
            if body:
                (pages_dir / f"{slug}.md").write_text(body + "\n", encoding="utf-8")
                catalog[slug] = (p.get("summary") or "课程核心词条").replace("\n", " ").strip()
                touched.append(slug)

        index_file.write_text(
            "## 课程自演进知识图谱总目录 (index.md)\n\n"
            + "\n".join(f"- [[{k}]] | {catalog[k]}" for k in sorted(catalog))
            + "\n",
            encoding="utf-8",
        )
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        with open(log_file, "a", encoding="utf-8") as lf:
            lf.write(
                f"- [{ts}] [{op_tag}] {data.get('log_summary', '更新词条')} ({', '.join(touched)})\n"
            )
    return touched


def bg_ingest_doc(
    filename: str,
    text: str,
    provider_id: Optional[str] = None,
    model_name: Optional[str] = None,
    video_context: str = "",
    course: str = "kcsm",
    job_id: Optional[str] = None,
) -> None:
    """Ingest 算子：将原始课件（及关联的视频笔记）预编译为结构化双链 Wiki 词条并整理索引"""
    try:
        _wait_if_wiki_paused(job_id, "compiling", 40, f"已恢复，正在调用大模型编译《{filename}》...")
        if job_id:
            _update_job(job_id, stage="compiling", progress=40, message=f"正在调用大模型编译《{filename}》...")
        client, model = resolve_llm(provider_id, model_name, role="compile")
        _, _, _, index_file, _ = _wiki_paths(course)
        idx = index_file.read_text(encoding="utf-8")
        video_block = (
            f"\n\n配套视频笔记/转写上下文（请与课件内容交叉印证、合并提炼）：\n{video_context[:12000]}"
            if video_context.strip()
            else ""
        )
        prompt = (
            f"现有 Wiki 目录：\n{idx}\n\n新上传课件《{filename}》：\n{text[:22000]}{video_block}\n\n"
            "请提炼 3~8 个核心技术概念/命令/机制词条，用 [[词条名]] 建立交叉双链。"
            '输出 JSON：{"should_update": true, "log_summary": "编译摘要", '
            '"pages": [{"slug": "词条标识", "summary": "30字内定义", "content": "## 原理与约束\\n...\\n## 实操与关联\\n参见 [[其他词条]]"}]}'
        )
        r = client.chat.completions.create(
            model=model,
            temperature=0.2,
            response_format={"type": "json_object"},
            messages=[{"role": "user", "content": prompt}],
        )
        _wait_if_wiki_paused(job_id, "organizing", 80, "已恢复，正在写入双链词条并整理 index.md...")
        if job_id:
            _update_job(job_id, stage="organizing", progress=80, message="正在写入双链词条并整理 index.md...")
        touched = commit_wiki_changes(
            json.loads(r.choices[0].message.content),
            f"INGEST:{filename}",
            course=course,
        )
        # 自动整理更新总目录
        regenerate_index(course=course)
        if job_id:
            _update_job(
                job_id,
                stage="done",
                progress=100,
                message=f"摄入完成，已生成/更新 {len(touched)} 篇词条并整理总目录",
                touched_pages=touched,
            )
    except _WikiJobCancelled:
        if job_id:
            _update_job(job_id, stage="cancelled", message="已取消摄入")
        return
    except Exception as e:
        if job_id:
            _update_job(
                job_id,
                stage="failed",
                progress=100,
                message=f"摄入失败：{e}",
                error=str(e),
            )
        raise


def bg_evolve_from_qa(
    source: str,
    question: str,
    answer: str,
    provider_id: Optional[str] = None,
    model_name: Optional[str] = None,
    course: str = "kcsm",
) -> None:
    """Evolve 自演进算子：异步提炼学员高价值追问与排错案例，反哺写入 Wiki 词条"""
    client, model = resolve_llm(provider_id, model_name, role="chat")
    _, _, pages_dir, index_file, _ = _wiki_paths(course)
    idx = index_file.read_text(encoding="utf-8")
    hit_pages = "\n".join(
        f"=== [[{p.stem}]] ===\n{p.read_text(encoding='utf-8')}"
        for p in pages_dir.glob("*.md")
        if p.stem.lower() in (question + answer).lower()
    )[:8000]
    prompt = (
        f"现有目录：\n{idx}\n{hit_pages}\n\n来源：{source}\n提问：{question}\n解答：{answer}\n\n"
        '若该问答揭示了具体参数陷阱或排错方法，请保留原词条正文并增补『## 实战追问演进』章节（或新建词条）；无沉淀价值则返回 {"should_update": false}。'
        '输出 JSON：{"should_update": true, "log_summary": "演进摘要", "pages": [{"slug": "...", "summary": "...", "content": "完整Markdown"}]}'
    )
    r = client.chat.completions.create(
        model=model,
        temperature=0.2,
        response_format={"type": "json_object"},
        messages=[{"role": "user", "content": prompt}],
    )
    commit_wiki_changes(json.loads(r.choices[0].message.content), f"EVOLVE:{source}", course=course)


class FrameAskReq(BaseModel):
    lesson_title: str = ""
    timestamp_sec: float = 0.0
    subtitle_context: str = ""
    cropped_image_b64: str
    question: str = Field(..., min_length=2)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    course: str = "kcsm"


class WikiQueryReq(BaseModel):
    question: str = Field(..., min_length=2)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    note_context: str = ""
    course: str = "kcsm"


class WikiLintReq(BaseModel):
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    course: str = "kcsm"


class WikiNoteIngestReq(BaseModel):
    title: str = "当前视频笔记"
    content: str = Field(..., min_length=10)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    course: str = "kcsm"


@router.post("/wiki/ingest")
async def upload_courseware(
    bg: BackgroundTasks,
    files: list[UploadFile] = File(...),
    provider_id: Optional[str] = Form(default=None),
    model_name: Optional[str] = Form(default=None),
    video_context: str = Form(default=""),
    course: str = Form(default="kcsm"),
):
    resolve_llm(provider_id, model_name, role="compile")
    _, raw_dir, _, _, _ = _wiki_paths(course)
    names = []
    job_ids = []
    for f in files:
        name = Path(f.filename or "").name
        if Path(name).suffix.lower() not in {".pptx", ".pdf", ".md", ".txt"}:
            raise HTTPException(400, f"仅支持 .pptx/.pdf/.md/.txt 课件: {name}")
        job_id = _create_job(course, name)
        _update_job(job_id, stage="parsing", progress=20, message=f"正在保存并解析课件《{name}》...")
        dest = raw_dir / name
        dest.write_bytes(await f.read())
        parsed_text = parse_courseware(dest)
        bg.add_task(
            bg_ingest_doc,
            name,
            parsed_text,
            provider_id,
            model_name,
            video_context,
            course,
            job_id,
        )
        names.append(name)
        job_ids.append(job_id)
    return {"ingesting": names, "course": course, "job_ids": job_ids}


@router.post("/wiki/ingest-note")
def ingest_current_note(req: WikiNoteIngestReq, bg: BackgroundTasks):
    """将当前视频生成的笔记内容直接编译并入指定课程 Wiki"""
    resolve_llm(req.provider_id, req.model_name, role="compile")
    label = f"视频笔记-{req.title}"
    job_id = _create_job(req.course, label)
    bg.add_task(
        bg_ingest_doc,
        label,
        req.content,
        req.provider_id,
        req.model_name,
        "",
        req.course,
        job_id,
    )
    return {"ingesting": req.title, "course": req.course, "job_id": job_id}


@router.get("/wiki/jobs")
def list_ingest_jobs(course: str = Query(default="kcsm")):
    """获取当前课程的课件自动摄入进度任务列表"""
    with _jobs_lock:
        items = [dict(j) for j in _ingest_jobs if j["course"].lower() == (course or "kcsm").lower()]
    return {"jobs": items[:10]}


@router.post("/wiki/jobs/{job_id}/pause")
def pause_ingest_job(job_id: str):
    """暂停指定的 Wiki 摄入任务"""
    found = None
    with _jobs_lock:
        for j in _ingest_jobs:
            if j["id"] == job_id:
                found = j
                break
    if not found:
        raise HTTPException(404, "摄入任务不存在")
    if found["stage"] in ("done", "failed"):
        return {"job_id": job_id, "stage": found["stage"], "message": "任务已结束"}
    with _wiki_pause_cond:
        _paused_wiki_jobs.add(job_id)
        _wiki_pause_cond.notify_all()
    _update_job(job_id, stage="paused", message="已暂停摄入，点击「继续」恢复")
    return {"job_id": job_id, "stage": "paused"}


@router.post("/wiki/jobs/{job_id}/resume")
def resume_ingest_job(job_id: str):
    """恢复已暂停的 Wiki 摄入任务"""
    found = None
    with _jobs_lock:
        for j in _ingest_jobs:
            if j["id"] == job_id:
                found = j
                break
    if not found:
        raise HTTPException(404, "摄入任务不存在")
    with _wiki_pause_cond:
        _paused_wiki_jobs.discard(job_id)
        _wiki_pause_cond.notify_all()
    if found["stage"] == "paused":
        _update_job(job_id, stage="compiling", message="已恢复摄入，继续处理...")
    return {"job_id": job_id, "stage": "compiling"}


@router.post("/wiki/jobs/{job_id}/cancel")
def cancel_ingest_job(job_id: str):
    """取消指定的 Wiki 摄入任务（终止写入并标记为已取消）"""
    found = None
    with _jobs_lock:
        for j in _ingest_jobs:
            if j["id"] == job_id:
                found = j
                break
    if not found:
        raise HTTPException(404, "摄入任务不存在")
    if found["stage"] in ("done", "failed", "cancelled"):
        return {"job_id": job_id, "stage": found["stage"]}
    with _wiki_pause_cond:
        _cancelled_wiki_jobs.add(job_id)
        _paused_wiki_jobs.discard(job_id)
        _wiki_pause_cond.notify_all()
    _update_job(job_id, stage="cancelled", message="已取消摄入")
    return {"job_id": job_id, "stage": "cancelled"}


@router.delete("/wiki/raw/{filename}")
def delete_raw_file(filename: str, course: str = Query(default="kcsm")):
    """删除 raw/ 中的原始课件并自动刷新总目录，方便重新上传触发重新摄入"""
    _, raw_dir, _, _, log_file = _wiki_paths(course)
    safe_name = Path(filename).name
    p = (raw_dir / safe_name).resolve()
    if not p.exists() or p.parent != raw_dir.resolve():
        raise HTTPException(404, "原始课件不存在")
    p.unlink()
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with open(log_file, "a", encoding="utf-8") as lf:
        lf.write(f"- [{ts}] [DELETE-RAW] 删除原始课件《{safe_name}》\n")
    regenerate_index(course=course)
    return {"deleted": safe_name}


@router.post("/vlm/ask-frame")
def ask_cropped_frame(req: FrameAskReq, bg: BackgroundTasks):
    client, model = resolve_llm(req.provider_id, req.model_name, role="vlm")
    _, _, pages_dir, _, _ = _wiki_paths(req.course)
    ts = f"{int(req.timestamp_sec // 60):02d}:{int(req.timestamp_sec % 60):02d}"
    wiki_ctx = "\n".join(
        p.read_text(encoding="utf-8")[:1000]
        for p in pages_dir.glob("*.md")
        if p.stem.lower() in (req.question + req.subtitle_context).lower()
    )
    r = client.chat.completions.create(
        model=model,
        temperature=0.2,
        messages=[
            {
                "role": "system",
                "content": "你是课程视觉助教，结合框选截图、前后字幕与 Wiki 词条精准排错，引用概念用 [[词条名]]。",
            },
            {
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": req.cropped_image_b64}},
                    {
                        "type": "text",
                        "text": f"章节：{req.lesson_title}@{ts}\n字幕：{req.subtitle_context}\nWiki：{wiki_ctx}\n问题：{req.question}",
                    },
                ],
            },
        ],
    )
    ans = r.choices[0].message.content
    bg.add_task(
        bg_evolve_from_qa,
        f"{req.lesson_title}@{ts}",
        req.question,
        ans,
        req.provider_id,
        req.model_name,
        req.course,
    )
    return {"answer": ans, "model": model}


@router.get("/wiki/overview")
def get_overview(course: str = Query(default="kcsm")):
    store, raw_dir, pages_dir, index_file, log_file = _wiki_paths(course)
    return {
        "course": course,
        "store_path": str(store.resolve()),
        "index": index_file.read_text(encoding="utf-8"),
        "log": log_file.read_text(encoding="utf-8"),
        "pages": sorted(p.stem for p in pages_dir.glob("*.md")),
        "raw_files": sorted(p.name for p in raw_dir.iterdir() if p.is_file()),
    }


@router.post("/wiki/regenerate-index")
def regenerate_index(course: str = Query(default="kcsm")):
    """参考 obsidian-llm-wiki：扫描 pages/ 与 raw/ 重新生成结构化 index.md 总目录"""
    with wiki_lock:
        _, raw_dir, pages_dir, index_file, log_file = _wiki_paths(course)
        old_catalog = {
            m.group(1): m.group(2)
            for line in index_file.read_text(encoding="utf-8").splitlines()
            if (m := re.match(r"^-\s*\[\[(.+?)\]\]\s*\|\s*(.+)$", line.strip()))
        }
        pages = sorted(pages_dir.glob("*.md"))
        raws = sorted(p.name for p in raw_dir.iterdir() if p.is_file())

        page_lines = []
        for p in pages:
            slug = p.stem
            summary = old_catalog.get(slug)
            if not summary:
                for ln in p.read_text(encoding="utf-8").splitlines():
                    s = ln.strip().lstrip("-* ").strip()
                    if s and not s.startswith("#") and not s.startswith(">"):
                        summary = s[:60]
                        break
                summary = summary or "课程核心词条"
            page_lines.append(f"- [[{slug}]] | {summary}")

        raw_lines = [f"- `{name}`" for name in raws] or ["- （暂无上传课件）"]
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        new_index = (
            f"## {course} 课程自演进知识图谱总目录 (index.md)\n\n"
            f"> 共收录词条 **{len(pages)}** 篇 · 原始课件 **{len(raws)}** 份 · 更新于 `{ts}`\n\n"
            "### 📚 词条目录 (pages)\n\n"
            + ("\n".join(page_lines) if page_lines else "- （暂无词条）")
            + "\n\n### 📎 原始课件来源 (raw)\n\n"
            + "\n".join(raw_lines)
            + "\n"
        )
        index_file.write_text(new_index, encoding="utf-8")
        with open(log_file, "a", encoding="utf-8") as lf:
            lf.write(f"- [{ts}] [REGENERATE-INDEX] 重建总目录（{len(pages)} 篇词条，{len(raws)} 份课件）\n")
    return {"index": new_index, "pages_count": len(pages), "raw_count": len(raws)}


@router.get("/wiki/export-zip")
def export_wiki_zip(
    course: str = Query(default="kcsm"),
    include_raw: bool = Query(default=True),
):
    """一键打包当前课程的 Obsidian 知识包（index.md + log.md + pages/*.md + 可选 raw/*）"""
    _, raw_dir, pages_dir, index_file, log_file = _wiki_paths(course)
    buf = io.BytesIO()
    folder = safe_slug(course or "KCSM")
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        if index_file.exists():
            zf.write(index_file, f"{folder}/index.md")
        if log_file.exists():
            zf.write(log_file, f"{folder}/log.md")
        for p in sorted(pages_dir.glob("*.md")):
            zf.write(p, f"{folder}/pages/{p.name}")
        if include_raw:
            for r in sorted(raw_dir.iterdir()):
                if r.is_file():
                    zf.write(r, f"{folder}/raw/{r.name}")
    buf.seek(0)
    zip_name = f"{folder}-Obsidian-Wiki.zip"
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(zip_name)}"},
    )


@router.get("/wiki/page/{slug}")
def get_page(slug: str, course: str = Query(default="kcsm")):
    _, _, pages_dir, _, _ = _wiki_paths(course)
    p = pages_dir / f"{safe_slug(slug)}.md"
    if not p.exists():
        raise HTTPException(404, "词条尚未建页")
    return {"slug": p.stem, "content": p.read_text(encoding="utf-8")}


@router.get("/wiki/raw/{filename}")
def get_raw_file(filename: str, course: str = Query(default="kcsm")):
    """在线预览或下载 raw/ 中的原始课件（PDF 默认 inline 内嵌预览）"""
    _, raw_dir, _, _, _ = _wiki_paths(course)
    safe_name = Path(filename).name
    p = (raw_dir / safe_name).resolve()
    if not p.exists() or p.parent != raw_dir.resolve():
        raise HTTPException(404, "原始课件不存在")
    media_type, _ = mimetypes.guess_type(str(p))
    if p.suffix.lower() == ".pdf":
        media_type = "application/pdf"
    return FileResponse(
        path=str(p),
        media_type=media_type or "application/octet-stream",
        headers={"Content-Disposition": f"inline; filename*=UTF-8''{quote(safe_name)}"},
    )


@router.get("/wiki/raw-text/{filename}")
def get_raw_text(filename: str, course: str = Query(default="kcsm")):
    """提取 raw/ 中非 PDF 课件（.pptx/.md/.txt）的文本供阅读区预览"""
    _, raw_dir, _, _, _ = _wiki_paths(course)
    safe_name = Path(filename).name
    p = (raw_dir / safe_name).resolve()
    if not p.exists() or p.parent != raw_dir.resolve():
        raise HTTPException(404, "原始课件不存在")
    return {"filename": safe_name, "content": parse_courseware(p)}


@router.post("/wiki/query")
def query_wiki(req: WikiQueryReq, bg: BackgroundTasks):
    """Index-First 导航问答：先读 index.md 筛选目标页，综合解答后异步反哺"""
    client, model = resolve_llm(req.provider_id, req.model_name, role="chat")
    _, _, pages_dir, index_file, _ = _wiki_paths(req.course)
    idx = index_file.read_text(encoding="utf-8")
    pick = client.chat.completions.create(
        model=model,
        temperature=0,
        response_format={"type": "json_object"},
        messages=[
            {
                "role": "user",
                "content": f'从目录选出回答该问题最相关的最多5个词条名，输出 {{"slugs":[]}}：\n{idx}\n问题：{req.question}',
            }
        ],
    )
    slugs = json.loads(pick.choices[0].message.content).get("slugs") or []
    docs = "\n".join(
        f"=== [[{s}]] ===\n{(pages_dir / f'{safe_slug(s)}.md').read_text(encoding='utf-8')}"
        for s in slugs
        if (pages_dir / f"{safe_slug(s)}.md").exists()
    )
    note_block = f"\n\n当前视频笔记内容：\n{req.note_context[:8000]}" if req.note_context else ""
    ans = client.chat.completions.create(
        model=model,
        temperature=0.2,
        messages=[
            {
                "role": "user",
                "content": f"基于以下课程 Wiki 词条与当前视频笔记解答，引用 Wiki 概念处标注 [[词条名]]：\n{docs or idx}{note_block}\n\n问题：{req.question}",
            }
        ],
    ).choices[0].message.content
    bg.add_task(
        bg_evolve_from_qa,
        "Wiki全局提问",
        req.question,
        ans,
        req.provider_id,
        req.model_name,
        req.course,
    )
    return {"answer": ans, "cited": slugs, "model": model}


@router.post("/wiki/lint")
def lint_wiki(req: Optional[WikiLintReq] = None):
    """Lint 算子：全局扫描消除词条矛盾并补齐悬空双链页面"""
    pid = req.provider_id if req else None
    mname = req.model_name if req else None
    course = req.course if req else "kcsm"
    client, model = resolve_llm(pid, mname, role="compile")
    _, _, pages_dir, index_file, _ = _wiki_paths(course)
    idx = index_file.read_text(encoding="utf-8")
    body = "\n".join(
        f"=== [[{p.stem}]] ===\n{p.read_text(encoding='utf-8')[:1500]}"
        for p in sorted(pages_dir.glob("*.md"))[:20]
    )
    r = client.chat.completions.create(
        model=model,
        temperature=0.1,
        response_format={"type": "json_object"},
        messages=[
            {
                "role": "user",
                "content": f'巡检以下 Wiki，修复前后矛盾并补全悬空 [[词条]]，输出 JSON {{"should_update":true,"log_summary":"...","pages":[{{"slug":"...","summary":"...","content":"..."}}]}}：\n{idx}\n{body}',
            }
        ],
    )
    return {"updated": commit_wiki_changes(json.loads(r.choices[0].message.content), "LINT", course=course)}

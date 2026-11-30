"""
BiliNote 内置模块：1080p 视频暂停框选视觉问答 (VLM) + 自演进课程 Wiki 引擎
直接复用 BiliNote 前端「设置 → 模型供应商」中配置的供应商与模型（SQLite），无需额外配置独立 API Key。
"""
import os
import re
import json
import threading
from datetime import datetime
from pathlib import Path
from typing import Optional
from dotenv import load_dotenv
from urllib.parse import quote
from fastapi import APIRouter, HTTPException, UploadFile, File, Form, BackgroundTasks
from fastapi.responses import FileResponse
import mimetypes
from pydantic import BaseModel, Field
from openai import OpenAI
from pypdf import PdfReader
from pptx import Presentation

from app.db.provider_dao import get_enabled_providers, get_provider_by_id
from app.db.model_dao import get_all_models

load_dotenv()

router = APIRouter(prefix="/api/ext", tags=["Wiki-And-VLM"])

WIKI_STORE = Path(os.getenv("WIKI_STORE_DIR", "./data/wiki_store"))
RAW_DIR, PAGES_DIR = WIKI_STORE / "raw", WIKI_STORE / "wiki" / "pages"
INDEX_FILE, LOG_FILE = WIKI_STORE / "wiki" / "index.md", WIKI_STORE / "wiki" / "log.md"

for d in (RAW_DIR, PAGES_DIR):
    d.mkdir(parents=True, exist_ok=True)
if not INDEX_FILE.exists():
    INDEX_FILE.write_text("## 课程自演进知识图谱总目录 (index.md)\n\n", encoding="utf-8")
if not LOG_FILE.exists():
    LOG_FILE.write_text("## 知识库演进审计账本 (log.md)\n\n", encoding="utf-8")

wiki_lock = threading.Lock()


def resolve_llm(
    provider_id: Optional[str] = None,
    model_name: Optional[str] = None,
) -> tuple[OpenAI, str]:
    """统一复用 BiliNote 数据库中已配置的模型供应商与模型。"""
    provider = None
    if provider_id:
        p = get_provider_by_id(provider_id)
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

    resolved_model = (model_name or "").strip()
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


def safe_slug(name: str) -> str:
    return re.sub(r"[^\w\u4e00-\u9fa5-]", "_", name.strip())[:60] or "concept"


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


def commit_wiki_changes(data: dict, op_tag: str) -> list[str]:
    """原子更新 wiki/pages/*.md、刷新 index.md 目录并追加 log.md 审计记录"""
    if not data.get("should_update", True) or not data.get("pages"):
        return []
    touched = []
    with wiki_lock:
        catalog = {
            m.group(1): m.group(2)
            for line in INDEX_FILE.read_text(encoding="utf-8").splitlines()
            if (m := re.match(r"^-\s*\[\[(.+?)\]\]\s*\|\s*(.+)$", line.strip()))
        }
        for p in data["pages"]:
            slug = safe_slug(p.get("slug") or "concept")
            body = (p.get("content") or "").strip()
            if body:
                (PAGES_DIR / f"{slug}.md").write_text(body + "\n", encoding="utf-8")
                catalog[slug] = (p.get("summary") or "课程核心词条").replace("\n", " ").strip()
                touched.append(slug)

        INDEX_FILE.write_text(
            "## 课程自演进知识图谱总目录 (index.md)\n\n"
            + "\n".join(f"- [[{k}]] | {catalog[k]}" for k in sorted(catalog))
            + "\n",
            encoding="utf-8",
        )
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        with open(LOG_FILE, "a", encoding="utf-8") as lf:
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
) -> None:
    """Ingest 算子：将原始课件（及关联的视频笔记）预编译为结构化双链 Wiki 词条"""
    client, model = resolve_llm(provider_id, model_name)
    idx = INDEX_FILE.read_text(encoding="utf-8")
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
    commit_wiki_changes(json.loads(r.choices[0].message.content), f"INGEST:{filename}")


def bg_evolve_from_qa(
    source: str,
    question: str,
    answer: str,
    provider_id: Optional[str] = None,
    model_name: Optional[str] = None,
) -> None:
    """Evolve 自演进算子：异步提炼学员高价值追问与排错案例，反哺写入 Wiki 词条"""
    client, model = resolve_llm(provider_id, model_name)
    idx = INDEX_FILE.read_text(encoding="utf-8")
    hit_pages = "\n".join(
        f"=== [[{p.stem}]] ===\n{p.read_text(encoding='utf-8')}"
        for p in PAGES_DIR.glob("*.md")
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
    commit_wiki_changes(json.loads(r.choices[0].message.content), f"EVOLVE:{source}")


class FrameAskReq(BaseModel):
    lesson_title: str = ""
    timestamp_sec: float = 0.0
    subtitle_context: str = ""
    cropped_image_b64: str
    question: str = Field(..., min_length=2)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


class WikiQueryReq(BaseModel):
    question: str = Field(..., min_length=2)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    note_context: str = ""


class WikiLintReq(BaseModel):
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


class WikiNoteIngestReq(BaseModel):
    title: str = "当前视频笔记"
    content: str = Field(..., min_length=10)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


@router.post("/wiki/ingest")
async def upload_courseware(
    bg: BackgroundTasks,
    files: list[UploadFile] = File(...),
    provider_id: Optional[str] = Form(default=None),
    model_name: Optional[str] = Form(default=None),
    video_context: str = Form(default=""),
):
    resolve_llm(provider_id, model_name)
    names = []
    for f in files:
        name = Path(f.filename or "").name
        if Path(name).suffix.lower() not in {".pptx", ".pdf", ".md", ".txt"}:
            raise HTTPException(400, f"仅支持 .pptx/.pdf/.md/.txt 课件: {name}")
        dest = RAW_DIR / name
        dest.write_bytes(await f.read())
        bg.add_task(
            bg_ingest_doc,
            name,
            parse_courseware(dest),
            provider_id,
            model_name,
            video_context,
        )
        names.append(name)
    return {"ingesting": names}


@router.post("/wiki/ingest-note")
def ingest_current_note(req: WikiNoteIngestReq, bg: BackgroundTasks):
    """将当前视频生成的笔记内容直接编译并入 Wiki"""
    resolve_llm(req.provider_id, req.model_name)
    bg.add_task(bg_ingest_doc, f"视频笔记-{req.title}", req.content, req.provider_id, req.model_name, "")
    return {"ingesting": req.title}


@router.post("/vlm/ask-frame")
def ask_cropped_frame(req: FrameAskReq, bg: BackgroundTasks):
    client, model = resolve_llm(req.provider_id, req.model_name)
    ts = f"{int(req.timestamp_sec // 60):02d}:{int(req.timestamp_sec % 60):02d}"
    wiki_ctx = "\n".join(
        p.read_text(encoding="utf-8")[:1000]
        for p in PAGES_DIR.glob("*.md")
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
    )
    return {"answer": ans}


@router.get("/wiki/overview")
def get_overview():
    return {
        "index": INDEX_FILE.read_text(encoding="utf-8"),
        "log": LOG_FILE.read_text(encoding="utf-8"),
        "pages": sorted(p.stem for p in PAGES_DIR.glob("*.md")),
        "raw_files": sorted(p.name for p in RAW_DIR.iterdir()),
    }


@router.post("/wiki/regenerate-index")
def regenerate_index():
    """参考 obsidian-llm-wiki：扫描 pages/ 与 raw/ 重新生成结构化 index.md 总目录"""
    with wiki_lock:
        old_catalog = {
            m.group(1): m.group(2)
            for line in INDEX_FILE.read_text(encoding="utf-8").splitlines()
            if (m := re.match(r"^-\s*\[\[(.+?)\]\]\s*\|\s*(.+)$", line.strip()))
        }
        pages = sorted(PAGES_DIR.glob("*.md"))
        raws = sorted(p.name for p in RAW_DIR.iterdir() if p.is_file())

        page_lines = []
        for p in pages:
            slug = p.stem
            summary = old_catalog.get(slug)
            if not summary:
                # 取正文首行非标题文本作为摘要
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
            "## 课程自演进知识图谱总目录 (index.md)\n\n"
            f"> 共收录词条 **{len(pages)}** 篇 · 原始课件 **{len(raws)}** 份 · 更新于 `{ts}`\n\n"
            "### 📚 词条目录 (pages)\n\n"
            + ("\n".join(page_lines) if page_lines else "- （暂无词条）")
            + "\n\n### 📎 原始课件来源 (raw)\n\n"
            + "\n".join(raw_lines)
            + "\n"
        )
        INDEX_FILE.write_text(new_index, encoding="utf-8")
        with open(LOG_FILE, "a", encoding="utf-8") as lf:
            lf.write(f"- [{ts}] [REGENERATE-INDEX] 重建总目录（{len(pages)} 篇词条，{len(raws)} 份课件）\n")
    return {"index": new_index, "pages_count": len(pages), "raw_count": len(raws)}


@router.get("/wiki/page/{slug}")
def get_page(slug: str):
    p = PAGES_DIR / f"{safe_slug(slug)}.md"
    if not p.exists():
        raise HTTPException(404, "词条尚未建页")
    return {"slug": p.stem, "content": p.read_text(encoding="utf-8")}


@router.get("/wiki/raw/{filename}")
def get_raw_file(filename: str):
    """在线预览或下载 raw/ 中的原始课件（PDF 默认 inline 内嵌预览）"""
    safe_name = Path(filename).name
    p = (RAW_DIR / safe_name).resolve()
    if not p.exists() or p.parent != RAW_DIR.resolve():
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
def get_raw_text(filename: str):
    """提取 raw/ 中非 PDF 课件（.pptx/.md/.txt）的文本供阅读区预览"""
    safe_name = Path(filename).name
    p = (RAW_DIR / safe_name).resolve()
    if not p.exists() or p.parent != RAW_DIR.resolve():
        raise HTTPException(404, "原始课件不存在")
    return {"filename": safe_name, "content": parse_courseware(p)}


@router.post("/wiki/query")
def query_wiki(req: WikiQueryReq, bg: BackgroundTasks):
    """Index-First 导航问答：先读 index.md 筛选目标页，综合解答后异步反哺"""
    client, model = resolve_llm(req.provider_id, req.model_name)
    idx = INDEX_FILE.read_text(encoding="utf-8")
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
        f"=== [[{s}]] ===\n{(PAGES_DIR / f'{safe_slug(s)}.md').read_text(encoding='utf-8')}"
        for s in slugs
        if (PAGES_DIR / f"{safe_slug(s)}.md").exists()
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
    )
    return {"answer": ans, "cited": slugs}


@router.post("/wiki/lint")
def lint_wiki(req: Optional[WikiLintReq] = None):
    """Lint 算子：全局扫描消除词条矛盾并补齐悬空双链页面"""
    pid = req.provider_id if req else None
    mname = req.model_name if req else None
    client, model = resolve_llm(pid, mname)
    idx = INDEX_FILE.read_text(encoding="utf-8")
    body = "\n".join(
        f"=== [[{p.stem}]] ===\n{p.read_text(encoding='utf-8')[:1500]}"
        for p in sorted(PAGES_DIR.glob("*.md"))[:20]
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
    return {"updated": commit_wiki_changes(json.loads(r.choices[0].message.content), "LINT")}

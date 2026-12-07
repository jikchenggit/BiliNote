"""
章节管理：视频 ↔ 课件（PDF）的批量配对、替换视频、重命名显示名与实际文件。

持久化：video_tasks 表的 display_name / pdf_filename 字段。
文件存储：视频在 uploads_dir，课件（PDF）在 Wiki raw 目录。
"""
import os
import re
import shutil
import hashlib
import uuid
from datetime import datetime
from pathlib import Path
from typing import List, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, field_validator

from app.db.video_task_dao import (
    clear_pdf_filename,
    get_task_by_task_id,
    insert_video_task,
    list_known_task_ids,
    list_pdf_bindings,
    remap_pdf_filenames,
    update_display_name,
    update_pdf_filename,
)
from app.services.storage_config_manager import StorageConfigManager
from app.services.wiki.store import get_wiki_store
from app.utils.atomic_json import read_json_safe, write_json_atomic
from app.utils.auth_deps import require_admin_dep
from app.utils.logger import get_logger
from app.utils.response import ResponseWrapper as R
from app.validators.task_id_validator import ensure_task_id, validate_task_id_field

logger = get_logger(__name__)

router = APIRouter(prefix="/api/chapter", tags=["Chapter-Manage"])

_storage_mgr = StorageConfigManager()


# ── 工具函数 ──────────────────────────────────────────────────────────────


def _uploads_dir() -> Path:
    return Path(_storage_mgr.get_raw_config()["uploads_dir"])


def _wiki_raw_dir(course: str = "kcsm") -> Path:
    base = Path(_storage_mgr.get_raw_config()["wiki_store_dir"])
    return get_wiki_store(base, course).raw_dir


def _safe_filename(name: str) -> str:
    """去掉路径分隔符与危险字符，保留中文/字母/数字/.-_()空格。"""
    name = Path(name).name.strip()
    name = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", name)
    return name or "unnamed"


# 与 app.services.note.NOTE_OUTPUT_DIR / note_dedup 同口径；不 import note 服务，
# 避免章节管理链路触发转写器模块的重型导入。
def _note_output_dir() -> Path:
    return Path(os.getenv("NOTE_OUTPUT_DIR", "note_results"))


def _find_video_file(rec: dict) -> Optional[Path]:
    """定位当前视频磁盘文件：display_name/video_id 候选 × 常见扩展名（与 rename 同口径）。"""
    uploads_dir = _uploads_dir()
    candidates = []
    for cand in (rec.get("display_name") or "", rec.get("video_id") or ""):
        if cand and cand not in candidates:
            candidates.append(cand)
    for cand in candidates:
        for ext in (".mp4", ".webm", ".ogg", ".mov", ".mkv"):
            p = uploads_dir / f"{cand}{ext}"
            if p.exists():
                return p
    return None


_TERMINAL_TASK_STATUSES = {"SUCCESS", "FAILED", "FAILD"}


def _ensure_not_in_flight(task_id: str) -> None:
    """在途守卫：任务非终态（含 PAUSED）或存在续跑 meta 时禁止替换/重命名。

    生成线程正在读写视频/状态文件，此时换文件会产生竞态与台账失配。
    """
    out_dir = _note_output_dir()
    data = read_json_safe(str(out_dir / f"{task_id}.status.json"))
    status = str(data.get("status") or "").upper() if isinstance(data, dict) else ""
    if status and status not in _TERMINAL_TASK_STATUSES:
        raise HTTPException(status_code=409, detail=f"任务正在进行（{status}），请等待完成或取消后再操作")
    if (out_dir / f"{task_id}.meta.json").exists():
        raise HTTPException(status_code=409, detail="任务存在未完成的断点续跑记录，请先等待完成或取消")


def _strip_version(name: str) -> str:
    """去掉文件名里的版本号（如 -V0.18、-v0.26、V0.18），用于视频/课件前缀匹配。"""
    s = name
    s = re.sub(r"[-_ ]?[vV]\d+(\.\d+)*$", "", s)
    return s.strip(" -_")


def _stem(name: str) -> str:
    """取文件名主干（去扩展名）。"""
    return Path(name).stem


def _normalize(name: str) -> str:
    """归一化：去扩展名、去版本号、把空格/连字符/下划线/中文标点统一，供鲁棒匹配。"""
    s = _stem(name)
    s = _strip_version(s)
    # 统一所有分隔符为单个空串，忽略大小写
    s = re.sub(r"[\s\-_—–·]+", "", s)
    return s.lower()


def match_pdf_for_video(video_name: str, pdf_names: List[str]) -> Optional[str]:
    """按文件名匹配，给一个视频找对应的 PDF。

    匹配策略（从严格到宽松）：
    1. 主干完全相同（去扩展名）
    2. 主干去版本号后相同
    3. 归一化（去分隔符/版本号/大小写）后完全相同
    4. 归一化后前缀包含（短侧≥6字符）：允许课件名带额外后缀，
       但禁止任意子串互含——短标题（如「简介」「安装」）会跨单元误配
    """
    video_stem = _stem(video_name)
    video_stem_nv = _strip_version(video_stem)
    video_norm = _normalize(video_name)

    for pdf in pdf_names:
        pdf_stem = _stem(pdf)
        if pdf_stem == video_stem:
            return pdf
    for pdf in pdf_names:
        if _strip_version(_stem(pdf)) == video_stem_nv:
            return pdf
    for pdf in pdf_names:
        if _normalize(pdf) == video_norm and video_norm:
            return pdf
    for pdf in pdf_names:
        pn = _normalize(pdf)
        if not pn or not video_norm:
            continue
        shorter, longer = (pn, video_norm) if len(pn) <= len(video_norm) else (video_norm, pn)
        if len(shorter) >= 6 and longer.startswith(shorter):
            return pdf
    return None


# ── 请求模型 ──────────────────────────────────────────────────────────────


class BindRequest(BaseModel):
    task_id: str
    pdf_filename: str

    @field_validator("task_id")
    @classmethod
    def validate_task_id(cls, v):
        return validate_task_id_field(v)


class UnbindRequest(BaseModel):
    task_id: str

    @field_validator("task_id")
    @classmethod
    def validate_task_id(cls, v):
        return validate_task_id_field(v)


class BatchBindRequest(BaseModel):
    """批量绑定：task_id 列表 + 已上传到 raw 的 pdf 文件名列表，自动按前缀配对。

    video_names 可选，与 task_ids 一一对应（前端直接传视频文件名，
    避免依赖后端反查 video_id，因为刚生成的任务可能尚未入库）。
    """
    task_ids: List[str]
    pdf_filenames: List[str]
    course: str = "kcsm"
    video_names: Optional[List[str]] = None

    @field_validator("task_ids")
    @classmethod
    def validate_task_ids(cls, v):
        for tid in v:
            validate_task_id_field(tid)
        return v


class RenameRequest(BaseModel):
    task_id: str
    new_name: str  # 新的显示名（不含扩展名）
    # 章节所属课程（前端传 activeCourse.name）；global 模式经 _wiki_paths 自动指向根库
    course: str = "kcsm"

    @field_validator("task_id")
    @classmethod
    def validate_task_id(cls, v):
        return validate_task_id_field(v)


# ── 接口 1：批量绑定视频 ↔ 课件 ───────────────────────────────────────────


@router.post("/batch-bind")
def batch_bind(req: BatchBindRequest, _user: dict = Depends(require_admin_dep)):
    """按文件名前缀，把 task_id 与 pdf 文件名自动一一配对。"""
    try:
        raw_dir = _wiki_raw_dir(req.course)
        available = set(req.pdf_filenames)
        # 额外把 raw 目录里真实存在的文件纳入候选（防止前端漏传）
        available.update(p.name for p in raw_dir.glob("*") if p.is_file())

        pdf_list = sorted(available)
        matched = []
        unmatched_tasks = []

        for idx, task_id in enumerate(req.task_ids):
            rec = get_task_by_task_id(task_id)
            video_name = ""
            # 视频名优先级：前端显式传入 > display_name > video_id
            if req.video_names and idx < len(req.video_names) and req.video_names[idx]:
                video_name = req.video_names[idx]
            elif rec and rec.get("display_name"):
                video_name = rec["display_name"]
            elif rec and rec.get("video_id"):
                video_name = rec["video_id"]

            if not video_name:
                unmatched_tasks.append(task_id)
                continue

            pdf = match_pdf_for_video(video_name, pdf_list)
            if pdf:
                update_pdf_filename(task_id, pdf)
                matched.append({"task_id": task_id, "pdf_filename": pdf})
            else:
                unmatched_tasks.append(task_id)

        return R.success({
            "matched": matched,
            "unmatched_tasks": unmatched_tasks,
            "total_matched": len(matched),
        })
    except Exception as e:
        logger.error(f"batch-bind 失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/bind")
def bind(req: BindRequest, _user: dict = Depends(require_admin_dep)):
    """单个章节绑定某个课件文件。"""
    try:
        ok = update_pdf_filename(req.task_id, req.pdf_filename)
        if not ok:
            return R.error(msg="任务不存在")
        return R.success(msg="绑定成功")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ── 接口 2：替换视频文件 ──────────────────────────────────────────────────


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


@router.post("/replace-video")
def replace_video(
    task_id: str = Form(...),
    file: UploadFile = File(...),
    _user: dict = Depends(require_admin_dep),
):
    """上传新视频文件替换旧视频（只替换文件，不自动重新生成笔记）。

    一致性补齐：同步更新 DB video_id/display_name 与 status.json 的
    video_replaced_at 标记；旧视频文件保留，在途任务 409 阻止。
    """
    ensure_task_id(task_id)
    try:
        rec = get_task_by_task_id(task_id)
        if not rec:
            raise HTTPException(status_code=404, detail="任务不存在")
        _ensure_not_in_flight(task_id)

        safe_name = _safe_filename(file.filename or "")
        uploads_dir = _uploads_dir()
        uploads_dir.mkdir(parents=True, exist_ok=True)
        dest = uploads_dir / safe_name
        tmp_dest = uploads_dir / f".{safe_name}.{uuid.uuid4().hex[:8]}.tmp"

        # 流式分块写入临时文件同时计算 SHA-256，避免大视频全量进内存 OOM
        upload_hasher = hashlib.sha256()
        try:
            with open(tmp_dest, "wb") as out_f:
                while True:
                    chunk = file.file.read(1024 * 1024)
                    if not chunk:
                        break
                    upload_hasher.update(chunk)
                    out_f.write(chunk)

            current = _find_video_file(rec)
            if current is not None and _sha256_file(current) == upload_hasher.hexdigest():
                tmp_dest.unlink(missing_ok=True)
                return R.success({
                    "skipped": True,
                    "identical": True,
                    "task_id": task_id,
                    "display_name": rec.get("display_name") or "",
                })

            os.replace(tmp_dest, dest)
        except Exception:
            tmp_dest.unlink(missing_ok=True)
            raise

        # 台账/去重/看板都以 DB video_id + display_name 为口径，只换文件不改库
        # 会导致 match_key 失配；这里同步补齐（insert_video_task 幂等 upsert）。
        new_stem = Path(safe_name).stem
        insert_video_task(new_stem, "local", task_id)
        update_display_name(task_id, new_stem)

        replaced_at = datetime.now().isoformat(timespec="seconds")
        status_path = _note_output_dir() / f"{task_id}.status.json"
        status_data = read_json_safe(str(status_path))
        if isinstance(status_data, dict) and status_data:
            # 只追加标记不改状态；无状态文件时不凭空造一个（避免幽灵任务）
            status_data["video_replaced_at"] = replaced_at
            write_json_atomic(str(status_path), status_data)

        video_url = f"/uploads/{safe_name}"
        logger.info(f"替换视频: task_id={task_id} -> {video_url}（DB 已同步，旧笔记待重新生成）")
        return R.success({
            "task_id": task_id,
            "video_url": video_url,
            "filename": safe_name,
            "display_name": new_stem,
            "video_replaced_at": replaced_at,
        })
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"replace-video 失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ── 接口 3：重命名显示名 + 实际文件 ───────────────────────────────────────


@router.post("/rename")
def rename(req: RenameRequest, _user: dict = Depends(require_admin_dep)):
    """重命名章节显示名，同步重命名磁盘文件并改写全部引用。

    修复：raw 目录按课程解析（不再硬编码 kcsm）；目标同名 409 不静默覆盖；
    在途守卫；改写来源页 source_file/正文 raw 引用/队列 raw_path/其他章节绑定；
    重建 index。视频文件改名后同步 DB video_id。
    """
    from app.routers import wiki_ext
    from app.services.wiki import replace as wiki_replace
    from app.services.wiki import store as wiki_store

    try:
        rec = get_task_by_task_id(req.task_id)
        if not rec:
            raise HTTPException(status_code=404, detail="任务不存在")
        _ensure_not_in_flight(req.task_id)

        if not (req.new_name or "").strip():
            raise HTTPException(status_code=400, detail="新名称不能为空")
        new_name = _safe_filename(req.new_name)

        paths = wiki_ext._wiki_paths(req.course)
        raw_dir = paths.raw_dir
        uploads_dir = _uploads_dir()

        # 先规划后执行：任一目标同名都在改名前 409，避免改了一半的中间态
        old_pdf = rec.get("pdf_filename") or ""
        pdf_plan = None  # (old_path, new_path)
        if old_pdf:
            old_pdf_path = raw_dir / old_pdf
            new_pdf_name = f"{new_name}{Path(old_pdf).suffix}"
            new_pdf_path = raw_dir / new_pdf_name
            if new_pdf_path != old_pdf_path and old_pdf_path.exists():
                if new_pdf_path.exists():
                    raise HTTPException(status_code=409, detail=f"目标课件已存在：{new_pdf_name}")
                pdf_plan = (old_pdf_path, new_pdf_path)

        # 视频名候选：display_name 优先，其次 video_id（local 任务即文件主干）
        video_plan = None  # (old_path, new_path)
        candidates = []
        for cand in (rec.get("display_name") or "", rec.get("video_id") or ""):
            if cand and cand != new_name and cand not in candidates:
                candidates.append(cand)
        for cand in candidates:
            for ext in (".mp4", ".webm", ".ogg", ".mov", ".mkv"):
                old_video_path = uploads_dir / f"{cand}{ext}"
                if old_video_path.exists():
                    new_video_path = uploads_dir / f"{new_name}{ext}"
                    if new_video_path.exists():
                        raise HTTPException(status_code=409, detail=f"目标视频文件已存在：{new_video_path.name}")
                    video_plan = (old_video_path, new_video_path)
                    break
            if video_plan:
                break

        renamed_files = []
        if pdf_plan:
            pdf_plan[0].rename(pdf_plan[1])
            renamed_files.append({"from": pdf_plan[0].name, "to": pdf_plan[1].name})
        if video_plan:
            video_plan[0].rename(video_plan[1])
            renamed_files.append({"from": video_plan[0].name, "to": video_plan[1].name})

        # 1. 更新显示名；视频改名后同步 video_id（去重/台账口径）
        update_display_name(req.task_id, new_name)
        if video_plan:
            insert_video_task(Path(video_plan[1].name).stem, "local", req.task_id)

        # 2. 课件改名后的引用改写：本章节与其他绑定同课件的章节、来源页、队列
        rewritten_pages: list = []
        queue_rewrites = 0
        if pdf_plan:
            old_pdf_name, new_pdf_name = pdf_plan[0].name, pdf_plan[1].name
            remap_pdf_filenames({old_pdf_name: new_pdf_name})
            rewritten_pages = wiki_replace.rewrite_raw_references(paths, old_pdf_name, new_pdf_name)
            with wiki_ext._wiki_queue_lock:
                items = wiki_ext._load_wiki_queue()
                queue_rewrites = wiki_replace.rewrite_queue_raw_paths(
                    items, old_pdf_name, new_pdf_name, raw_dir
                )
                if queue_rewrites:
                    wiki_ext._save_wiki_queue(items)
            with wiki_ext._get_course_lock(req.course):
                wiki_store.regenerate_index_file(paths.store, wiki_ext._course_label(req.course))
                wiki_store.append_log_entry(
                    paths.store,
                    op="RENAME",
                    title=new_name,
                    summary=(
                        f"重命名《{old_pdf_name}》→《{new_pdf_name}》，"
                        f"改写 {len(rewritten_pages)} 篇词条引用、{queue_rewrites} 条队列记录"
                    ),
                )

        return R.success({
            "task_id": req.task_id,
            "display_name": new_name,
            "renamed_files": renamed_files,
            "rewritten_pages": rewritten_pages,
            "queue_rewrites": queue_rewrites,
        })
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"rename 失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ── 接口 3.5：替换课件（真替换 + 旧资产安全清理）───────────────────────


@router.post("/replace-pdf")
def replace_pdf(
    bg: BackgroundTasks,
    task_id: str = Form(...),
    file: UploadFile = File(...),
    course: str = Form(default="kcsm"),
    provider_id: Optional[str] = Form(default=None),
    model_name: Optional[str] = Form(default=None),
    video_context: str = Form(default=""),
    confirm: bool = Form(default=False),
    _user: dict = Depends(require_admin_dep),
):
    """两段式替换课件：confirm=False 预览资产清单（dry_run），confirm=True 执行。

    执行序：在途守卫 → 落盘新课件（复用 upload-raw 同名哈希/改名口径）→
    改绑定 → 后台摄入（队列携带 replace_cleanup，done 后标旧来源页
    superseded + 复查引用才删旧 raw）；提交失败回滚绑定，旧资产无损。
    """
    from app.routers import wiki_ext
    from app.services.wiki import replace as wiki_replace

    ensure_task_id(task_id)
    rec = get_task_by_task_id(task_id)
    if not rec:
        raise HTTPException(status_code=404, detail="任务不存在")
    name = Path(file.filename or "").name
    if not name or Path(name).suffix.lower() not in {".pptx", ".pdf", ".md", ".txt"}:
        raise HTTPException(status_code=400, detail=f"仅支持 .pptx/.pdf/.md/.txt 课件: {name}")

    paths = wiki_ext._wiki_paths(course)
    old_raw = rec.get("pdf_filename") or ""
    data = file.file.read()

    # 内容相同直接跳过（两阶段同口径）：不替换不重摄入
    old_path = (paths.raw_dir / old_raw).resolve() if old_raw else None
    if (
        old_path is not None
        and old_path.exists()
        and hashlib.sha256(old_path.read_bytes()).hexdigest() == hashlib.sha256(data).hexdigest()
    ):
        return R.success({
            "skipped": True,
            "identical": True,
            "dry_run": not confirm,
            "pdf_filename": old_raw,
        })

    with wiki_ext._wiki_queue_lock:
        queue_items = wiki_ext._load_wiki_queue()

    if not confirm:
        new_name = wiki_replace.predict_raw_name(
            paths.raw_dir, name, course, data, wiki_ext._is_wiki_global()
        )
        old_sources = (
            [r.rel_path for r in wiki_replace._source_pages_for_raw(paths, old_raw)]
            if old_raw
            else []
        )
        refs = (
            wiki_replace.raw_reference_report(paths, old_raw, queue_items, exclude_task_id=task_id)
            if old_raw
            else {"db_bindings": [], "source_pages": [], "queue_jobs": []}
        )
        # 旧来源页替换后会被标 superseded（单列在 old_source_slugs），
        # 不算阻断删除的「其他引用」——与 perform_replace_cleanup 的实际判据同口径。
        refs["source_pages"] = [p for p in refs["source_pages"] if p not in set(old_sources)]
        return R.success({
            "dry_run": True,
            "new_name": new_name,
            "old_raw": old_raw,
            "old_source_slugs": old_sources,
            "other_refs": refs,
            "will_delete_old_raw": bool(old_raw) and old_raw != new_name and not any(refs.values()),
        })

    # ── 执行阶段 ──
    _ensure_not_in_flight(task_id)
    if old_raw:
        busy = [
            x for x in queue_items
            if (Path(str(x.get("raw_path") or "")).name == old_raw or x.get("filename") == old_raw)
            and str(x.get("stage") or "") != "failed"
        ]
        if busy:
            raise HTTPException(status_code=409, detail="旧课件存在在途摄入任务，请先等待完成或取消")
    # 先验证模型可用再动任何资产，避免绑定改了却提交不了
    wiki_ext.resolve_llm(provider_id, model_name, role="compile")

    file.file.seek(0)
    saved = wiki_ext._save_raw_file(paths.raw_dir, name, file.file, course)
    dest = (paths.raw_dir / saved).resolve()

    cleanup = None
    if old_raw and old_raw != saved:
        cleanup = {"old_raw": old_raw, "new_raw": saved, "task_id": task_id, "course": course}
    # 同名替换（课程模式覆盖 / global 同内容幂等）无旧资产可清，force 重摄入刷新词条
    force = cleanup is None

    if not update_pdf_filename(task_id, saved):
        raise HTTPException(status_code=500, detail="更新课件绑定失败")
    try:
        job_id = wiki_ext._create_job(course, saved)
        wiki_ext._update_job(
            job_id, stage="queued", progress=10,
            message=f"替换课件《{saved}》已加入摄入队列...",
        )
        item = {
            "id": job_id,
            "filename": saved,
            "text": "",
            "provider_id": provider_id,
            "model_name": model_name,
            "video_context": video_context,
            "course": course,
            "source_tags": ["courseware"],
            "force": force,
            "raw_path": str(dest),
            "stage": "queued",
        }
        if cleanup:
            # 随队列落盘：重启续跑后 done 收尾仍能拿到清理参数
            item["replace_cleanup"] = cleanup
        wiki_ext._persist_wiki_queue_item(item)
        bg.add_task(
            wiki_ext._dispatch_wiki_ingest_batch,
            [((saved, "", provider_id, model_name, video_context, course, job_id,
               ("courseware",), force), {"raw_path": dest})],
        )
    except HTTPException:
        raise
    except Exception as e:
        # 提交失败回滚绑定；旧 raw/旧来源页未动，失败路径旧资产无损
        if old_raw:
            update_pdf_filename(task_id, old_raw)
        else:
            clear_pdf_filename(task_id)
        logger.error(f"replace-pdf 提交失败已回滚绑定: task_id={task_id} {e}")
        raise HTTPException(status_code=500, detail=f"替换摄入提交失败，绑定已回滚：{e}")

    logger.info(f"替换课件: task_id={task_id} {old_raw or '(无)'} -> {saved} job={job_id}")
    return R.success({
        "dry_run": False,
        "task_id": task_id,
        "pdf_filename": saved,
        "job_id": job_id,
        "course": course,
        "replace_cleanup": cleanup,
    })


# ── 接口 3.6：资产级替换课件（看板课件节点：全部绑定迁移）─────────────


@router.post("/replace-pdf-asset")
def replace_pdf_asset(
    bg: BackgroundTasks,
    old_filename: str = Form(...),
    file: UploadFile = File(...),
    course: str = Form(default="kcsm"),
    provider_id: Optional[str] = Form(default=None),
    model_name: Optional[str] = Form(default=None),
    _user: dict = Depends(require_admin_dep),
):
    """资产级替换课件：同哈希跳过；异内容迁移全部章节绑定 + 后台摄入。

    与 replace-pdf（单章节）的差异：课件是课程级资产（N:M），替换后所有
    绑定旧课件的章节跟随新文件；旧资产清理复用 replace_cleanup 收尾
    （标 superseded → 复查引用 → 无引用才删旧 raw），提交失败回滚绑定。
    """
    from app.routers import wiki_ext

    old = Path(old_filename).name
    name = Path(file.filename or "").name
    if not name or Path(name).suffix.lower() not in {".pptx", ".pdf", ".md", ".txt"}:
        raise HTTPException(status_code=400, detail=f"仅支持 .pptx/.pdf/.md/.txt 课件: {name}")
    paths = wiki_ext._wiki_paths(course)
    old_path = (paths.raw_dir / old).resolve()
    if not old or not old_path.exists():
        raise HTTPException(status_code=404, detail=f"旧课件不存在: {old}")
    data = file.file.read()
    if hashlib.sha256(old_path.read_bytes()).hexdigest() == hashlib.sha256(data).hexdigest():
        return R.success({"skipped": True, "identical": True, "pdf_filename": old})

    with wiki_ext._wiki_queue_lock:
        queue_items = wiki_ext._load_wiki_queue()
    busy = [
        x for x in queue_items
        if (Path(str(x.get("raw_path") or "")).name == old or x.get("filename") == old)
        and str(x.get("stage") or "") != "failed"
    ]
    if busy:
        raise HTTPException(status_code=409, detail="旧课件存在在途摄入任务，请先等待完成或取消")
    for tid in [tid for tid, pdf in (list_pdf_bindings() or {}).items() if pdf == old]:
        _ensure_not_in_flight(tid)
    # 先验证模型可用再动任何资产，避免绑定改了却提交不了
    wiki_ext.resolve_llm(provider_id, model_name, role="compile")

    file.file.seek(0)
    saved = wiki_ext._save_raw_file(paths.raw_dir, name, file.file, course)
    dest = (paths.raw_dir / saved).resolve()
    cleanup = None
    if saved != old:
        cleanup = {"old_raw": old, "new_raw": saved, "task_id": None, "course": course}
    # 同名异内容覆盖（课程模式）无旧资产可清，force 重摄入刷新词条
    force = cleanup is None
    migrated = remap_pdf_filenames({old: saved}) if cleanup else 0
    try:
        job_id = wiki_ext._create_job(course, saved)
        wiki_ext._update_job(
            job_id, stage="queued", progress=10,
            message=f"替换课件《{saved}》已加入摄入队列...",
        )
        item = {
            "id": job_id,
            "filename": saved,
            "text": "",
            "provider_id": provider_id,
            "model_name": model_name,
            "video_context": "",
            "course": course,
            "source_tags": ["courseware"],
            "force": force,
            "raw_path": str(dest),
            "stage": "queued",
        }
        if cleanup:
            # 随队列落盘：重启续跑后 done 收尾仍能拿到清理参数
            item["replace_cleanup"] = cleanup
        wiki_ext._persist_wiki_queue_item(item)
        bg.add_task(
            wiki_ext._dispatch_wiki_ingest_batch,
            [((saved, "", provider_id, model_name, "", course, job_id,
               ("courseware",), force), {"raw_path": dest})],
        )
    except HTTPException:
        if cleanup:
            remap_pdf_filenames({saved: old})
        raise
    except Exception as e:
        # 提交失败回滚绑定；旧 raw/旧来源页未动，失败路径旧资产无损
        if cleanup:
            remap_pdf_filenames({saved: old})
        logger.error(f"replace-pdf-asset 提交失败已回滚绑定: old={old} {e}")
        raise HTTPException(status_code=500, detail=f"替换摄入提交失败，绑定已回滚：{e}")

    logger.info(f"资产级替换课件: {old} -> {saved} migrated={migrated} job={job_id}")
    return R.success({
        "skipped": False,
        "old_raw": old,
        "pdf_filename": saved,
        "job_id": job_id,
        "migrated_bindings": migrated,
        "replace_cleanup": cleanup,
    })


# ── 接口 4：查询 / 解除全部绑定 ──────────────────────────────────────────


@router.get("/bindings")
def get_bindings():
    """一次性返回所有「task_id → 课件文件名」绑定，供前端启动时水合。

    `known_task_ids` 里包含**没有**绑定课件的章节，前端据此区分
    「这条绑定只是本地残留」和「在这台设备上解绑过」。
    """
    return R.success({
        "bindings": list_pdf_bindings(),
        "known_task_ids": list_known_task_ids(),
    })


@router.post("/unbind")
def unbind(req: UnbindRequest, _user: dict = Depends(require_admin_dep)):
    """解除某个章节的课件绑定（不动任务本身）。"""
    try:
        ok = clear_pdf_filename(req.task_id)
        if not ok:
            return R.error(msg="任务不存在")
        return R.success(msg="已解绑")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ── 查询章节元信息 ────────────────────────────────────────────────────────


@router.get("/{task_id}")
def get_chapter(task_id: str):
    """查询章节的显示名与 PDF 绑定。"""
    ensure_task_id(task_id)
    rec = get_task_by_task_id(task_id)
    if not rec:
        raise HTTPException(status_code=404, detail="任务不存在")
    return R.success(rec)

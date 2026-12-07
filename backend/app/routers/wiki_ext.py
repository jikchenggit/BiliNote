"""
Knote 内置模块：1080p 视频暂停框选视觉问答 (VLM) + 课程级自演进 LLM Wiki 引擎。

实现对齐 GD4AI/obsidian-llm-wiki 插件的架构（详见 `app/services/wiki/`）：
- 零嵌入：`[[双链]]` 本身就是知识图谱，检索靠 BM25F + Monte Carlo PPR；
- 原始课件不可变，词条页由 LLM 编译生成并带 frontmatter 与逐字引用；
- `index.md` 是可解析的结构化目录，`log.md` 是审计账本；
- 问答走「五级种子级联」，没有词条依据时明确标注为通用知识回答；
- Lint 提供程序化扫描与因果序的一键修复。

统一复用 Knote 前端「设置 → 模型供应商」与「多模型角色分工」
（VLM / Wiki 编译 / Wiki 对话），按课程隔离知识库。
"""
import io
import os
import re
import shutil
import zipfile
import hashlib
import mimetypes
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

from dotenv import load_dotenv
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import FileResponse, Response, StreamingResponse
from app.utils.heartbeat_json import run_json_with_heartbeat, stream_events_with_heartbeat
from pydantic import BaseModel, Field
from openai import OpenAI
from pypdf import PdfReader
from pptx import Presentation

from app.db.provider_dao import get_enabled_providers, get_provider_by_id
from app.db.model_dao import get_all_models
from app.services.storage_config_manager import StorageConfigManager
from app.services.ai_roles_manager import AIRolesConfigManager
from app.services.wiki import graph as wiki_graph
from app.services.wiki import contradiction as wiki_contradiction
from app.services.wiki import ingest as wiki_ingest
from app.services.wiki import ledger as wiki_ledger
from app.services.wiki import lint as wiki_lint
from app.services.wiki import migrate as wiki_migrate
from app.services.wiki import mineru
from app.services.wiki import query as wiki_query
from app.services.wiki import store as wiki_store
from app.services.wiki.llm import LlmGateway
from app.services.wiki.store import get_wiki_store, load_schema, list_all_pages
from app.utils.atomic_json import read_json_safe, write_json_atomic
from app.utils.auth_deps import require_login_dep
from app.utils.logger import get_logger

load_dotenv()

logger = get_logger(__name__)

router = APIRouter(prefix="/api/ext", tags=["Wiki-And-VLM"])

wiki_lock = threading.Lock()
_course_locks: dict[str, threading.Lock] = {}
_course_locks_guard = threading.Lock()
_storage_mgr = StorageConfigManager()
_roles_mgr = AIRolesConfigManager()

# 摄入任务进度追踪（按时间倒序保留最近 200 条）
_ingest_jobs: list[dict] = []
_jobs_lock = threading.Lock()
_paused_wiki_jobs: set[str] = set()
_cancelled_wiki_jobs: set[str] = set()
_wiki_pause_cond = threading.Condition()
_active_wiki_jobs: set[str] = set()
_wiki_queue_lock = threading.Lock()

# 课件 Wiki 全局并行摄入线程池（默认最多同时摄入 2 份课件，防止大模型限流）。
# 并发名额由 _wiki_work_sem 控制；线程池槽位只提供「等待席」：暂停任务在检查点
# 阻塞等待时各占一个线程，若池里只有 2 个槽，暂停任务会把池堵死，
# 恢复/排队任务永远拿不到线程（表现为「继续后迟迟不开始」）。
# 线程懒创建，空闲等待线程开销极小，槽位上限与任务台账上限 200 对齐。
_WIKI_INGEST_MAX_WORKERS = max(1, int(os.getenv("WIKI_INGEST_MAX_WORKERS", "2")))
_wiki_work_sem = threading.Semaphore(_WIKI_INGEST_MAX_WORKERS)
_wiki_ingest_executor = ThreadPoolExecutor(
    max_workers=max(200, _WIKI_INGEST_MAX_WORKERS),
    thread_name_prefix="wiki-ingest",
)


def _wiki_queue_path() -> Path:
    return _store_base() / "_ingest_queue.json"


def _load_wiki_queue() -> list[dict]:
    data = read_json_safe(str(_wiki_queue_path()))
    return data if isinstance(data, list) else []


def _save_wiki_queue(items: list[dict]) -> None:
    p = _wiki_queue_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(str(p), items)


def _persist_wiki_queue_item(item: dict) -> None:
    with _wiki_queue_lock:
        items = _load_wiki_queue()
        items = [x for x in items if x.get("id") != item.get("id")]
        items.append(item)
        _save_wiki_queue(items)


def _update_wiki_queue_stage(job_id: str, stage: str, error: Optional[str] = None) -> None:
    with _wiki_queue_lock:
        items = _load_wiki_queue()
        changed = False
        for x in items:
            if x.get("id") == job_id:
                x["stage"] = stage
                # 失败真因必须随队列落盘：重启恢复时内存 job 会重建，
                # 只写 stage 不写 error 会让任务中心的失败原因变成空串。
                if error is not None:
                    x["error"] = error
                changed = True
                break
        if changed:
            _save_wiki_queue(items)


def _remove_wiki_queue_item(job_id: Optional[str]) -> None:
    if not job_id:
        return
    with _wiki_queue_lock:
        items = _load_wiki_queue()
        filtered = [x for x in items if x.get("id") != job_id]
        if len(filtered) != len(items):
            _save_wiki_queue(filtered)


# 终态任务历史台账：队列 _ingest_queue.json 只保留非终态（成功/失败/取消即移除），
# 内存 _ingest_jobs 重启即空；终态不落盘会导致任务中心「课件 Wiki」成功列表重启后消失。
_TERMINAL_JOB_STAGES = {"done", "failed", "cancelled"}


def _jobs_history_path() -> Path:
    return _store_base() / "_ingest_jobs_history.json"


def _load_jobs_history() -> list[dict]:
    data = read_json_safe(str(_jobs_history_path()))
    return data if isinstance(data, list) else []


def _save_jobs_history(items: list[dict]) -> None:
    p = _jobs_history_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(str(p), items[:200])


def _persist_terminal_job(job: dict) -> None:
    """终态任务落盘（同 id upsert 置顶），供重启后恢复成功/失败/取消列表。"""
    items = [x for x in _load_jobs_history() if x.get("id") != job.get("id")]
    items.insert(0, dict(job))
    _save_jobs_history(items)


def _seed_jobs_history_from_sources() -> list[dict]:
    """首次启用（无历史台账）时从各课程 wiki/sources/ 溯源页反推历史成功摄入任务。

    溯源页是摄入成功的最终证据（与摄入台账同口径），据此补齐重启前丢失的成功列表。
    """
    base = _store_base()
    stores: list[tuple[str, Path]] = [("kcsm", base)]
    courses_dir = base / "courses"
    if courses_dir.is_dir():
        for sub in sorted(courses_dir.iterdir()):
            if sub.is_dir() and (sub / "wiki").is_dir():
                stores.append((sub.name, sub))
    seeded: list[dict] = []
    seen: set[tuple] = set()
    for course, store in stores:
        for rec in list_all_pages(store):
            if rec.folder != "sources" or not rec.source_file:
                continue
            src = rec.source_file
            filename = Path(src).name if src.startswith("raw/") else src
            # 全局合并后跳过的同名课程副本仍在原地，按内容哈希去重防止种出重复历史
            dedup_key = (filename, rec.content_hash) if rec.content_hash else (course, src)
            if dedup_key in seen:
                continue
            seen.add(dedup_key)
            digest = hashlib.md5(f"{course}:{src}".encode("utf-8")).hexdigest()[:10]
            seeded.append(
                {
                    "id": f"hist_{digest}",
                    "course": course,
                    "filename": filename,
                    "stage": "done",
                    "progress": 100,
                    "message": "摄入完成（历史记录，重启后自溯源页恢复）",
                    "touched_pages": [],
                    "error": "",
                    "created_at": rec.updated or "",
                    "updated_at": rec.updated or "",
                    "extra": {"restored_from": "sources"},
                }
            )
    seeded.sort(key=lambda j: j.get("updated_at") or "", reverse=True)
    return seeded[:200]


def restore_terminal_wiki_jobs() -> int:
    """启动时把终态摄入任务恢复进内存快照（进行中任务仍走队列恢复，互不重叠）。"""
    history = _load_jobs_history()
    if not history and not _jobs_history_path().exists():
        history = _seed_jobs_history_from_sources()
        if history:
            _save_jobs_history(history)
    if not history:
        return 0
    restored = 0
    with _jobs_lock:
        exists = {j["id"] for j in _ingest_jobs}
        for rec in history:
            rid = rec.get("id")
            if not rid or rid in exists:
                continue
            _ingest_jobs.append(dict(rec))
            exists.add(rid)
            restored += 1
        if len(_ingest_jobs) > 200:
            # 与新建任务同口径：优先淘汰最旧的终态任务
            kept: list[dict] = []
            excess = len(_ingest_jobs) - 200
            for idx in range(len(_ingest_jobs) - 1, -1, -1):
                item = _ingest_jobs[idx]
                if excess > 0 and item.get("stage") in _TERMINAL_JOB_STAGES:
                    excess -= 1
                    continue
                kept.append(item)
            kept.reverse()
            _ingest_jobs[:] = kept[:200]
    return restored


def _dispatch_wiki_ingest_batch(tasks: list[tuple[tuple, dict]]) -> None:
    """将一批 Wiki 摄入任务提交到全局 2 并发线程池并等待该批执行完毕。"""
    futures = [_wiki_ingest_executor.submit(bg_ingest_doc, *args, **kwargs) for args, kwargs in tasks]
    for fut in futures:
        try:
            fut.result()
        except Exception:
            pass


def _submit_wiki_job_from_record(rec: dict) -> bool:
    """将持久化队列记录重新提交到全局 2 并发线程池。"""
    job_id = rec.get("id")
    if not job_id:
        return False
    with _wiki_queue_lock:
        if job_id in _active_wiki_jobs:
            return False
        _active_wiki_jobs.add(job_id)

    raw_path_str = rec.get("raw_path") or ""
    raw_path = Path(raw_path_str) if raw_path_str else None
    source_tags = tuple(rec.get("source_tags") or ("courseware",))
    _wiki_ingest_executor.submit(
        bg_ingest_doc,
        rec.get("filename") or "courseware",
        rec.get("text") or "",
        rec.get("provider_id"),
        rec.get("model_name"),
        rec.get("video_context") or "",
        rec.get("course") or "kcsm",
        job_id,
        source_tags,
        bool(rec.get("force", False)),
        raw_path=raw_path,
    )
    return True


def _rebuild_queue_record_from_raw(job: dict) -> Optional[dict]:
    """队列记录丢失时按文件名从 raw/ 找回原始课件，重建摄入参数。

    历史失败任务的断点可能因早期版本清理或知识库整理而丢失；只要原始课件
    还在 raw/ 里，就能按当前角色分工重新摄入，不必让用户重新上传。
    视频笔记没有 raw 文件，正文无法找回，返回 None 走原有提示。
    """
    filename = Path(job.get("filename") or "").name
    if not filename or filename.startswith("视频笔记-"):
        return None
    paths = _wiki_paths(job.get("course") or "kcsm")
    p = (paths.raw_dir / filename).resolve()
    if p.parent != paths.raw_dir.resolve() or not p.exists() or not p.is_file():
        return None
    rec = {
        "id": job["id"],
        "filename": filename,
        "text": "",
        "provider_id": None,
        "model_name": None,
        "video_context": "",
        "course": job.get("course") or "kcsm",
        "source_tags": ["courseware"],
        "force": False,
        "raw_path": str(p),
        "stage": "queued",
    }
    _persist_wiki_queue_item(rec)
    return rec


def mark_interrupted_wiki_jobs_on_shutdown() -> int:
    """优雅停机/Ctrl-C 时同步未完成 Wiki 摄入队列状态到磁盘。"""
    with _jobs_lock:
        snapshot = {j["id"]: dict(j) for j in _ingest_jobs}

    with _wiki_queue_lock:
        items = _load_wiki_queue()
        kept: list[dict] = []
        for rec in items:
            jid = rec.get("id")
            job = snapshot.get(jid)
            cur_stage = (job.get("stage") if job else rec.get("stage")) or "queued"
            if cur_stage in ("done", "cancelled"):
                continue
            # failed 保留：重启后恢复成可重试的失败任务，而不是悄悄丢掉
            rec["stage"] = cur_stage if cur_stage in ("paused", "failed") else "queued"
            kept.append(rec)
        _save_wiki_queue(kept)
        return len(kept)


def recover_unfinished_wiki_jobs() -> int:
    """启动时恢复未完成的课件 Wiki 摄入任务（paused 保持暂停态）。"""
    with _wiki_queue_lock:
        items = _load_wiki_queue()

    if not items:
        return 0

    recovered = 0
    valid_items: list[dict] = []
    for rec in items:
        jid = rec.get("id")
        if not jid:
            continue
        raw_path_str = rec.get("raw_path") or ""
        if raw_path_str and not Path(raw_path_str).exists():
            continue
        valid_items.append(rec)

    with _wiki_queue_lock:
        _save_wiki_queue(valid_items)

    # 时间戳统一全日期格式：仅写 %H:%M:%S 会让跨天记录在与视频任务
    # （mtime 全日期）混排/取最新时按字符串比较误判新旧（展示元数据，不影响状态机）。
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    for rec in valid_items:
        jid = rec["id"]
        filename = rec.get("filename") or "courseware"
        course = rec.get("course") or "kcsm"
        stage = rec.get("stage") or "queued"
        is_paused = stage == "paused"
        is_failed = stage == "failed"
        if is_failed:
            recover_stage, recover_progress = "failed", 100
            rec_err = str(rec.get("error") or "")
            recover_message = (
                f"上次摄入失败：{rec_err}"
                if rec_err
                else "上次摄入失败，可点击「重试」重新摄入"
            )
        elif is_paused:
            recover_stage, recover_progress = "paused", 10
            recover_message = "已暂停摄入，点击「继续」恢复"
        else:
            recover_stage, recover_progress = "queued", 10
            recover_message = f"服务重启，已自动恢复摄入队列《{filename}》..."

        with _jobs_lock:
            exists = any(j["id"] == jid for j in _ingest_jobs)
            if not exists:
                _ingest_jobs.insert(
                    0,
                    {
                        "id": jid,
                        "course": course,
                        "filename": filename,
                        "stage": recover_stage,
                        "progress": recover_progress,
                        "message": recover_message,
                        "touched_pages": [],
                        "error": str(rec.get("error") or ""),
                        "created_at": now,
                        "updated_at": now,
                    },
                )

        # 失败是终态：重启后保留记录供用户显式重试，不自动续跑
        if is_failed:
            continue

        if is_paused:
            with _wiki_pause_cond:
                _paused_wiki_jobs.add(jid)
            continue

        with _wiki_pause_cond:
            _paused_wiki_jobs.discard(jid)
        try:
            if _submit_wiki_job_from_record(rec):
                recovered += 1
        except Exception as exc:  # noqa: BLE001 - 单条恢复失败不应中断其余课件
            logger.warning(f"恢复课件摄入任务失败 (job_id={jid}): {exc}")

    return recovered


def shutdown_wiki_ingest_executor() -> None:
    """停机钩子：丢掉还在排队（未开始）的摄入任务，已运行线程交给停机看门狗兜底。

    队列本身已经落盘（`_ingest_queue.json`），下次启动会被 `recover_unfinished_wiki_jobs` 捞回。
    """
    try:
        _wiki_ingest_executor.shutdown(wait=False, cancel_futures=True)
    except Exception:
        pass


def _get_course_lock(course: str = "kcsm") -> threading.Lock:
    # 全局共享模式下所有课程写同一个根库，统一单锁串行化跨课程写入
    key = "__global__" if _is_wiki_global() else ((course or "kcsm").strip().lower() or "kcsm")
    with _course_locks_guard:
        lock = _course_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _course_locks[key] = lock
        return lock


class _WikiJobCancelled(Exception):
    pass


def require_admin_dep(authorization: Optional[str] = Header(default=None)) -> dict:
    """
    管理员校验。

    AGENTS.md 约定：课程 Wiki 的**写入类**能力（上传/摄入、暂停/取消、
    重建索引、Lint 修复、删除原始课件）仅限 `role == 'admin'`；
    学员只读与提问。

    这里对 `auth_comments` 做**延迟导入**：`auth_comments` 需要复用本模块的
    `resolve_llm`，模块级互相 import 会形成循环。
    """
    from app.routers.auth_comments import get_current_user, require_admin

    return require_admin(get_current_user(authorization))


class _WikiWorkSlot:
    """摄入并发名额持有者：暂停等待期间必须释放名额，
    否则暂停任务占着 2 并发额度，其余任务（含已恢复的）全部饿死。"""

    def __init__(self) -> None:
        self.held = False

    def acquire(self) -> None:
        _wiki_work_sem.acquire()
        self.held = True

    def release(self) -> None:
        if self.held:
            _wiki_work_sem.release()
            self.held = False


def _wait_if_wiki_paused(
    job_id: Optional[str],
    resume_stage: str,
    resume_progress: int,
    resume_message: str,
    slot: Optional[_WikiWorkSlot] = None,
) -> None:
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
                # 暂停等待不占并发名额：让出额度给其它任务跑
                if slot is not None:
                    slot.release()
                _update_job(job_id, stage="paused", message="已暂停摄入，点击「继续」恢复")
            _wiki_pause_cond.wait(timeout=1.0)
        if job_id in _cancelled_wiki_jobs:
            raise _WikiJobCancelled()
    if was_paused:
        if slot is not None:
            slot.acquire()
        _update_job(job_id, stage=resume_stage, progress=resume_progress, message=resume_message)


def _create_job(course: str, filename: str) -> str:
    import uuid
    job_id = uuid.uuid4().hex[:10]
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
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
        if len(_ingest_jobs) > 200:
            # 优先淘汰最旧的终态任务，避免大批量导入时挤掉进行中/排队中任务
            terminal_stages = {"done", "failed", "cancelled"}
            kept: list[dict] = []
            excess = len(_ingest_jobs) - 200
            for idx in range(len(_ingest_jobs) - 1, -1, -1):
                item = _ingest_jobs[idx]
                if excess > 0 and item.get("stage") in terminal_stages:
                    excess -= 1
                    continue
                kept.append(item)
            kept.reverse()
            _ingest_jobs[:] = kept[:200]
    return job_id


def list_all_ingest_jobs() -> list[dict]:
    """返回全部课程的 Wiki 摄入任务快照（供统一任务进度中心聚合）。"""
    with _jobs_lock:
        return [dict(j) for j in _ingest_jobs]


def _update_job(job_id: str, **kwargs) -> None:
    with _jobs_lock:
        for j in _ingest_jobs:
            if j["id"] == job_id:
                j.update(kwargs)
                j["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                if kwargs.get("stage") in _TERMINAL_JOB_STAGES:
                    _persist_terminal_job(j)
                break


def safe_slug(name: str) -> str:
    return re.sub(r"[^\w\u4e00-\u9fa5-]", "_", name.strip())[:60] or "concept"


def _store_base() -> Path:
    return Path(_storage_mgr.get_raw_config()["wiki_store_dir"])


def _wiki_scope() -> str:
    """Wiki 知识库范围：course=按课程隔离（默认）/ global=全课程共享根库。"""
    scope = _storage_mgr.get_raw_config().get("wiki_scope", "course")
    return scope if scope in ("course", "global") else "course"


def _is_wiki_global() -> bool:
    return _wiki_scope() == "global"


def _course_label(course: str = "kcsm") -> str:
    """schema 默认模板 / index 标题行用的课程标签：global 模式统一显示「全局知识库」。"""
    return "全局知识库" if _is_wiki_global() else course


def _wiki_paths(course: str = "kcsm"):
    """按课程解析 Wiki 目录（默认课程 kcsm/default 复用根目录，兼容已有词条）。

    全局共享模式忽略 course 一律指向根库，所有 wiki 端点经此漏斗自动全局化；
    `get_wiki_store` 本身保留课程隔离能力，开关可随时切回。
    """
    if _is_wiki_global():
        return get_wiki_store(_store_base(), "kcsm")
    return get_wiki_store(_store_base(), course)


# 启动时初始化默认目录
_wiki_paths()


def _field(obj: Any, name: str, default: Any = None) -> Any:
    """
    同时兼容 ORM 对象与 dict 的字段读取。

    供应商来自 `get_enabled_providers()`（SQLAlchemy 对象），
    但模型来自 `get_all_models()`（已转成 dict）。之前把两者当同一种类型用，
    在「没有显式指定模型名」的分支里会抛
    `'dict' object has no attribute 'provider_id'`。
    """
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def resolve_llm(
    provider_id: Optional[str] = None,
    model_name: Optional[str] = None,
    role: str = "chat",
    model_override: bool = False,
) -> tuple[OpenAI, str]:
    """按「多模型角色分工 → 请求指定模型 → 数据库默认启用供应商」优先级解析 LLM。

    `model_override=True` 时优先级反转为「请求指定模型 → 角色分工」，
    供问答面板显式选择模型使用；默认 False，摄入/巡检等角色分工不受影响。
    """
    roles = _roles_mgr.get_roles()
    role_cfg = roles.get(role) or {}
    if model_override:
        eff_provider_id = provider_id or role_cfg.get("provider_id")
        eff_model_name = model_name or role_cfg.get("model_name")
    else:
        eff_provider_id = role_cfg.get("provider_id") or provider_id
        eff_model_name = role_cfg.get("model_name") or model_name

    provider = None
    if eff_provider_id:
        p = get_provider_by_id(eff_provider_id)
        if p and str(_field(p, "api_key") or "").strip():
            provider = p

    if provider is None:
        for p in get_enabled_providers():
            if str(_field(p, "api_key") or "").strip():
                provider = p
                break

    if provider is None:
        raise HTTPException(
            status_code=400,
            detail="尚未配置可用的模型供应商，请先在前端「设置 → 模型供应商」中添加并启用供应商及 API Key",
        )

    provider_id_value = _field(provider, "id")
    all_models = get_all_models()
    provider_models = [
        str(_field(m, "model_name") or "").strip()
        for m in all_models
        if _field(m, "provider_id") == provider_id_value
    ]
    provider_models = [m for m in provider_models if m]
    resolved_model = (eff_model_name or "").strip()
    # 角色分工/请求指定的模型可能已不在该供应商的启用列表里（用户在「AI 模型设置」
    # 里删旧模型、换新模型后，ai_roles 仍记着旧名字）。此时不能盲用失效模型，
    # 回退到该供应商首个启用模型，让 Wiki 摄入/问答跟随最新的模型配置。
    if resolved_model and provider_models and resolved_model not in provider_models:
        logger.warning(
            "模型「%s」已不在供应商「%s」启用列表，回退到「%s」",
            resolved_model, provider_id_value, provider_models[0],
        )
        resolved_model = provider_models[0]
    if not resolved_model:
        matched = [m for m in all_models if _field(m, "provider_id") == provider_id_value]
        if matched:
            resolved_model = str(_field(matched[0], "model_name") or "").strip()
        elif all_models:
            resolved_model = str(_field(all_models[0], "model_name") or "").strip()

        if not resolved_model:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"供应商「{_field(provider, 'name', '')}」下未配置模型，"
                    "请在「设置 → 模型供应商」中勾选或添加模型"
                ),
            )

    client = OpenAI(
        api_key=_field(provider, "api_key"),
        base_url=_field(provider, "base_url"),
        # 推理模型 + 大 max_tokens 的抽取/编译单次调用可达数分钟，
        # 120s 会频繁 Request timed out；重试由 LlmGateway 统一控制。
        timeout=600.0,
        max_retries=0,
    )
    return client, resolved_model


def _gateway(
    provider_id: Optional[str],
    model_name: Optional[str],
    role: str,
    model_override: bool = False,
) -> tuple[LlmGateway, str]:
    client, model = resolve_llm(provider_id, model_name, role=role, model_override=model_override)
    return LlmGateway(client, model), model


def parse_courseware(path: Path, progress=None, on_poll=None) -> str:
    """解析不可变原始课件 (.pptx / .pdf / .md / .txt) 纯文本。

    PDF 优先走 MinerU 在线 API 转 Markdown（对齐上游插件，扫描件/表格/公式更完整）；
    设置页未启用时回退 pypdf 本地文本提取；MinerU 转换失败显式抛错，
    让摄入任务可见失败、可重试，不静默降级。
    `on_poll` 透传给 MinerU 轮询，供摄入侧在长解析期间响应暂停/取消。
    """
    ext = path.suffix.lower()
    if ext == ".pptx":
        prs = Presentation(str(path))
        out = []
        for i, s in enumerate(prs.slides, 1):
            txt = [sh.text_frame.text.strip() for sh in s.shapes if sh.has_text_frame]
            for sh in s.shapes:
                if sh.has_table:
                    for r in sh.table.rows:
                        txt.append(" | ".join(c.text.strip() for c in r.cells))
            if any(txt):
                out.append(f"[Slide {i}]\n" + "\n".join(filter(None, txt)))
        return "\n\n".join(out)
    if ext == ".pdf":
        if mineru.is_enabled():
            return mineru.pdf_to_markdown(path, progress=progress, on_poll=on_poll)
        logger.warning("MinerU 未启用，PDF《%s》回退 pypdf 本地文本提取", path.name)
        return "\n\n".join(
            f"[Page {i + 1}]\n{p.extract_text() or ''}"
            for i, p in enumerate(PdfReader(str(path)).pages)
        )
    return path.read_text(encoding="utf-8-sig", errors="replace")


# ── 摄入后台任务 ────────────────────────────────────────────────────────────

def bg_ingest_doc(
    filename: str,
    text: str = "",
    provider_id: Optional[str] = None,
    model_name: Optional[str] = None,
    video_context: str = "",
    course: str = "kcsm",
    job_id: Optional[str] = None,
    source_tags: tuple[str, ...] = ("courseware",),
    force: bool = False,
    raw_path: Optional[Path] = None,
) -> None:
    """摄入算子：把原始课件（及关联视频笔记）编译成结构化双链 Wiki 词条。"""
    started = time.time()
    if job_id:
        with _wiki_queue_lock:
            _active_wiki_jobs.add(job_id)
    slot = _WikiWorkSlot()
    try:
        slot.acquire()
        paths = _wiki_paths(course)
        store = paths.store

        if not text and raw_path is not None:
            _wait_if_wiki_paused(job_id, "parsing", 20, f"正在解析课件《{filename}》...", slot=slot)
            if job_id:
                _update_job(job_id, stage="parsing", progress=20, message=f"正在解析课件《{filename}》...")

            def _parse_progress(stage: str, pct: int, msg: str) -> None:
                if job_id:
                    # 已暂停时不被轮询进度覆盖回 parsing（否则暂停瞬间被下一轮报告抢写）
                    if job_id in _paused_wiki_jobs:
                        return
                    _update_job(job_id, stage=stage, progress=pct, message=msg)

            def _parse_pause_hook() -> float:
                # MinerU 轮询每轮调用：暂停时让出名额并挂起（不再被进度回调覆盖回 parsing），
                # 返回挂起秒数顺延解析超时窗口；取消时抛 _WikiJobCancelled 中断转换。
                t0 = time.monotonic()
                _wait_if_wiki_paused(
                    job_id, "parsing", 25,
                    f"MinerU 解析《{filename}》已暂停，点击「继续」恢复", slot=slot,
                )
                return time.monotonic() - t0

            text = parse_courseware(raw_path, progress=_parse_progress, on_poll=_parse_pause_hook)

        _wait_if_wiki_paused(job_id, "compiling", 40, f"已恢复，正在调用大模型编译《{filename}》...", slot=slot)
        if job_id:
            _update_job(job_id, stage="compiling", progress=40, message=f"正在调用大模型编译《{filename}》...")

        gateway, model = _gateway(provider_id, model_name, role="compile")

        content = text
        if video_context.strip():
            content = f"{text}\n\n配套视频笔记/转写上下文（交叉印证用）：\n{video_context[:12000]}"

        def _progress(stage: str, progress: int, message: str) -> None:
            if not job_id:
                return
            # writing 必须透传为 writing：旧映射 writing→compiling 会让前端步进器
            # 在写入阶段退回「分析知识点」节点，与进度条（62~85%）不同步
            stage_map = {
                "analyzing": "analyzing",
                "writing": "writing",
                "source": "organizing",
            }
            _update_job(
                job_id,
                stage=stage_map.get(stage, "compiling"),
                progress=progress,
                message=message,
            )
            _wait_if_wiki_paused(job_id, stage_map.get(stage, "compiling"), progress, message, slot=slot)

        def _should_continue() -> bool:
            return job_id is None or job_id not in _cancelled_wiki_jobs

        # 来源页打课程归属标签（两种模式都打），供摄入台账与关联看板按课程过滤
        course_tag = f"course:{(course or 'kcsm').strip() or 'kcsm'}"
        source_tags = tuple(t for t in source_tags if not str(t).startswith("course:")) + (course_tag,)
        schema_text = load_schema(store, _course_label(course))
        # 视频笔记没有对应的 raw 文件，来源页的「原始文件」不应指向不存在的路径；
        # 只有真正上传的课件才回填 `raw/<文件名>`。
        raw_rel_path = f"raw/{filename}" if "courseware" in source_tags else ""
        course_lock = _get_course_lock(course)
        result = wiki_ingest.ingest_source(
            store,
            filename,
            content,
            gateway,
            schema_text=schema_text,
            raw_rel_path=raw_rel_path,
            source_tags=source_tags,
            progress=_progress,
            should_continue=_should_continue,
            force=force,
            write_lock=course_lock,
        )
        _wait_if_wiki_paused(job_id, "organizing", 90, "已恢复，正在整理 index.md 与 log.md...", slot=slot)
        if job_id:
            _update_job(job_id, stage="organizing", progress=90, message="正在整理 index.md 与 log.md...")
        with course_lock:
            wiki_ingest.finalize_ingest(
                store,
                _course_label(course),
                op=f"INGEST:{filename}",
                title=filename,
                result=result,
                metrics={"duration_sec": time.time() - started, "model": model},
            )

        touched = [*result.created, *result.updated]
        if job_id:
            # 替换摄入收尾：队列项携带 replace_cleanup（随队列落盘，重启续跑不丢）时，
            # 先标旧来源页 superseded，再复查引用，无引用才删旧 raw；
            # 清理失败不阻断摄入成功态，报告写进 extra 供任务中心展示。
            cleanup_report = None
            with _wiki_queue_lock:
                q_items = _load_wiki_queue()
            q_rec = next((x for x in q_items if x.get("id") == job_id), None)
            cleanup = (q_rec or {}).get("replace_cleanup")
            if cleanup:
                try:
                    from app.services.wiki.replace import perform_replace_cleanup

                    cleanup_report = perform_replace_cleanup(
                        _wiki_paths(cleanup.get("course") or course), cleanup, q_items
                    )
                except Exception as ce:  # noqa: BLE001 - 清理失败不影响摄入结果
                    logger.error(f"替换收尾清理失败 job={job_id}: {ce}")
                    cleanup_report = {
                        "error": str(ce),
                        "old_raw": str(cleanup.get("old_raw") or ""),
                        "deleted": False,
                    }
            extra = {
                "skipped": bool(result.skipped),
                "skip_reason": result.reason if result.skipped else "",
                "source_page": result.source_page if result.skipped else "",
            }
            if cleanup_report is not None:
                extra["replace_cleanup"] = cleanup_report
            _update_job(
                job_id,
                stage="done",
                progress=100,
                message=(
                    f"摄入完成，新增 {len(result.created)} 篇、更新 {len(result.updated)} 篇词条"
                    if not result.skipped
                    else f"已存在，已跳过：{result.reason}"
                ),
                touched_pages=touched,
                extra=extra,
            )
            _remove_wiki_queue_item(job_id)
    except _WikiJobCancelled:
        if job_id:
            _update_job(job_id, stage="cancelled", message="已取消摄入")
            _remove_wiki_queue_item(job_id)
        return
    except Exception as e:
        if job_id:
            logger.error(f"Wiki 摄入失败 job={job_id} 《{filename}》: {e}")
            _update_job(
                job_id,
                stage="failed",
                progress=100,
                message=f"摄入失败：{e}",
                error=str(e),
            )
            # 失败保留队列记录（含全部摄入参数与真因），供「重试」按钮原样重新入队
            _update_wiki_queue_stage(job_id, "failed", error=str(e))
        raise
    finally:
        slot.release()
        if job_id:
            with _wiki_queue_lock:
                _active_wiki_jobs.discard(job_id)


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
    # False 时答案不带 [[双链]] 与「依据词条清单」（右侧「AI 对话」用）
    include_citations: bool = True
    # 用户自定义补充指令：追加到内置系统提示词之后（空串不追加）
    system_prompt: str = ""
    # True 时请求 provider_id/model_name 优先于 ai_roles chat 角色配置
    model_override: bool = False


class WikiIngestAnswerReq(BaseModel):
    """把一轮问答显式沉淀进知识库（替代原来的自动回写）。"""

    question: str = Field(..., min_length=2)
    answer: str = Field(..., min_length=2)
    title: str = ""
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    course: str = "kcsm"


class WikiLintReq(BaseModel):
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    course: str = "kcsm"


class WikiContradictionPageEdit(BaseModel):
    path: str
    body: str


class WikiContradictionResolveReq(BaseModel):
    course: str = "kcsm"
    page: str
    resolution: str
    # record=裁定留档（保留矛盾页与引用） / resolve=裁定并消解（删页+清引用）
    action: str = "record"
    page_edits: list[WikiContradictionPageEdit] = []


class WikiNoteIngestReq(BaseModel):
    title: str = "当前视频笔记"
    content: str = Field(..., min_length=10)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    course: str = "kcsm"


class WikiMigrateReq(BaseModel):
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    course: str = "kcsm"
    # 只生成迁移计划、不改动文件（用于先看一眼会怎么分）
    dry_run: bool = False


class WikiSchemaReq(BaseModel):
    content: str = ""
    course: str = "kcsm"


class WikiIngestStagedReq(BaseModel):
    course: str = "kcsm"
    filenames: list[str] = Field(..., min_length=1)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None
    video_context: str = ""
    force: bool = False


def _save_raw_file(raw_dir: Path, name: str, fileobj, course: str) -> str:
    """保存上传课件到 raw/，返回实际落盘文件名。

    全局共享模式下同名文件先比内容 sha256：相同幂等跳过（返回已有文件名）；
    不同则改名为 `{stem}__{课程slug}{suffix}` 避免跨课程覆盖。
    课程模式保持原有同名覆盖语义。
    """
    dest = (raw_dir / name).resolve()
    if dest.parent != raw_dir.resolve():
        raise HTTPException(400, f"非法文件名: {name}")
    if _is_wiki_global() and dest.exists():
        data = fileobj.read()
        new_hash = hashlib.sha256(data).hexdigest()
        if hashlib.sha256(dest.read_bytes()).hexdigest() == new_hash:
            return name
        stem, suffix = Path(name).stem, Path(name).suffix
        course_slug = safe_slug(course or "kcsm")
        dest = (raw_dir / f"{stem}__{course_slug}{suffix}").resolve()
        seq = 2
        while dest.exists():
            if hashlib.sha256(dest.read_bytes()).hexdigest() == new_hash:
                return dest.name
            dest = (raw_dir / f"{stem}__{course_slug}_{seq}{suffix}").resolve()
            seq += 1
        dest.write_bytes(data)
        return dest.name
    with open(dest, "wb") as out:
        shutil.copyfileobj(fileobj, out, length=1024 * 1024)
    return name


@router.post("/wiki/upload-raw")
def upload_raw_courseware(
    files: list[UploadFile] = File(...),
    course: str = Form(default="kcsm"),
    _admin: dict = Depends(require_admin_dep),
):
    """仅上传原始课件到 raw/ 暂存，不触发 LLM Wiki 摄入（供批量整理后统一触发）。"""
    paths = _wiki_paths(course)
    uploaded: list[str] = []
    for f in files:
        name = Path(f.filename or "").name
        if not name or Path(name).suffix.lower() not in {".pptx", ".pdf", ".md", ".txt"}:
            raise HTTPException(400, f"仅支持 .pptx/.pdf/.md/.txt 课件: {name}")
        uploaded.append(_save_raw_file(paths.raw_dir, name, f.file, course))
    return {"uploaded": uploaded, "course": course}


@router.post("/wiki/ingest-staged")
def ingest_staged_courseware(
    req: WikiIngestStagedReq,
    bg: BackgroundTasks,
    _admin: dict = Depends(require_admin_dep),
):
    """对已暂存在 raw/ 中的课件按需启动 LLM Wiki 后台摄入任务。"""
    resolve_llm(req.provider_id, req.model_name, role="compile")
    paths = _wiki_paths(req.course)
    raw_root = paths.raw_dir.resolve()

    resolved_targets: list[tuple[str, Path]] = []
    for raw_name in req.filenames:
        safe_name = Path(raw_name or "").name
        if not safe_name:
            raise HTTPException(400, "课件文件名不能为空")
        p = (paths.raw_dir / safe_name).resolve()
        if p.parent != raw_root or not p.exists() or not p.is_file():
            raise HTTPException(404, f"原始课件不存在: {safe_name}")
        resolved_targets.append((safe_name, p))

    ingesting: list[str] = []
    job_ids: list[str] = []
    batch_tasks: list[tuple[tuple, dict]] = []
    for safe_name, p in resolved_targets:
        job_id = _create_job(req.course, safe_name)
        _update_job(job_id, stage="queued", progress=10, message=f"已加入后台解析与摄入队列《{safe_name}》...")
        _persist_wiki_queue_item({
            "id": job_id,
            "filename": safe_name,
            "text": "",
            "provider_id": req.provider_id,
            "model_name": req.model_name,
            "video_context": req.video_context,
            "course": req.course,
            "source_tags": ["courseware"],
            "force": req.force,
            "raw_path": str(p),
            "stage": "queued",
        })
        batch_tasks.append((
            (
                safe_name,
                "",
                req.provider_id,
                req.model_name,
                req.video_context,
                req.course,
                job_id,
                ("courseware",),
                req.force,
            ),
            {"raw_path": p},
        ))
        ingesting.append(safe_name)
        job_ids.append(job_id)

    if batch_tasks:
        bg.add_task(_dispatch_wiki_ingest_batch, batch_tasks)

    return {"course": req.course, "job_ids": job_ids, "ingesting": ingesting}


@router.post("/wiki/ingest")
def upload_courseware(
    bg: BackgroundTasks,
    files: list[UploadFile] = File(...),
    provider_id: Optional[str] = Form(default=None),
    model_name: Optional[str] = Form(default=None),
    video_context: str = Form(default=""),
    course: str = Form(default="kcsm"),
    _admin: dict = Depends(require_admin_dep),
):
    resolve_llm(provider_id, model_name, role="compile")
    paths = _wiki_paths(course)
    names = []
    job_ids = []
    batch_tasks: list[tuple[tuple, dict]] = []
    for f in files:
        name = Path(f.filename or "").name
        if not name or Path(name).suffix.lower() not in {".pptx", ".pdf", ".md", ".txt"}:
            raise HTTPException(400, f"仅支持 .pptx/.pdf/.md/.txt 课件: {name}")
        # 全局模式下同名异内容会改名落盘，job/队列一律使用实际保存名
        saved = _save_raw_file(paths.raw_dir, name, f.file, course)
        dest = (paths.raw_dir / saved).resolve()
        job_id = _create_job(course, saved)
        _update_job(job_id, stage="queued", progress=10, message=f"已保存课件《{saved}》，等待后台解析与摄入...")
        _persist_wiki_queue_item({
            "id": job_id,
            "filename": saved,
            "text": "",
            "provider_id": provider_id,
            "model_name": model_name,
            "video_context": video_context,
            "course": course,
            "source_tags": ["courseware"],
            "force": False,
            "raw_path": str(dest),
            "stage": "queued",
        })
        batch_tasks.append((
            (
                saved,
                "",
                provider_id,
                model_name,
                video_context,
                course,
                job_id,
            ),
            {"raw_path": dest},
        ))
        names.append(saved)
        job_ids.append(job_id)
    if batch_tasks:
        bg.add_task(_dispatch_wiki_ingest_batch, batch_tasks)
    return {"ingesting": names, "course": course, "job_ids": job_ids}


@router.post("/wiki/ingest-note")
def ingest_current_note(
    req: WikiNoteIngestReq,
    bg: BackgroundTasks,
    _admin: dict = Depends(require_admin_dep),
):
    """将当前视频生成的笔记内容直接编译并入指定课程 Wiki"""
    resolve_llm(req.provider_id, req.model_name, role="compile")
    label = f"视频笔记-{req.title}"
    job_id = _create_job(req.course, label)
    _persist_wiki_queue_item({
        "id": job_id,
        "filename": label,
        "text": req.content,
        "provider_id": req.provider_id,
        "model_name": req.model_name,
        "video_context": "",
        "course": req.course,
        "source_tags": ["video-note"],
        "force": False,
        "raw_path": "",
        "stage": "queued",
    })
    bg.add_task(
        _dispatch_wiki_ingest_batch,
        [(
            (
                label,
                req.content,
                req.provider_id,
                req.model_name,
                "",
                req.course,
                job_id,
                ("video-note",),
            ),
            {},
        )],
    )
    return {"ingesting": req.title, "course": req.course, "job_id": job_id}


@router.get("/wiki/jobs")
def list_ingest_jobs(course: str = Query(default="kcsm")):
    """获取当前课程的课件自动摄入进度任务列表（全局共享模式返回全部课程）"""
    with _jobs_lock:
        if _is_wiki_global():
            items = [dict(j) for j in _ingest_jobs]
        else:
            items = [dict(j) for j in _ingest_jobs if j["course"].lower() == (course or "kcsm").lower()]
    return {"jobs": items[:10]}


@router.post("/wiki/jobs/{job_id}/pause")
def pause_ingest_job(job_id: str, _admin: dict = Depends(require_admin_dep)):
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
    _update_wiki_queue_stage(job_id, "paused")
    return {"job_id": job_id, "stage": "paused"}


@router.post("/wiki/jobs/{job_id}/resume")
def resume_ingest_job(job_id: str, _admin: dict = Depends(require_admin_dep)):
    """恢复已暂停的 Wiki 摄入任务"""
    found = None
    with _jobs_lock:
        for j in _ingest_jobs:
            if j["id"] == job_id:
                found = j
                break
    if not found:
        raise HTTPException(404, "摄入任务不存在")
    if found["stage"] in ("done", "failed", "cancelled"):
        return {"job_id": job_id, "stage": found["stage"], "message": "任务已结束"}
    with _wiki_pause_cond:
        _paused_wiki_jobs.discard(job_id)
        _wiki_pause_cond.notify_all()
    # 不抢写 compiling/进行中：worker 可能还在等并发名额，抢写会让任务中心
    # 出现「2 并发却看到 3 个进行中」的误导。保持排队态，
    # 由 worker 真正拿到名额开跑后自行改写真实阶段。
    _update_job(job_id, stage="queued", message="已恢复，等待空闲并发名额（最多 2 并发）...")
    _update_wiki_queue_stage(job_id, "queued")
    with _wiki_queue_lock:
        is_active = job_id in _active_wiki_jobs
        queued_rec = next((x for x in _load_wiki_queue() if x.get("id") == job_id), None)
    if not is_active and queued_rec is not None:
        _submit_wiki_job_from_record(queued_rec)
    return {"job_id": job_id, "stage": "queued"}


@router.post("/wiki/jobs/{job_id}/cancel")
def cancel_ingest_job(job_id: str, _admin: dict = Depends(require_admin_dep)):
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
    _remove_wiki_queue_item(job_id)
    return {"job_id": job_id, "stage": "cancelled"}


@router.post("/wiki/jobs/{job_id}/retry")
def retry_ingest_job(job_id: str, _admin: dict = Depends(require_admin_dep)):
    """重试失败的 Wiki 摄入任务：复用落盘队列里的原始摄入参数重新入队"""
    found = None
    with _jobs_lock:
        for j in _ingest_jobs:
            if j["id"] == job_id:
                found = j
                break
    if not found:
        raise HTTPException(404, "摄入任务不存在")
    if found["stage"] != "failed":
        raise HTTPException(400, "仅失败的摄入任务支持重试")
    with _wiki_queue_lock:
        rec = next((x for x in _load_wiki_queue() if x.get("id") == job_id), None)
    if rec is None:
        # 断点丢失但原始课件还在 raw/ → 重建参数直接重试，免去重新上传
        rec = _rebuild_queue_record_from_raw(found)
    if rec is None:
        raise HTTPException(400, "重试参数缺失，请重新上传课件后再摄入")
    raw_path_str = rec.get("raw_path") or ""
    if raw_path_str and not Path(raw_path_str).exists():
        raise HTTPException(400, "原始课件文件已不存在，请重新上传后再摄入")
    with _wiki_pause_cond:
        _paused_wiki_jobs.discard(job_id)
        _wiki_pause_cond.notify_all()
    _update_wiki_queue_stage(job_id, "queued", error="")
    _update_job(
        job_id,
        stage="queued",
        progress=10,
        message="已重新加入摄入队列...",
        error="",
        touched_pages=[],
    )
    if not _submit_wiki_job_from_record(rec):
        raise HTTPException(409, "任务已在运行中，请勿重复重试")
    return {"job_id": job_id, "stage": "queued"}


def _raw_file_references(store: Path, filename: str) -> list[dict]:
    """删课件前的全局引用检查：来源页 source_file + 视频任务 pdf_filename 绑定。"""
    refs: list[dict] = []
    raw_rel = f"raw/{filename}"
    for rec in list_all_pages(store):
        if rec.folder == "sources" and rec.source_file == raw_rel:
            refs.append({"type": "source_page", "ref": rec.rel_path})
    from app.db.video_task_dao import list_pdf_bindings
    for task_id, pdf in list_pdf_bindings().items():
        if pdf == filename:
            refs.append({"type": "video_task", "ref": str(task_id)})
    return refs


@router.delete("/wiki/raw/{filename}")
def delete_raw_file(
    filename: str,
    course: str = Query(default="kcsm"),
    force: bool = Query(default=False),
    _admin: dict = Depends(require_admin_dep),
):
    """删除 raw/ 中的原始课件并自动刷新总目录，方便重新上传触发重新摄入。

    全局共享模式下先检查跨课程引用（视频绑定/来源页），有引用返回 409 + 清单，
    管理员确认后带 `force=true` 强制删除；课程模式行为不变。
    """
    paths = _wiki_paths(course)
    safe_name = Path(filename).name
    p = (paths.raw_dir / safe_name).resolve()
    if not p.exists() or p.parent != paths.raw_dir.resolve():
        raise HTTPException(404, "原始课件不存在")
    if _is_wiki_global() and not force:
        refs = _raw_file_references(paths.store, safe_name)
        if refs:
            raise HTTPException(
                409,
                detail={
                    "message": f"课件《{safe_name}》仍被 {len(refs)} 处引用，确认后带 force=true 强制删除",
                    "references": refs,
                },
            )
    p.unlink()
    with _get_course_lock(course):
        wiki_store.append_log_entry(
            paths.store,
            op="DELETE-RAW",
            title=safe_name,
            summary=f"删除原始课件《{safe_name}》" + ("（强制，存在引用）" if force and _is_wiki_global() else ""),
        )
        wiki_store.regenerate_index_file(paths.store, _course_label(course))
    return {"deleted": safe_name}


@router.post("/vlm/ask-frame")
def ask_cropped_frame(req: FrameAskReq, _user: dict = Depends(require_login_dep)):
    # 视觉推理可能超过反代空闲超时（~60s），慢调用自动转心跳流式保活
    def _work():
        client, model = resolve_llm(req.provider_id, req.model_name, role="vlm")
        paths = _wiki_paths(req.course)
        ts = f"{int(req.timestamp_sec // 60):02d}:{int(req.timestamp_sec % 60):02d}"
        haystack = (req.question + " " + req.subtitle_context).lower()
        wiki_ctx = "\n".join(
            rec.body[:1000]
            for rec in list_all_pages(paths.store)
            if any(token and token.lower() in haystack for token in [rec.slug, rec.title, *rec.aliases])
        )[:8000]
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
        # 框选问答同样不自动回写 Wiki；需要沉淀时由前端「存入知识库」显式触发。
        return {"answer": ans, "model": model}

    return run_json_with_heartbeat(_work)


@router.post("/wiki/ingest-answer")
def ingest_answer(
    req: WikiIngestAnswerReq,
    _admin: dict = Depends(require_admin_dep),
):
    """
    把一轮问答显式沉淀进 Wiki（管理员）。

    问答默认**不再自动回写**，改由前端每条 AI 回答下方的「存入知识库」按钮触发。
    同一段问答重复提交会命中来源页内容哈希去重，直接返回 `skipped=true`。
    """
    gateway, model = _gateway(req.provider_id, req.model_name, role="compile")
    paths = _wiki_paths(req.course)
    schema_text = load_schema(paths.store, _course_label(req.course))

    label = (req.title or "").strip()
    if label:
        label = f"问答-{label}"
    else:
        label = "问答沉淀"

    with _get_course_lock(req.course):
        result = wiki_ingest.ingest_conversation(
            paths.store,
            label,
            req.question,
            req.answer,
            gateway,
            schema_text=schema_text,
            course=req.course,
        )
        if not result.skipped:
            wiki_ingest.finalize_ingest(
                paths.store,
                _course_label(req.course),
                op="INGEST-ANSWER",
                title=label,
                result=result,
                metrics={"model": model},
            )

    saved = bool(result.created or result.updated or result.source_page) and not result.skipped
    return {
        "saved": saved,
        "skipped": result.skipped,
        "reason": result.reason,
        "created": result.created,
        "updated": result.updated,
        "source_page": result.source_page,
        "model": model,
    }


@router.get("/wiki/scope")
def get_wiki_scope():
    """当前 Wiki 知识库范围（course=按课程隔离 / global=全局共享），供前端看板/标题适配。"""
    return {"wiki_scope": _wiki_scope()}


@router.get("/wiki/merge-rename-map")
def get_merge_rename_map():
    """迁移改名映射（旧 raw 文件名 → {new, course}），供前端本地 N:M 绑定水合重映射。"""
    from app.services.wiki.migrate import MERGE_RENAME_MAP_FILE

    path = _store_base() / MERGE_RENAME_MAP_FILE
    data = read_json_safe(str(path)) if path.exists() else {}
    return {"rename_map": data if isinstance(data, dict) else {}}


@router.get("/wiki/overview")
def get_overview(course: str = Query(default="kcsm")):
    """课程 Wiki 总览：索引、审计日志、词条清单与原始课件清单。"""
    paths = _wiki_paths(course)
    records = list_all_pages(paths.store)
    page_refs = [
        {
            "path": rec.rel_path,
            "slug": rec.slug,
            "folder": rec.folder,
            "title": rec.title,
            "aliases": rec.aliases,
            "tags": rec.tags,
            "summary": rec.summary,
            "reviewed": rec.reviewed,
            "sources": rec.sources,
        }
        for rec in records
    ]
    raws = sorted(p.name for p in paths.raw_dir.iterdir() if p.is_file())
    return {
        "course": course,
        "wiki_scope": _wiki_scope(),
        "store_path": str(paths.store.resolve()),
        "index": paths.index_file.read_text(encoding="utf-8"),
        "log": paths.log_file.read_text(encoding="utf-8"),
        # 兼容旧前端：裸 slug 列表（用于自动跟随匹配）
        "pages": sorted({rec.slug for rec in records}),
        # 新结构：带目录的完整词条引用（用于分组侧边栏与跳转）
        "page_refs": page_refs,
        "counts": {
            "total": len(records),
            "entities": sum(1 for r in records if r.folder == "entities"),
            "concepts": sum(1 for r in records if r.folder == "concepts"),
            "sources": sum(1 for r in records if r.folder == "sources"),
            "contradictions": sum(1 for r in records if r.folder == "contradictions"),
            "legacy": sum(1 for r in records if r.folder == "pages"),
            "raw_files": len(raws),
        },
        "raw_files": raws,
    }


@router.post("/wiki/regenerate-index")
def regenerate_index(
    course: str = Query(default="kcsm"),
    _admin: dict = Depends(require_admin_dep),
):
    """扫描全部词条与原始课件，重新生成结构化 index.md 总目录。"""
    with _get_course_lock(course):
        paths = _wiki_paths(course)
        new_index, counts = wiki_store.regenerate_index_file(paths.store, _course_label(course))
        wiki_store.append_log_entry(
            paths.store,
            op="REGENERATE-INDEX",
            title="重建总目录",
            summary=f"重建总目录（{counts['total_pages']} 篇词条，{counts['raw_files']} 份课件）",
        )
    return {
        "index": new_index,
        "pages_count": counts["total_pages"],
        "raw_count": counts["raw_files"],
        "counts": counts,
    }


@router.post("/wiki/migrate-pages")
def migrate_legacy_pages(
    req: WikiMigrateReq,
    _admin: dict = Depends(require_admin_dep),
):
    """
    把历史 `wiki/pages/*.md` 按类型归位到 entities/ concepts/ sources/。

    旧版实现把所有词条平铺写在 `pages/`，导致侧边栏只能显示一个扁平分组。
    该接口先分类（frontmatter type → LLM 判定 → 保守归概念），再移动文件、
    补齐 frontmatter、改写 `[[pages/x]]` 双链，最后重建索引并写审计日志。
    """
    paths = _wiki_paths(req.course)
    schema_text = load_schema(paths.store, _course_label(req.course))

    gateway = None
    model = ""
    try:
        gateway, model = _gateway(req.provider_id, req.model_name, role="compile")
    except HTTPException:
        # 没有可用模型也能迁移：有 type 的按 type，其余保守归为概念
        gateway = None

    plan = wiki_migrate.plan_legacy_migration(
        paths.store, gateway, schema_text=schema_text
    )
    planned_payload = [
        {
            "path": item.rel_path,
            "target": item.target_rel_path,
            "type": item.target_type,
            "title": item.title,
            "reason": item.reason,
        }
        for item in plan
    ]

    if req.dry_run:
        return {
            "dry_run": True,
            "planned": planned_payload,
            "planned_count": len(planned_payload),
            "model": model,
        }

    with _get_course_lock(req.course):
        result = wiki_migrate.apply_legacy_migration(
            paths.store, plan, course=_course_label(req.course)
        )

    return {
        "dry_run": False,
        "planned": planned_payload,
        "planned_count": len(planned_payload),
        "moved": result.moved,
        "moved_count": len(result.moved),
        "skipped": result.skipped,
        "conflicts": result.conflicts,
        "model": model,
    }


class WikiMergeCoursesReq(BaseModel):
    # 只生成合并计划、不改动文件（用于先看一眼会怎么合）
    dry_run: bool = False


def _run_merge_courses_job(job_id: str, base: Path) -> None:
    from app.services import task_center

    def _progress(stage: str, pct: int, msg: str) -> None:
        task_center.update_job(job_id, stage=stage, progress=pct, message=msg)

    try:
        # 实跑全程持全局单锁，与摄入/问答沉淀/删课件串行
        with _get_course_lock("kcsm"):
            report = wiki_migrate.merge_course_stores(base, dry_run=False, progress=_progress)
        task_center.update_job(
            job_id,
            stage="done",
            status="done",
            progress=100,
            message=(
                f"合并完成：词条移动 {len(report['pages_moved'])}、改名 {len(report['pages_renamed'])}、"
                f"跳过 {len(report['pages_skipped'])}；课件移动 {len(report['raw_moved'])}、"
                f"改名 {len(report['raw_renamed'])}、跳过 {len(report['raw_skipped'])}"
            ),
            extra={"report": report},
        )
    except Exception as exc:
        logger.error(f"课程库合并失败: {exc}", exc_info=True)
        task_center.update_job(job_id, stage="failed", status="failed", progress=100, message=f"合并失败: {exc}")


@router.post("/wiki/merge-courses")
def merge_courses(
    req: WikiMergeCoursesReq,
    bg: BackgroundTasks,
    _admin: dict = Depends(require_admin_dep),
):
    """把 courses/* 存量课程库合并进全局根库（管理员）。

    移动单向门：只移动不删除，无自动逆迁移；幂等可重复执行。
    dry_run 同步返回计划；实跑走后台线程上报任务中心，存在非终态摄入任务时拒绝。
    """
    from app.services import task_center

    base = _store_base()
    if req.dry_run:
        return wiki_migrate.merge_course_stores(base, dry_run=True)
    if not _is_wiki_global():
        raise HTTPException(400, "请先在存储设置把 Wiki 知识库范围切为全局共享，再执行存量合并")
    # 前置检查：队列 + 内存快照双重证据，存在非终态摄入任务时拒绝实跑
    pending = [q for q in _load_wiki_queue() if q.get("stage") not in _TERMINAL_JOB_STAGES]
    if not pending:
        with _jobs_lock:
            pending = [j for j in _ingest_jobs if j.get("stage") not in _TERMINAL_JOB_STAGES]
    if pending:
        raise HTTPException(400, "存在未完成的 Wiki 摄入任务，请先完成或取消后再执行合并")
    job_id = task_center.create_job(
        kind="kb",
        title="合并存量课程库进全局知识库",
        course="",
        stage="queued",
        status="running",
        progress=0,
        message="已提交课程库合并任务...",
    )
    bg.add_task(_run_merge_courses_job, job_id, base)
    return {"job_id": job_id, "status": "running"}


@router.get("/wiki/schema")
def get_wiki_schema(course: str = Query(default="kcsm")):
    """
    读取课程编排规范 `wiki/schema/config.md`。

    该文件会在每次摄入 / 合并 / 问答 / 巡检时注入大模型系统提示词，
    管理员可据此定制本课程的实体概念分类策略。所有登录用户可读。
    """
    paths = _wiki_paths(course)
    content = load_schema(paths.store, _course_label(course))
    return {
        "path": "schema/config.md",
        "content": content,
        "max_bytes": wiki_store.SCHEMA_MAX_BYTES,
    }


@router.put("/wiki/schema")
def put_wiki_schema(
    req: WikiSchemaReq,
    _admin: dict = Depends(require_admin_dep),
):
    """保存编排规范（管理员）。内容原样落盘，不做任何改写。"""
    paths = _wiki_paths(course=req.course)
    try:
        wiki_store.save_schema(paths.store, req.content, _course_label(req.course))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    wiki_store.append_log_entry(
        paths.store,
        op="SCHEMA",
        title="更新编排规范",
        summary=f"管理员更新了 schema/config.md（{len(req.content)} 字符）",
    )
    return {
        "saved": True,
        "path": "schema/config.md",
        "content": load_schema(paths.store, _course_label(req.course)),
    }


@router.post("/wiki/schema/reset")
def reset_wiki_schema(
    course: str = Query(default="kcsm"),
    _admin: dict = Depends(require_admin_dep),
):
    """恢复内置默认编排规范（管理员）。"""
    paths = _wiki_paths(course)
    wiki_store.reset_schema(paths.store, _course_label(course))
    content = load_schema(paths.store, _course_label(course))
    wiki_store.append_log_entry(
        paths.store,
        op="SCHEMA",
        title="恢复默认编排规范",
        summary="管理员把 schema/config.md 恢复为内置默认模板",
    )
    return {"reset": True, "path": "schema/config.md", "content": content}


@router.get("/wiki/export-zip")
def export_wiki_zip(
    course: str = Query(default="kcsm"),
    include_raw: bool = Query(default=True),
    _admin: dict = Depends(require_admin_dep),
):
    """一键打包当前课程的 Obsidian 知识包（wiki/ 全量目录 + 可选 raw/）"""
    paths = _wiki_paths(course)
    buf = io.BytesIO()
    folder = safe_slug("全局知识库") if _is_wiki_global() else safe_slug(course or "KCSM")
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name in ("index.md", "log.md", "lint-report.md"):
            path = paths.wiki_dir / name
            if path.exists():
                zf.write(path, f"{folder}/wiki/{name}")
        schema_file = paths.schema_file
        if schema_file.exists():
            zf.write(schema_file, f"{folder}/wiki/schema/{schema_file.name}")
        for sub in ("entities", "concepts", "sources", "contradictions", "pages"):
            sub_dir = paths.wiki_dir / sub
            if not sub_dir.exists():
                continue
            for md_file in sorted(sub_dir.glob("*.md")):
                zf.write(md_file, f"{folder}/wiki/{sub}/{md_file.name}")
        if include_raw:
            for r in sorted(paths.raw_dir.iterdir()):
                if r.is_file():
                    zf.write(r, f"{folder}/raw/{r.name}")
    buf.seek(0)
    zip_name = f"{folder}-Obsidian-Wiki.zip"
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(zip_name)}"},
    )


@router.get("/wiki/ingest-ledger")
def ingest_ledger(course: str = Query(default="kcsm")):
    """逐源摄入台账：呈现每份课件 / 视频笔记的摄入状态（done / failed / 进行中 /
    not_ingested），供前端「摄入台账」视图。聚合逻辑下沉在 services/wiki/ledger。"""
    return wiki_ledger.build_ingest_ledger(
        _wiki_paths(course),
        course,
        _load_wiki_queue(),
        list_all_ingest_jobs(),
        all_courses=_is_wiki_global(),
    )


@router.get("/wiki/page")
def get_page_by_query(path: str = Query(..., min_length=1), course: str = Query(default="kcsm")):
    """
    按查询参数读取词条正文（推荐用法）。

    词条路径含目录（`entities/Foo`），放在查询参数里可以避免
    URL 路径转义（`%2F`）在不同代理/浏览器上的解码差异。
    """
    paths = _wiki_paths(course)
    file_path, rel_path = wiki_store.resolve_page_file(paths.store, path)
    if file_path is None or rel_path is None:
        raise HTTPException(404, "词条尚未建页")
    rec = wiki_store.load_page_record(file_path, rel_path.split("/")[0])
    return {
        "slug": rec.slug,
        "path": rec.rel_path,
        "title": rec.title,
        "content": rec.body,
        "raw": rec.raw_content,
        "aliases": rec.aliases,
        "tags": rec.tags,
        "sources": rec.sources,
        "reviewed": rec.reviewed,
    }


@router.get("/wiki/page/{slug:path}")
def get_page(slug: str, course: str = Query(default="kcsm")):
    """
    读取词条正文。

    `slug` 既可以是裸文件名（`Foo`），也可以是带目录的完整路径（`entities/Foo`）。
    """
    paths = _wiki_paths(course)
    file_path, rel_path = wiki_store.resolve_page_file(paths.store, slug)
    if file_path is None or rel_path is None:
        raise HTTPException(404, "词条尚未建页")
    rec = wiki_store.load_page_record(file_path, rel_path.split("/")[0])
    return {
        "slug": rec.slug,
        "path": rec.rel_path,
        "title": rec.title,
        "content": rec.body,
        "raw": rec.raw_content,
        "aliases": rec.aliases,
        "tags": rec.tags,
        "sources": rec.sources,
        "reviewed": rec.reviewed,
    }


def _parse_byte_range(range_header: str, file_size: int) -> Optional[tuple[int, int]]:
    """解析单段 HTTP Range 头（bytes=start-end / bytes=start- / bytes=-suffix）。"""
    if not range_header or not range_header.strip().lower().startswith("bytes="):
        return None
    spec = range_header.strip()[6:].split(",", 1)[0].strip()
    if "-" not in spec:
        return None
    start_str, end_str = spec.split("-", 1)
    start_str = start_str.strip()
    end_str = end_str.strip()
    if file_size <= 0:
        return (-1, -1)
    try:
        if start_str == "":
            # suffix range: bytes=-500
            suffix_len = int(end_str)
            if suffix_len <= 0:
                return (-1, -1)
            start = max(0, file_size - suffix_len)
            end = file_size - 1
        else:
            start = int(start_str)
            end = int(end_str) if end_str else (file_size - 1)
            if start < 0 or start >= file_size:
                return (-1, -1)
            end = min(end, file_size - 1)
            if end < start:
                return (-1, -1)
        return (start, end)
    except ValueError:
        return (-1, -1)


def _iter_file_range(path: Path, start: int, end: int, chunk_size: int = 65536):
    remaining = end - start + 1
    with open(path, "rb") as f:
        f.seek(start)
        while remaining > 0:
            chunk = f.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


@router.get("/wiki/raw/{filename}")
def get_raw_file(filename: str, request: Request, course: str = Query(default="kcsm")):
    """在线预览或下载 raw/ 中的原始课件，完整支持 HTTP Range (206) 流式首屏加载。"""
    paths = _wiki_paths(course)
    safe_name = Path(filename).name
    p = (paths.raw_dir / safe_name).resolve()
    if not p.exists() or p.parent != paths.raw_dir.resolve():
        raise HTTPException(404, "原始课件不存在")

    media_type, _ = mimetypes.guess_type(str(p))
    if p.suffix.lower() == ".pdf":
        media_type = "application/pdf"
    media_type = media_type or "application/octet-stream"

    stat = p.stat()
    file_size = stat.st_size
    etag = f'"{stat.st_mtime_ns:x}-{file_size:x}"'
    disposition = f"inline; filename*=UTF-8''{quote(safe_name)}"

    common_headers = {
        "Accept-Ranges": "bytes",
        "ETag": etag,
        "Cache-Control": "public, max-age=3600",
        "Content-Disposition": disposition,
    }

    if_none_match = request.headers.get("if-none-match")
    if if_none_match and if_none_match.strip() == etag:
        return Response(status_code=304, headers=common_headers)

    range_header = request.headers.get("range")
    if range_header:
        parsed = _parse_byte_range(range_header, file_size)
        if parsed is not None:
            start, end = parsed
            if start < 0 or end < start:
                return Response(
                    status_code=416,
                    headers={**common_headers, "Content-Range": f"bytes */{file_size}"},
                )
            content_length = end - start + 1
            headers = {
                **common_headers,
                "Content-Range": f"bytes {start}-{end}/{file_size}",
                "Content-Length": str(content_length),
            }
            return StreamingResponse(
                _iter_file_range(p, start, end),
                status_code=206,
                media_type=media_type,
                headers=headers,
            )

    headers = {
        **common_headers,
        "Content-Length": str(file_size),
    }
    if file_size == 0:
        return Response(content=b"", status_code=200, media_type=media_type, headers=headers)
    return StreamingResponse(
        _iter_file_range(p, 0, file_size - 1),
        status_code=200,
        media_type=media_type,
        headers=headers,
    )


@router.get("/wiki/raw-text/{filename}")
def get_raw_text(filename: str, course: str = Query(default="kcsm")):
    """提取 raw/ 中非 PDF 课件（.pptx/.md/.txt）的文本供阅读区预览"""
    paths = _wiki_paths(course)
    safe_name = Path(filename).name
    p = (paths.raw_dir / safe_name).resolve()
    if not p.exists() or p.parent != paths.raw_dir.resolve():
        raise HTTPException(404, "原始课件不存在")
    return {"filename": safe_name, "content": parse_courseware(p)}


@router.post("/wiki/query")
def query_wiki(req: WikiQueryReq, _user: dict = Depends(require_login_dep)):
    """
    五级种子级联检索 + 有据作答。

    返回字段保持向后兼容（answer / cited / model），并新增检索通道标签。

    注意：问答**不再自动回写** Wiki（避免每次提问都触发一轮「抽取 + 去重 + 建页」）。
    需要沉淀时由前端「存入知识库」按钮显式调用 `/wiki/ingest-answer`。
    """
    # RAG + 工具循环可能超过反代空闲超时（~60s），慢调用自动转心跳流式保活
    def _work():
        gateway, model = _gateway(
            req.provider_id, req.model_name, role="chat", model_override=req.model_override
        )
        paths = _wiki_paths(req.course)
        result = wiki_query.query_wiki(
            paths.store,
            req.question,
            gateway,
            note_context=req.note_context,
            include_citations=req.include_citations,
            system_prompt=req.system_prompt,
        )
        return {
            "answer": result.answer,
            "cited": result.cited,
            "model": model,
            "arm": result.arm,
            "pure_llm": result.pure_llm,
            "llm_augmented": result.llm_augmented,
            "pages": result.pages,
            "note": result.note,
        }

    return run_json_with_heartbeat(_work)


@router.post("/wiki/query-stream")
def query_wiki_stream(req: WikiQueryReq, _user: dict = Depends(require_login_dep)):
    """流式问答：NDJSON 事件流（stage / delta / done / error）。

    检索管线与 /wiki/query 完全一致；区别在于阶段提示实时下发、
    最终回答边生成边推送增量正文，空闲期空白心跳保活（防反代截断）。
    """
    def _worker(push):
        gateway, model = _gateway(
            req.provider_id, req.model_name, role="chat", model_override=req.model_override
        )
        paths = _wiki_paths(req.course)

        def _progress(stage, message):
            push({"type": "stage", "stage": stage, "message": message})

        def _delta(text):
            push({"type": "delta", "text": text})

        result = wiki_query.query_wiki(
            paths.store,
            req.question,
            gateway,
            note_context=req.note_context,
            include_citations=req.include_citations,
            system_prompt=req.system_prompt,
            progress=_progress,
            on_delta=_delta,
        )
        push({
            "type": "done",
            "answer": result.answer,
            "cited": result.cited,
            "model": model,
            "arm": result.arm,
            "pure_llm": result.pure_llm,
            "llm_augmented": result.llm_augmented,
            "pages": result.pages,
            "note": result.note,
        })

    return stream_events_with_heartbeat(_worker)


@router.post("/wiki/contradiction/resolve")
def resolve_wiki_contradiction(
    req: WikiContradictionResolveReq,
    _admin: dict = Depends(require_admin_dep),
):
    """矛盾记录人工裁定（管理员）：record 留档 / resolve 删页清引用。

    路由只做参数解析与鉴权，落盘语义全部下沉 wiki/contradiction.py。
    """
    paths = _wiki_paths(req.course)
    try:
        with _get_course_lock(req.course):
            return wiki_contradiction.resolve_contradiction(
                paths.store,
                req.page,
                req.resolution,
                action=req.action,
                page_edits=[e.model_dump() for e in req.page_edits],
                course_label=_course_label(req.course),
            )
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc))
    except ValueError as exc:
        raise HTTPException(400, str(exc))


# 同一时刻只允许一个巡检 job（LLM 调用昂贵，防重复提交）
_lint_state_lock = threading.Lock()
_lint_running = False

# run_smart_fix_all 的 Phase 0~5 → 任务中心 stage / 进度百分比 / 计数口径
_LINT_PHASE_PROGRESS: dict[str, tuple[str, int]] = {
    "0": ("phase0", 30),
    "1": ("phase1", 42),
    "2": ("phase2", 55),
    "3": ("phase3", 66),
    "4": ("phase4", 78),
    "5": ("phase5", 88),
}


def _run_lint_job(job_id: str, course: str, gateway, paths, schema_text: str) -> None:
    from app.services import task_center

    global _lint_running

    def _prog(stage: str, pct: int, msg: str) -> None:
        task_center.update_job(job_id, stage=stage, progress=pct, message=msg)

    try:
        # 全程持课程/全局写锁，与摄入/问答沉淀/裁定串行
        with _get_course_lock(course):
            _prog("scan", 5, "开始一致性巡检…")

            def _scan_progress(msg: str) -> None:
                if "重复" in msg:
                    _prog("dedup", 15, msg)
                else:
                    _prog("scan", 8, msg)

            report = wiki_lint.run_lint(
                paths.store, gateway, schema_text=schema_text, progress=_scan_progress
            )
            counts = {
                "total_pages": report.total_pages,
                "dead_links": len(report.by_kind("dead_link")),
                "orphans": len(report.by_kind("orphan")),
                "empty_pages": len(report.by_kind("empty_page")),
                "missing_aliases": len(report.by_kind("missing_alias")),
                "tag_violations": len(report.by_kind("tag_violation")),
                "ungrounded_quotes": len(report.by_kind("ungrounded_quote")),
                "contradictions": len(report.by_kind("contradiction")),
            }
            _prog(
                "dedup",
                25,
                f"扫描完成：{counts['total_pages']} 篇词条 · 死链 {counts['dead_links']} · "
                f"孤儿 {counts['orphans']} · 空页 {counts['empty_pages']} · "
                f"缺别名 {counts['missing_aliases']} · 重复候选 {len(report.duplicates)} 组",
            )

            phase_suffix = {
                "0": f"（{counts['missing_aliases']} 条缺别名）",
                "1": f"（{len(report.duplicates)} 组候选）",
                "2": f"（{counts['dead_links']} 条死链）",
                "3": f"（{counts['orphans']} 个孤儿）",
                "4": f"（{counts['empty_pages']} 个空页）",
                "5": f"（{counts['tag_violations']} 条越界标签）",
            }

            def _fix_progress(msg: str) -> None:
                m = re.match(r"Phase (\d)", msg)
                if m and m.group(1) in _LINT_PHASE_PROGRESS:
                    stage, pct = _LINT_PHASE_PROGRESS[m.group(1)]
                    suffix = phase_suffix.get(m.group(1), "")
                    _prog(stage, pct, f"{msg.rstrip('…')}{suffix}…")
                else:
                    _prog("fix", 50, msg)

            updated = wiki_lint.run_smart_fix_all(
                paths.store, report, gateway, schema_text=schema_text, progress=_fix_progress
            )
            _prog("finalize", 92, "重建索引 / 写巡检报告 / 审计账本…")
            if updated:
                wiki_store.regenerate_index_file(paths.store, _course_label(course))
            wiki_lint.write_lint_report(paths.store, report)
            wiki_store.append_log_entry(
                paths.store,
                op="LINT",
                title="一致性巡检",
                updated=updated,
                summary=(
                    f"巡检 {report.total_pages} 篇词条，修复 {len(updated)} 篇；"
                    f"死链 {counts['dead_links']} · 孤儿 {counts['orphans']} · "
                    f"空页 {counts['empty_pages']} · 缺别名 {counts['missing_aliases']}"
                ),
            )
        task_center.update_job(
            job_id,
            stage="done",
            status="done",
            progress=100,
            message=f"巡检完成：修复 {len(updated)} 篇词条",
            extra={"updated": updated, "counts": counts},
        )
    except Exception as exc:
        logger.error(f"一致性巡检失败: {exc}", exc_info=True)
        task_center.update_job(job_id, stage="failed", status="failed", progress=100, message=f"巡检失败: {exc}")
    finally:
        with _lint_state_lock:
            _lint_running = False


@router.post("/wiki/lint")
def lint_wiki(
    req: Optional[WikiLintReq] = None,
    bg: BackgroundTasks = None,
    _admin: dict = Depends(require_admin_dep),
):
    """Lint 算子：后台 job 按因果顺序巡检修复，阶段进度上报任务中心。

    前端拿 job_id 轮询 GET /api/tasks/center 展示进度条与阶段清单；
    巡检可幂等重跑，崩溃后由用户重新发起（与 merge-courses 同策略）。
    """
    from app.services import task_center

    global _lint_running

    pid = req.provider_id if req else None
    mname = req.model_name if req else None
    course = req.course if req else "kcsm"
    # 供应商解析失败（400）在提交前同步暴露，不产生僵尸 job
    gateway, _model = _gateway(pid, mname, role="compile")
    paths = _wiki_paths(course)
    schema_text = load_schema(paths.store, _course_label(course))

    with _lint_state_lock:
        if _lint_running:
            raise HTTPException(400, "已有一致性巡检正在进行，请等待完成后再发起")
        _lint_running = True
    job_id = task_center.create_job(
        kind="kb",
        title="Wiki 一致性巡检",
        course=course,
        stage="queued",
        status="running",
        progress=0,
        message="已提交一致性巡检任务…",
    )
    bg.add_task(_run_lint_job, job_id, course, gateway, paths, schema_text)
    return {"job_id": job_id, "status": "running"}


@router.get("/wiki/lint/report")
def get_lint_report(course: str = Query(default="kcsm")):
    """读取最近一次巡检报告。"""
    paths = _wiki_paths(course)
    report_file = paths.wiki_dir / "lint-report.md"
    if not report_file.exists():
        return {"report": "", "exists": False}
    return {"report": report_file.read_text(encoding="utf-8"), "exists": True}


@router.get("/wiki/graph")
def get_graph(course: str = Query(default="kcsm")):
    """知识图谱统计（节点数、边数、成熟度判定）。"""
    paths = _wiki_paths(course)
    records = list_all_pages(paths.store)
    pages = [wiki_store.record_to_lex_page(rec) for rec in records]
    bodies = {rec.rel_path: rec.body for rec in records}
    g = wiki_graph.build_graph(pages, bodies=bodies)
    return {
        "nodes": len(g.nodes),
        "edges": g.edge_count(),
        "mature": wiki_graph.is_graph_mature(g),
        "degree": {path: g.degree(path) for path in g.nodes},
    }

"""
统一后台任务进度中心（Task Center）：
- 维护线程安全的内存任务表，供知识库清理/导入导出、全量备份/恢复/出厂初始化等异步后台任务上报进度。
- 实时聚合三类任务：
  1. 视频笔记生成任务（直接读取 note_results/*.status.json，绝不实例化 NoteGenerator）
  2. LLM Wiki 课件摄入任务（聚合 wiki_ext.list_all_ingest_jobs）
  3. 内存托管的 kb / backup / system 任务
"""
from __future__ import annotations

import os
import threading
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from app.services.storage_config_manager import StorageConfigManager
from app.utils.atomic_json import read_json_safe, write_json_atomic

_MAX_JOBS = 200
_DISMISS_CAP = 1000
_lock = threading.Lock()
_jobs: dict[str, dict[str, Any]] = {}
_dismissed_ids: set[str] = set()


def _dismissed_path() -> Path:
    cfg = StorageConfigManager().get_raw_config()
    note_dir = Path(os.getenv("NOTE_OUTPUT_DIR", cfg["note_output_dir"]))
    return note_dir / "_dismissed_ids.json"


def _load_dismissed_ids() -> set[str]:
    data = read_json_safe(str(_dismissed_path()))
    return {str(x) for x in data if x} if isinstance(data, list) else set()


def _persist_dismissed_ids() -> None:
    """调用方持有 _lock。dismiss 必须落盘：视频/Wiki 卡片来自磁盘记录，
    只记内存的话重启服务后被清理的失败卡片会全部复活。"""
    try:
        p = _dismissed_path()
        p.parent.mkdir(parents=True, exist_ok=True)
        write_json_atomic(str(p), sorted(_dismissed_ids)[-_DISMISS_CAP:])
    except Exception:  # noqa: BLE001 - 落盘失败不阻塞 dismiss 主流程
        pass


_dismissed_ids = _load_dismissed_ids()

_VIDEO_STAGE_PROGRESS: dict[str, tuple[str, int, str]] = {
    "PENDING": ("queued", 5, "排队中"),
    "PARSING": ("running", 15, "解析视频信息"),
    "DOWNLOADING": ("running", 30, "下载音视频"),
    "TRANSCRIBING": ("running", 55, "语音转写中"),
    "SUMMARIZING": ("running", 80, "AI 总结笔记中"),
    "FORMATTING": ("running", 90, "格式化排版中"),
    "SAVING": ("running", 95, "保存笔记中"),
    "PAUSED": ("paused", 50, "已暂停"),
    "SUCCESS": ("done", 100, "笔记生成完成"),
    "FAILED": ("failed", 100, "笔记生成失败"),
}


def _now_iso() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def create_job(
    kind: str,
    title: str,
    *,
    course: str = "",
    stage: str = "queued",
    status: str = "running",
    progress: int = 0,
    message: str = "",
    download_url: Optional[str] = None,
    extra: Optional[dict[str, Any]] = None,
    job_id: Optional[str] = None,
) -> str:
    jid = job_id or f"tc_{uuid.uuid4().hex[:12]}"
    now = _now_iso()
    record: dict[str, Any] = {
        "id": jid,
        "kind": kind,
        "title": title,
        "course": course,
        "stage": stage,
        "status": status,
        "progress": max(0, min(100, int(progress))),
        "message": message,
        "download_url": download_url,
        "created_at": now,
        "updated_at": now,
        "extra": dict(extra) if extra else {},
    }
    with _lock:
        _dismissed_ids.discard(jid)
        _jobs[jid] = record
        if len(_jobs) > _MAX_JOBS:
            # 优先淘汰最早的终态任务
            ordered = sorted(
                _jobs.values(),
                key=lambda x: (0 if x["status"] in ("done", "failed", "cancelled") else 1, x["updated_at"]),
            )
            for victim in ordered[: len(_jobs) - _MAX_JOBS]:
                _jobs.pop(victim["id"], None)
    return jid


def update_job(job_id: str, **kwargs: Any) -> Optional[dict[str, Any]]:
    with _lock:
        job = _jobs.get(job_id)
        if not job:
            return None
        if "progress" in kwargs and kwargs["progress"] is not None:
            kwargs["progress"] = max(0, min(100, int(kwargs["progress"])))
        if "extra" in kwargs and isinstance(kwargs["extra"], dict):
            merged_extra = dict(job.get("extra") or {})
            merged_extra.update(kwargs.pop("extra"))
            job["extra"] = merged_extra
        job.update(kwargs)
        job["updated_at"] = _now_iso()
        return dict(job)


def get_job(job_id: str) -> Optional[dict[str, Any]]:
    with _lock:
        job = _jobs.get(job_id)
        return dict(job) if job else None


def dismiss_job(job_id: str) -> bool:
    with _lock:
        _dismissed_ids.add(job_id)
        job = _jobs.get(job_id)
        if job and job.get("status") in ("done", "failed", "cancelled"):
            _jobs.pop(job_id, None)
        _persist_dismissed_ids()
    return True


def _resolve_video_title(note_dir: Path, task_id: str) -> str:
    audio_json = note_dir / f"{task_id}_audio.json"
    if audio_json.exists():
        data = read_json_safe(str(audio_json))
        if isinstance(data, dict) and data.get("title"):
            return str(data["title"])
    result_json = note_dir / f"{task_id}.json"
    if result_json.exists():
        data = read_json_safe(str(result_json))
        if isinstance(data, dict):
            meta = data.get("audio_meta")
            if isinstance(meta, dict) and meta.get("title"):
                return str(meta["title"])
    return f"视频笔记 {task_id[:8]}"


def _collect_video_tasks(dismissed: set[str]) -> list[dict[str, Any]]:
    cfg = StorageConfigManager().get_raw_config()
    note_dir = Path(os.getenv("NOTE_OUTPUT_DIR", cfg["note_output_dir"]))
    if not note_dir.exists() or not note_dir.is_dir():
        return []

    items: list[dict[str, Any]] = []
    try:
        status_files = sorted(
            note_dir.glob("*.status.json"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )[:40]
    except OSError:
        return []

    for sf in status_files:
        name = sf.name
        if not name.endswith(".status.json"):
            continue
        task_id = name[: -len(".status.json")]
        if task_id in dismissed:
            continue
        payload = read_json_safe(str(sf))
        if not isinstance(payload, dict):
            continue
        raw_status = str(payload.get("status") or "PENDING").upper()
        norm_status, progress, default_msg = _VIDEO_STAGE_PROGRESS.get(
            raw_status, ("running", 25, raw_status)
        )
        msg = str(payload.get("message") or default_msg)
        try:
            mtime = datetime.fromtimestamp(sf.stat().st_mtime).strftime("%Y-%m-%d %H:%M:%S")
        except OSError:
            mtime = _now_iso()
        items.append(
            {
                "id": task_id,
                "kind": "video",
                "title": _resolve_video_title(note_dir, task_id),
                "course": "",
                "stage": raw_status.lower(),
                "status": norm_status,
                "progress": progress,
                "message": msg,
                "download_url": None,
                "created_at": mtime,
                "updated_at": mtime,
                "extra": {"task_id": task_id},
            }
        )
    return items


def _collect_wiki_tasks(dismissed: set[str]) -> list[dict[str, Any]]:
    try:
        from app.routers.wiki_ext import list_all_ingest_jobs
        raw_jobs = list_all_ingest_jobs()
    except Exception:
        return []

    items: list[dict[str, Any]] = []
    for j in raw_jobs:
        jid = str(j.get("id") or "")
        if not jid or jid in dismissed:
            continue
        stage = str(j.get("stage") or "queued").lower()
        if stage == "done":
            status = "done"
        elif stage == "failed":
            status = "failed"
        elif stage == "cancelled":
            status = "cancelled"
        elif stage == "paused":
            status = "paused"
        elif stage == "queued":
            status = "queued"
        else:
            status = "running"

        items.append(
            {
                "id": jid,
                "kind": "wiki",
                "title": str(j.get("filename") or "课件摄入"),
                "course": str(j.get("course") or "kcsm"),
                "stage": stage,
                "status": status,
                "progress": int(j.get("progress") or 0),
                "message": str(j.get("message") or ""),
                "download_url": None,
                "created_at": str(j.get("created_at") or ""),
                "updated_at": str(j.get("updated_at") or ""),
                "extra": {
                    "touched_pages": j.get("touched_pages") or [],
                    "error": j.get("error") or "",
                    "skipped": bool((j.get("extra") or {}).get("skipped")),
                    "skip_reason": str((j.get("extra") or {}).get("skip_reason") or ""),
                    "source_page": str((j.get("extra") or {}).get("source_page") or ""),
                },
            }
        )
    return items


def list_jobs(include_dismissed: bool = False) -> dict[str, Any]:
    with _lock:
        dismissed = set() if include_dismissed else set(_dismissed_ids)
        managed = [
            dict(j)
            for jid, j in _jobs.items()
            if jid not in dismissed
        ]

    video_items = _collect_video_tasks(dismissed)
    wiki_items = _collect_wiki_tasks(dismissed)

    all_tasks = managed + wiki_items + video_items
    # 活跃任务（running -> paused -> queued）排在前面，同优先级组内按 updated_at 倒序
    _ACTIVE_PRIORITY = {"running": 0, "paused": 1, "queued": 2}
    active = [t for t in all_tasks if t.get("status") in _ACTIVE_PRIORITY]
    finished = [t for t in all_tasks if t.get("status") not in _ACTIVE_PRIORITY]
    active.sort(key=lambda t: str(t.get("updated_at") or ""), reverse=True)
    active.sort(key=lambda t: _ACTIVE_PRIORITY.get(str(t.get("status")), 9))
    finished.sort(key=lambda t: str(t.get("updated_at") or ""), reverse=True)
    ordered = active + finished

    return {
        "tasks": ordered,
        "active_count": len(active),
    }

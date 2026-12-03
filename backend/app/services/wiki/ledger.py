"""
逐源摄入台账聚合（`GET /api/ext/wiki/ingest-ledger` 的业务逻辑）。

把三类证据合并成「每份课件 / 视频笔记一行」的摄入状态视图：
- `raw/` 目录里的原始课件（无论是否摄入过都必须可见）；
- `wiki/sources/` 溯源页（摄入成功的最终证据，frontmatter `source_file` 回指课件）；
- 摄入队列 `_ingest_queue.json` 与内存任务快照（进行中 / 暂停 / 失败的实时状态）。

路由层只负责解析课程参数并提供队列 / 任务数据源，状态裁定一律在这里完成。
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from .slug import clamp_slug_bytes, compute_slug
from .store import WikiStorePaths, find_dedup_source_by_raw_name, list_all_pages, safe_slug

# 队列 / 任务中视为「仍在推进」的阶段（paused 单独展示但同样占位）
RUNNING_STAGES = {"queued", "parsing", "compiling", "analyzing", "organizing", "paused"}


def course_key(course: str) -> str:
    """课程归一化键：与 get_wiki_store 的目录裁定保持一致。

    默认课程（空 / default / kcsm，忽略大小写）复用根目录，键为空串；
    其余课程按 safe_slug 归一，避免同一课程因大小写差异被台账漏配。
    """
    norm = (course or "").strip()
    if not norm or norm.lower() in {"default", "kcsm"}:
        return ""
    return safe_slug(norm)


def _note_slug_matches(slug: str, filename: str) -> bool:
    """视频笔记溯源页 slug 与摄入文件名是否同源。

    摄入时来源页 slug 用 `compute_slug(Path(filename).stem)`（剥掉扩展名，
    「V0.13」的「.13」会被当扩展名去掉），同名冲突时 unique_slug 追加 -2/-3。
    视频笔记没有 raw 文件，溯源页 source_file 按设计为空，只能靠这条
    确定性规则把溯源页回配到摄入任务文件名（前端看板的 match_key）。
    """
    base = clamp_slug_bytes(compute_slug(Path(filename).stem or filename))
    if not base or base.startswith("untitled"):
        return False
    if slug == base:
        return True
    return re.fullmatch(rf"{re.escape(base)}-\d+", slug) is not None


def _queue_matches_courseware(entry: dict, name: str) -> bool:
    """队列记录是否指向某份课件。

    队列里的 raw_path 落盘时是绝对路径，不能与相对路径 `raw/{name}` 直接比较；
    统一退化为文件名匹配（filename 字段兜底同名异路径的历史记录）。
    """
    raw_path = entry.get("raw_path") or ""
    if raw_path and Path(raw_path).name == name:
        return True
    return entry.get("filename") == name


def build_ingest_ledger(
    paths: WikiStorePaths,
    course: str,
    queue: list[dict],
    jobs: list[dict],
) -> dict:
    """聚合当前课程的摄入台账，返回 {"course", "items"}。"""
    records = list_all_pages(paths.store)

    source_by_file: dict[str, Any] = {}
    note_sources: list[Any] = []
    for rec in records:
        if rec.folder != "sources":
            continue
        if rec.source_file:
            source_by_file[rec.source_file] = rec
        if "video-note" in rec.tags:
            note_sources.append(rec)

    key = course_key(course)
    course_queue = [q for q in queue if course_key(q.get("course", "")) == key]
    course_jobs = {j["id"]: j for j in jobs if course_key(j.get("course", "")) == key}

    # 视频笔记摄入任务（含重启后自历史台账恢复的终态记录）：队列在终态即移除，
    # 只看队列会让失败/取消的入库在台账里彻底消失，必须同时看任务快照。
    note_jobs = [
        j for j in course_jobs.values()
        if str(j.get("filename") or "").startswith("视频笔记-")
    ]
    # 同文件名取最新一条（历史重试不重复成行，与任务中心聚合同口径）
    latest_note_job: dict[str, dict] = {}
    for j in note_jobs:
        fn = str(j.get("filename") or "")
        prev = latest_note_job.get(fn)
        if prev is None or str(j.get("updated_at") or "") > str(prev.get("updated_at") or ""):
            latest_note_job[fn] = j

    items: list[dict] = []
    matched_queue: set[str] = set()

    # ── 课件：以 raw/ 目录为准，逐份裁定状态 ──
    raw_names = (
        sorted(p.name for p in paths.raw_dir.iterdir() if p.is_file())
        if paths.raw_dir.exists()
        else []
    )
    for name in raw_names:
        rec = source_by_file.get(f"raw/{name}")
        # 重复上传换名的课件没有自己的溯源页，靠重复摄入索引认定「已摄入（跳过）」
        dedup = None if rec else find_dedup_source_by_raw_name(paths.store, name)
        q = next((x for x in course_queue if _queue_matches_courseware(x, name)), None)
        job = course_jobs.get(q.get("id")) if q else None
        if q:
            matched_queue.add(q.get("id"))
        if rec:
            status = "done"
        elif dedup:
            status = "done"
        elif job and job.get("stage") == "failed":
            status = "failed"
        elif job and job.get("stage") in RUNNING_STAGES:
            status = job.get("stage")
        elif q and q.get("stage") == "failed":
            status = "failed"
        elif q:
            status = q.get("stage") or "queued"
        else:
            status = "not_ingested"
        items.append({
            "kind": "courseware",
            "name": name,
            "status": status,
            "source_page": rec.rel_path if rec else (dedup or {}).get("source_page", ""),
            "error": (job or {}).get("error", ""),
            "touched_pages": (job or {}).get("touched_pages", []),
            "updated": (job or {}).get("updated_at", "") or (rec.updated if rec else ""),
            "skipped": bool(dedup),
            "skip_reason": "该课件内容已摄入（内容哈希一致），重复上传已跳过" if dedup else "",
        })

    # ── 视频笔记：已摄入的溯源页 ──
    # match_key 用 source_file（摄入时即「视频笔记-{章节标题}」标签），
    # 供前端与本地章节任务精确对齐；name 仍是 LLM 拟定的展示标题。
    # 视频笔记无 raw 文件、source_file 按设计为空：按 slug 同源规则自摄入
    # 任务文件名回配，否则看板拿不到 match_key 会把已入库误报成「已生成未入库」。
    emitted_note_keys: set[str] = set()
    for rec in note_sources:
        match_key = rec.source_file or ""
        if match_key.startswith("raw/"):
            match_key = Path(match_key).name
        if not match_key:
            job = next(
                (j for j in note_jobs if _note_slug_matches(rec.slug, str(j.get("filename") or ""))),
                None,
            )
            if job:
                match_key = str(job.get("filename") or "")
        status = "done"
        error = ""
        touched: list = []
        updated = rec.updated
        job = latest_note_job.get(match_key) if match_key else None
        # 有任务记录时以最新任务状态为准：溯源页存在只证明「曾经成功」，
        # 其后的失败重试 / 重新入库不能被历史成功掩盖（与任务中心同口径）。
        if job and str(job.get("updated_at") or "") >= str(rec.updated or ""):
            stage = job.get("stage") or "done"
            if stage != "done":
                status = stage
                error = job.get("error", "")
                touched = job.get("touched_pages", [])
                updated = job.get("updated_at", "") or updated
        if match_key:
            emitted_note_keys.add(match_key)
        items.append({
            "kind": "video-note",
            "name": rec.title or rec.slug,
            "match_key": match_key,
            "status": status,
            "source_page": rec.rel_path,
            "error": error,
            "touched_pages": touched,
            "updated": updated,
            "skipped": False,
            "skip_reason": "",
        })

    # ── 视频笔记：仍在队列里（进行中 / 失败 / 暂停）且尚无溯源页的 ──
    for q in course_queue:
        qid = q.get("id")
        if qid in matched_queue or "video-note" not in (q.get("source_tags") or []):
            continue
        job = course_jobs.get(qid)
        stage = (job or {}).get("stage") or q.get("stage") or "queued"
        emitted_note_keys.add(q.get("filename", ""))
        items.append({
            "kind": "video-note",
            "name": q.get("filename", ""),
            "match_key": q.get("filename", ""),
            "status": stage,
            "source_page": "",
            "error": (job or {}).get("error", ""),
            "touched_pages": (job or {}).get("touched_pages", []),
            "updated": (job or {}).get("updated_at", ""),
            "skipped": bool(((job or {}).get("extra") or {}).get("skipped")),
            "skip_reason": str(((job or {}).get("extra") or {}).get("skip_reason") or ""),
        })

    # ── 视频笔记：不在队列里的摄入任务（终态失败/取消/完成的历史记录）──
    # 队列只保留非终态，失败入库若只查队列会在看板彻底消失（误报「已生成
    # 未入库」且无从重试）。这里按任务快照补齐，失败态带后端持久化真因。
    for fn, j in latest_note_job.items():
        if fn in emitted_note_keys:
            continue
        items.append({
            "kind": "video-note",
            "name": fn,
            "match_key": fn,
            "status": j.get("stage") or "queued",
            "source_page": "",
            "error": j.get("error", ""),
            "touched_pages": j.get("touched_pages", []),
            "updated": j.get("updated_at", ""),
            "skipped": bool((j.get("extra") or {}).get("skipped")),
            "skip_reason": str((j.get("extra") or {}).get("skip_reason") or ""),
        })

    return {"course": course, "items": items}
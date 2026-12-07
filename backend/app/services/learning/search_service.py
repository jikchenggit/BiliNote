"""跨模态全局搜索服务（Wiki 词条 / 章节笔记 / 视频逐字稿 / 记忆卡片，零 embedding）。"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from app.db.engine import get_db
from app.db.models.learning import Flashcard
from app.db.models.video_tasks import VideoTask
from app.services.wiki import store as wiki_store
from app.utils.logger import get_logger

logger = get_logger(__name__)


def _tokenize_query(query: str) -> list[str]:
    cleaned = (query or "").strip().lower()
    if not cleaned:
        return []
    tokens = [t for t in re.split(r"\s+", cleaned) if t]
    return tokens or [cleaned]


def _score_text(text: str, full_query: str, tokens: list[str], weight: float = 1.0) -> float:
    if not text:
        return 0.0
    low = text.lower()
    score = 0.0
    if full_query in low:
        score += 4.0 * weight
    matched = sum(1 for tok in tokens if tok in low)
    if matched == 0 and score == 0:
        return 0.0
    score += (matched / max(1, len(tokens))) * 2.5 * weight
    return score


def _extract_snippet(text: str, full_query: str, tokens: list[str], radius: int = 70) -> str:
    if not text:
        return ""
    flat = re.sub(r"\s+", " ", text).strip()
    low = flat.lower()
    pos = low.find(full_query)
    if pos < 0:
        for tok in tokens:
            pos = low.find(tok)
            if pos >= 0:
                break
    if pos < 0:
        return flat[: radius * 2]
    start = max(0, pos - radius)
    end = min(len(flat), pos + len(full_query) + radius)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(flat) else ""
    return f"{prefix}{flat[start:end]}{suffix}"


def _format_mm_ss(sec: float) -> str:
    total = max(0, int(sec))
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    if h > 0:
        return f"{h:02d}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def _note_output_dir() -> Path:
    from app.routers import note as note_router

    return Path(note_router._note_output_dir())


def _search_wiki_pages(course: str, full_q: str, tokens: list[str]) -> list[dict[str, Any]]:
    from app.routers import wiki_ext

    results: list[dict[str, Any]] = []
    try:
        paths = wiki_ext._wiki_paths(course)
        records = wiki_store.list_all_pages(paths.store)
    except Exception as exc:
        logger.warning(f"跨模态搜索读取 Wiki 失败: {exc}")
        return results

    for rec in records:
        title_score = _score_text(rec.title, full_q, tokens, weight=2.2)
        alias_text = " ".join(rec.aliases or [])
        alias_score = _score_text(alias_text, full_q, tokens, weight=1.6)
        tag_text = " ".join(rec.tags or [])
        tag_score = _score_text(tag_text, full_q, tokens, weight=1.2)
        body_score = _score_text(rec.body, full_q, tokens, weight=1.0)
        total = title_score + alias_score + tag_score + body_score
        if total <= 0:
            continue
        snippet = _extract_snippet(rec.body or rec.title, full_q, tokens)
        results.append(
            {
                "type": "wiki",
                "id": rec.rel_path,
                "title": rec.title or rec.slug,
                "subtitle": f"Wiki · {rec.folder}",
                "snippet": snippet,
                "score": round(total, 3),
                "meta": {
                    "path": rec.rel_path,
                    "slug": rec.slug,
                    "folder": rec.folder,
                    "course": course,
                },
            }
        )
    return results


def _search_notes_and_transcripts(full_q: str, tokens: list[str]) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    out_dir = _note_output_dir()
    if not out_dir.exists() or not out_dir.is_dir():
        return results

    # 批量读取 video_tasks 显示名
    display_map: dict[str, str] = {}
    db = next(get_db())
    try:
        for row in db.query(VideoTask.task_id, VideoTask.display_name).all():
            if row.task_id and row.display_name:
                display_map[str(row.task_id)] = str(row.display_name)
    except Exception:
        pass
    finally:
        db.close()

    for fp in sorted(out_dir.glob("*.json")):
        name = fp.name
        if name.endswith(".status.json") or name.endswith(".meta.json"):
            continue
        task_id = fp.stem
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(data, dict):
            continue

        audio_meta = data.get("audio_meta") if isinstance(data.get("audio_meta"), dict) else {}
        chapter_title = (
            display_map.get(task_id)
            or audio_meta.get("title")
            or f"章节 {task_id[:8]}"
        )
        markdown = data.get("markdown") or ""
        if isinstance(markdown, list) and markdown:
            last_ver = markdown[-1]
            markdown = last_ver.get("content", "") if isinstance(last_ver, dict) else ""

        if isinstance(markdown, str) and markdown.strip():
            title_score = _score_text(chapter_title, full_q, tokens, weight=2.0)
            body_score = _score_text(markdown, full_q, tokens, weight=1.0)
            total = title_score + body_score
            if total > 0:
                results.append(
                    {
                        "type": "note",
                        "id": f"note:{task_id}",
                        "title": chapter_title,
                        "subtitle": "章节笔记",
                        "snippet": _extract_snippet(markdown, full_q, tokens),
                        "score": round(total, 3),
                        "meta": {"task_id": task_id, "chapter_title": chapter_title},
                    }
                )

        # 逐字稿片段（每个视频最多取前 2 条最相关）
        transcript = data.get("transcript") if isinstance(data.get("transcript"), dict) else {}
        segments = transcript.get("segments") if isinstance(transcript.get("segments"), list) else []
        seg_hits: list[dict[str, Any]] = []
        for idx, seg in enumerate(segments):
            if not isinstance(seg, dict):
                continue
            seg_text = str(seg.get("text") or "").strip()
            if not seg_text:
                continue
            s_score = _score_text(seg_text, full_q, tokens, weight=1.3)
            if s_score <= 0:
                continue
            start_sec = float(seg.get("start") or 0.0)
            seg_hits.append(
                {
                    "type": "transcript",
                    "id": f"transcript:{task_id}:{idx}",
                    "title": chapter_title,
                    "subtitle": f"逐字稿 @ {_format_mm_ss(start_sec)}",
                    "snippet": _extract_snippet(seg_text, full_q, tokens),
                    "score": round(s_score, 3),
                    "meta": {
                        "task_id": task_id,
                        "chapter_title": chapter_title,
                        "timestamp_sec": start_sec,
                    },
                }
            )
        seg_hits.sort(key=lambda x: x["score"], reverse=True)
        results.extend(seg_hits[:2])

    return results


def _search_flashcards(user_id: int, full_q: str, tokens: list[str]) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    db = next(get_db())
    try:
        rows = db.query(Flashcard).filter(Flashcard.user_id == user_id).all()
        for row in rows:
            front_score = _score_text(row.front, full_q, tokens, weight=1.8)
            back_score = _score_text(row.back, full_q, tokens, weight=1.2)
            tags_score = _score_text(row.tags_json or "", full_q, tokens, weight=1.0)
            total = front_score + back_score + tags_score
            if total <= 0:
                continue
            results.append(
                {
                    "type": "flashcard",
                    "id": f"card:{row.id}",
                    "title": (row.front or "").strip()[:80],
                    "subtitle": f"记忆卡片 · {row.course or 'kcsm'}",
                    "snippet": _extract_snippet(row.back or row.front, full_q, tokens),
                    "score": round(total, 3),
                    "meta": {
                        "card_id": row.id,
                        "task_id": row.task_id,
                        "course": row.course,
                    },
                }
            )
    finally:
        db.close()
    return results


def cross_modal_search(
    *,
    user_id: int,
    query: str,
    course: str = "kcsm",
    limit: int = 20,
) -> dict[str, Any]:
    """跨模态全局搜索：聚合 Wiki、章节笔记、视频逐字稿与当前用户记忆卡片。"""
    full_q = (query or "").strip().lower()
    tokens = _tokenize_query(query)
    if not full_q or not tokens:
        return {"query": query or "", "total": 0, "items": []}

    safe_limit = max(1, min(50, int(limit)))
    all_items: list[dict[str, Any]] = []
    all_items.extend(_search_wiki_pages(course, full_q, tokens))
    all_items.extend(_search_notes_and_transcripts(full_q, tokens))
    all_items.extend(_search_flashcards(user_id, full_q, tokens))

    all_items.sort(key=lambda x: x.get("score", 0.0), reverse=True)
    trimmed = all_items[:safe_limit]
    return {"query": query.strip(), "total": len(all_items), "items": trimmed}

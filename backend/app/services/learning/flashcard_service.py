"""FSRS 记忆卡片管理与间隔重复复习服务（按 user_id 隔离）。"""
from __future__ import annotations

import json
from datetime import datetime
from typing import Any

from app.db.engine import get_db
from app.db.models.learning import Flashcard
from app.services.learning.fsrs import VALID_RATINGS, preview_intervals, schedule_card
from app.services.learning.quiz_service import _load_chapter_context
from app.services.wiki.llm_resolver import _gateway


def _serialize_card(row: Flashcard, now: datetime | None = None) -> dict[str, Any]:
    ref_now = now or datetime.utcnow()
    due_at = row.due_at or ref_now
    state_dict = {
        "state": row.state,
        "stability": row.stability,
        "difficulty": row.difficulty,
        "reps": row.reps,
        "lapses": row.lapses,
        "last_review_at": row.last_review_at,
    }
    return {
        "id": row.id,
        "task_id": row.task_id,
        "course": row.course,
        "source_type": row.source_type,
        "front": row.front,
        "back": row.back,
        "tags": json.loads(row.tags_json or "[]"),
        "state": int(row.state or 0),
        "stability": float(row.stability or 0.0),
        "difficulty": float(row.difficulty or 0.0),
        "reps": int(row.reps or 0),
        "lapses": int(row.lapses or 0),
        "is_due": due_at <= ref_now,
        "due_at": due_at.isoformat(),
        "last_review_at": row.last_review_at.isoformat() if row.last_review_at else None,
        "interval_preview": preview_intervals(state_dict, ref_now),
        "created_at": row.created_at.isoformat() if row.created_at else None,
    }


def list_flashcards(
    *,
    user_id: int,
    course: str | None = None,
    task_id: str | None = None,
    due_only: bool = False,
) -> dict[str, Any]:
    now = datetime.utcnow()
    db = next(get_db())
    try:
        q = db.query(Flashcard).filter(Flashcard.user_id == user_id)
        if course:
            q = q.filter(Flashcard.course == course)
        if task_id:
            q = q.filter(Flashcard.task_id == task_id)
        all_rows = q.order_by(Flashcard.due_at.asc(), Flashcard.id.desc()).all()
        due_count = sum(1 for r in all_rows if (r.due_at or now) <= now)
        filtered = [r for r in all_rows if not due_only or (r.due_at or now) <= now]
        return {
            "total_count": len(all_rows),
            "due_count": due_count,
            "items": [_serialize_card(r, now) for r in filtered],
        }
    finally:
        db.close()


def create_flashcard(
    *,
    user_id: int,
    front: str,
    back: str,
    course: str = "kcsm",
    task_id: str | None = None,
    tags: list[str] | None = None,
    source_type: str = "manual",
) -> dict[str, Any]:
    f_text = (front or "").strip()
    b_text = (back or "").strip()
    if not f_text or not b_text:
        raise ValueError("记忆卡片正反面内容均不能为空")

    now = datetime.utcnow()
    clean_tags = [str(t).strip() for t in (tags or []) if str(t).strip()]
    db = next(get_db())
    try:
        card = Flashcard(
            user_id=user_id,
            task_id=task_id,
            course=course or "kcsm",
            source_type=source_type,
            front=f_text,
            back=b_text,
            tags_json=json.dumps(clean_tags, ensure_ascii=False),
            due_at=now,
        )
        db.add(card)
        db.commit()
        db.refresh(card)
        return _serialize_card(card, now)
    finally:
        db.close()


def generate_flashcards(
    *,
    user_id: int,
    task_id: str | None = None,
    course: str = "kcsm",
    note_context: str = "",
    count: int = 8,
    provider_id: str | None = None,
    model_name: str | None = None,
) -> dict[str, Any]:
    safe_count = max(1, min(15, int(count)))
    context = _load_chapter_context(task_id, course, note_context)
    if not context:
        raise ValueError("当前章节暂无可用笔记或知识库内容，无法生成记忆卡片")

    system_msg = (
        "你是课程记忆卡片提炼专家。请从给定课程资料中提炼高价值的「主动回忆（Active Recall）」记忆卡片，"
        '输出合法 JSON 对象：{"cards": [{"front": "正面问题/概念", "back": "背面简明精准答案", "tags": ["标签"]}]}。'
        "每张卡片聚焦 1 个核心知识点，正面提问清晰，背面不超过 180 字。"
    )
    user_msg = (
        f"课程：{course}\n请提炼 {safe_count} 张高质量记忆卡片。\n\n参考资料：\n{context}"
    )

    gateway, used_model = _gateway(provider_id, model_name, role="chat")
    parsed = gateway.json(
        [
            {"role": "system", "content": system_msg},
            {"role": "user", "content": user_msg},
        ],
        temperature=0.25,
        max_tokens=4000,
    )
    raw_cards = parsed.get("cards") if isinstance(parsed, dict) else parsed
    if not isinstance(raw_cards, list):
        raise ValueError("模型未返回有效卡片列表")

    now = datetime.utcnow()
    created: list[dict[str, Any]] = []
    db = next(get_db())
    try:
        for item in raw_cards[:safe_count]:
            if not isinstance(item, dict):
                continue
            front = str(item.get("front") or "").strip()
            back = str(item.get("back") or "").strip()
            if not front or not back:
                continue
            raw_tags = item.get("tags")
            tags = [str(t).strip() for t in raw_tags] if isinstance(raw_tags, list) else []
            card = Flashcard(
                user_id=user_id,
                task_id=task_id,
                course=course or "kcsm",
                source_type="ai_note",
                front=front,
                back=back,
                tags_json=json.dumps(tags, ensure_ascii=False),
                due_at=now,
            )
            db.add(card)
            db.flush()
            created.append(_serialize_card(card, now))
        if not created:
            raise ValueError("模型未生成任何有效记忆卡片")
        db.commit()
        return {"model": used_model, "created_count": len(created), "items": created}
    finally:
        db.close()


def review_flashcard(*, user_id: int, card_id: int, rating: int) -> dict[str, Any]:
    if rating not in VALID_RATINGS:
        raise ValueError("评分必须为 1(重来)、2(困难)、3(良好) 或 4(简单)")

    now = datetime.utcnow()
    db = next(get_db())
    try:
        card = (
            db.query(Flashcard)
            .filter(Flashcard.id == card_id, Flashcard.user_id == user_id)
            .first()
        )
        if not card:
            raise LookupError("记忆卡片不存在")

        res = schedule_card(
            state=int(card.state or 0),
            stability=float(card.stability or 0.0),
            difficulty=float(card.difficulty or 0.0),
            reps=int(card.reps or 0),
            lapses=int(card.lapses or 0),
            last_review_at=card.last_review_at,
            now=now,
            rating=rating,
        )
        card.state = res.state
        card.stability = res.stability
        card.difficulty = res.difficulty
        card.elapsed_days = res.elapsed_days
        card.scheduled_days = res.scheduled_days
        card.reps = res.reps
        card.lapses = res.lapses
        card.due_at = res.due_at
        card.last_review_at = res.last_review_at
        db.commit()
        db.refresh(card)

        serialized = _serialize_card(card, now)
        serialized["next_interval"] = serialized["interval_preview"].get(rating, "")
        return serialized
    finally:
        db.close()


def delete_flashcard(*, user_id: int, card_id: int) -> None:
    db = next(get_db())
    try:
        card = (
            db.query(Flashcard)
            .filter(Flashcard.id == card_id, Flashcard.user_id == user_id)
            .first()
        )
        if not card:
            raise LookupError("记忆卡片不存在")
        db.delete(card)
        db.commit()
    finally:
        db.close()

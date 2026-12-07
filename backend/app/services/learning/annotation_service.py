"""视频时间轴书签与笔记/Wiki 划词批注服务（按 user_id 隔离）。"""
from __future__ import annotations

import json
from datetime import datetime
from typing import Any

from app.db.engine import get_db
from app.db.models.learning import Flashcard, StudyAnnotation


def _serialize_annotation(row: StudyAnnotation) -> dict[str, Any]:
    return {
        "id": row.id,
        "task_id": row.task_id,
        "course": row.course,
        "kind": row.kind,
        "target_type": row.target_type,
        "target_ref": row.target_ref,
        "timestamp_sec": row.timestamp_sec,
        "quote": row.quote,
        "note": row.note,
        "color": row.color,
        "created_at": row.created_at.isoformat() if row.created_at else None,
    }


def list_annotations(
    *,
    user_id: int,
    task_id: str | None = None,
    course: str | None = None,
    kind: str | None = None,
) -> list[dict[str, Any]]:
    db = next(get_db())
    try:
        q = db.query(StudyAnnotation).filter(StudyAnnotation.user_id == user_id)
        if task_id:
            q = q.filter(StudyAnnotation.task_id == task_id)
        if course:
            q = q.filter(StudyAnnotation.course == course)
        if kind in ("bookmark", "highlight"):
            q = q.filter(StudyAnnotation.kind == kind)
        rows = q.order_by(StudyAnnotation.created_at.desc(), StudyAnnotation.id.desc()).all()
        return [_serialize_annotation(r) for r in rows]
    finally:
        db.close()


def create_annotation(
    *,
    user_id: int,
    kind: str = "bookmark",
    target_type: str = "video",
    target_ref: str = "",
    task_id: str | None = None,
    course: str = "kcsm",
    timestamp_sec: float | None = None,
    quote: str = "",
    note: str = "",
    color: str = "amber",
) -> dict[str, Any]:
    safe_kind = kind if kind in ("bookmark", "highlight") else "bookmark"
    safe_target = target_type if target_type in ("video", "note", "wiki") else "video"
    q_text = (quote or "").strip()
    n_text = (note or "").strip()
    if not q_text and not n_text and timestamp_sec is None:
        raise ValueError("书签或批注内容不能为空")

    db = next(get_db())
    try:
        row = StudyAnnotation(
            user_id=user_id,
            task_id=task_id,
            course=course or "kcsm",
            kind=safe_kind,
            target_type=safe_target,
            target_ref=(target_ref or "")[:256],
            timestamp_sec=timestamp_sec,
            quote=q_text,
            note=n_text,
            color=(color or "amber")[:16],
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return _serialize_annotation(row)
    finally:
        db.close()


def delete_annotation(*, user_id: int, annotation_id: int) -> None:
    db = next(get_db())
    try:
        row = (
            db.query(StudyAnnotation)
            .filter(StudyAnnotation.id == annotation_id, StudyAnnotation.user_id == user_id)
            .first()
        )
        if not row:
            raise LookupError("书签或批注不存在")
        db.delete(row)
        db.commit()
    finally:
        db.close()


def annotation_to_flashcard(*, user_id: int, annotation_id: int) -> dict[str, Any]:
    db = next(get_db())
    try:
        row = (
            db.query(StudyAnnotation)
            .filter(StudyAnnotation.id == annotation_id, StudyAnnotation.user_id == user_id)
            .first()
        )
        if not row:
            raise LookupError("书签或批注不存在")

        front = (row.note or "").strip() or (row.quote or "").strip() or "重点回顾"
        back = (row.quote or "").strip() or (row.note or "").strip()
        if row.quote and row.note and row.quote.strip() != row.note.strip():
            front = row.quote.strip()[:240]
            back = row.note.strip()

        tags = [t for t in [row.course, row.kind] if t]
        card = Flashcard(
            user_id=user_id,
            task_id=row.task_id,
            course=row.course or "kcsm",
            source_type="annotation",
            front=front,
            back=back,
            tags_json=json.dumps(tags, ensure_ascii=False),
            due_at=datetime.utcnow(),
        )
        db.add(card)
        db.commit()
        db.refresh(card)
        return {"id": card.id, "front": card.front, "back": card.back}
    finally:
        db.close()

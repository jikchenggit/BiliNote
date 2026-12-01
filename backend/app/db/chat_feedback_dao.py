"""AI 对话反馈（点赞/点踩）的数据访问层。"""
from __future__ import annotations

from typing import Optional

from app.db.engine import get_db
from app.db.models.chat_feedback import ChatFeedback
from app.utils.logger import get_logger

logger = get_logger(__name__)

_MAX_ANSWER_CHARS = 2000
_VALID_RATINGS = {"up", "down"}


def _to_dict(row: ChatFeedback) -> dict:
    return {
        "message_id": row.message_id,
        "session_id": row.session_id,
        "task_id": row.task_id,
        "course": row.course,
        "rating": row.rating,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def upsert_feedback(
    *,
    user_id: int,
    message_id: str,
    rating: str,
    session_id: Optional[str] = None,
    task_id: Optional[str] = None,
    course: Optional[str] = None,
    question: Optional[str] = None,
    answer: Optional[str] = None,
) -> dict:
    """写入或更新一条反馈（同一用户 + 同一消息只保留一条）。"""
    if rating not in _VALID_RATINGS:
        raise ValueError("rating 只能是 up 或 down")
    if not message_id:
        raise ValueError("message_id 不能为空")

    db = next(get_db())
    try:
        row = (
            db.query(ChatFeedback)
            .filter(
                ChatFeedback.user_id == user_id,
                ChatFeedback.message_id == message_id,
            )
            .first()
        )
        if row is None:
            row = ChatFeedback(user_id=user_id, message_id=message_id)
            db.add(row)

        row.rating = rating
        row.session_id = session_id
        row.task_id = task_id
        row.course = course
        row.question = (question or "")[:2000] or None
        row.answer = (answer or "")[:_MAX_ANSWER_CHARS] or None
        db.commit()
        db.refresh(row)
        return _to_dict(row)
    finally:
        db.close()


def delete_feedback(*, user_id: int, message_id: str) -> bool:
    """取消反馈；返回是否真的删掉了一条。"""
    db = next(get_db())
    try:
        row = (
            db.query(ChatFeedback)
            .filter(
                ChatFeedback.user_id == user_id,
                ChatFeedback.message_id == message_id,
            )
            .first()
        )
        if row is None:
            return False
        db.delete(row)
        db.commit()
        return True
    finally:
        db.close()


def list_feedback(*, user_id: int, session_id: str) -> list[dict]:
    """回读某个会话下该用户的全部反馈（用于换设备/清缓存后恢复）。"""
    db = next(get_db())
    try:
        rows = (
            db.query(ChatFeedback)
            .filter(
                ChatFeedback.user_id == user_id,
                ChatFeedback.session_id == session_id,
            )
            .all()
        )
        return [_to_dict(r) for r in rows]
    finally:
        db.close()

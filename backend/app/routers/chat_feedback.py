"""
AI 对话反馈接口：点赞 / 点踩落库。

- 写入：同一条消息重复提交会 upsert（先点赞再点踩只保留最后状态）
- 删除：`DELETE` 取消反馈
- 回读：按会话拉取，用于换设备 / 清缓存后恢复按钮状态

只要求登录，不要求管理员（学员也能反馈）。
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field

from app.db import chat_feedback_dao
from app.utils.response import ResponseWrapper as R

router = APIRouter(prefix="/api/ext", tags=["Chat-Feedback"])


def current_user_dep(authorization: Optional[str] = Header(default=None)) -> dict:
    """登录校验（延迟导入 auth_comments，避免与 wiki_ext 形成循环依赖）。"""
    from app.routers.auth_comments import get_current_user

    return get_current_user(authorization)


class ChatFeedbackReq(BaseModel):
    message_id: str = Field(..., min_length=1)
    rating: str = Field(..., pattern="^(up|down)$")
    session_id: Optional[str] = None
    task_id: Optional[str] = None
    course: str = "kcsm"
    question: str = ""
    answer: str = ""


@router.post("/chat/feedback")
def submit_chat_feedback(req: ChatFeedbackReq, user: dict = Depends(current_user_dep)):
    """记录一条点赞/点踩。"""
    try:
        data = chat_feedback_dao.upsert_feedback(
            user_id=int(user["id"]),
            message_id=req.message_id,
            rating=req.rating,
            session_id=req.session_id,
            task_id=req.task_id,
            course=req.course,
            question=req.question,
            answer=req.answer,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return R.success(data=data, msg="反馈已记录")


@router.delete("/chat/feedback/{message_id}")
def delete_chat_feedback(message_id: str, user: dict = Depends(current_user_dep)):
    """取消某条消息的反馈。"""
    deleted = chat_feedback_dao.delete_feedback(
        user_id=int(user["id"]), message_id=message_id
    )
    return R.success(data={"deleted": deleted}, msg="已取消反馈")


@router.get("/chat/feedback")
def list_chat_feedback(
    session_id: str = Query(..., min_length=1),
    user: dict = Depends(current_user_dep),
):
    """回读某个会话下当前用户的全部反馈。"""
    return R.success(
        data=chat_feedback_dao.list_feedback(
            user_id=int(user["id"]), session_id=session_id
        )
    )

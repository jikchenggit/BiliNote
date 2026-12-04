"""
客户端课程状态云同步接口（登录即可，不分管理员/学员）。

- GET  /api/client-state：回读当前用户的课程域 + 章节元数据快照
- PUT  /api/client-state：防抖推送本地快照；base_updated_at 乐观校验，
  冲突回 409 + 服务器当前态供前端合并重试；超 2MB 回 400

业务逻辑下沉 services/client_state.py，路由只做参数解析与鉴权。
"""
from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel

from app.services import client_state as client_state_service
from app.utils.response import ResponseWrapper as R

router = APIRouter(prefix="/api/client-state", tags=["Client-State"])


def current_user_dep(authorization: Optional[str] = Header(default=None)) -> dict:
    """登录校验（延迟导入 auth_comments，避免与 wiki_ext 形成循环依赖）。"""
    from app.routers.auth_comments import get_current_user

    return get_current_user(authorization)


class ClientStatePutReq(BaseModel):
    state: dict[str, Any]
    base_updated_at: Optional[str] = None


@router.get("")
def get_client_state(user: dict = Depends(current_user_dep)):
    state, updated_at = client_state_service.get_state(int(user["id"]))
    return R.success(data={"state": state, "updated_at": updated_at})


@router.put("")
def put_client_state(req: ClientStatePutReq, user: dict = Depends(current_user_dep)):
    try:
        updated_at, conflict = client_state_service.put_state(
            int(user["id"]), req.state, req.base_updated_at
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if conflict is not None:
        # 乐观冲突：回传服务器当前态，前端合并后重试一次
        raise HTTPException(
            status_code=409, detail={"state": conflict, "updated_at": updated_at}
        )
    return R.success(data={"updated_at": updated_at})
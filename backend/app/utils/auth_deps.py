"""共享鉴权依赖：供各管理路由复用，避免逐个路由重复写懒加载包装。

对 `auth_comments` 做延迟导入（与 wiki_ext.require_admin_dep 同一模式）：
auth_comments 在模块级 import wiki_ext.resolve_llm，顶层互相 import 会成环；
延迟导入也让测试可以用 sys.modules 桩替换鉴权实现。
"""
from typing import Optional

from fastapi import Header


def require_admin_dep(authorization: Optional[str] = Header(default=None)) -> dict:
    from app.routers.auth_comments import get_current_user, require_admin

    return require_admin(get_current_user(authorization))


def require_login_dep(authorization: Optional[str] = Header(default=None)) -> dict:
    from app.routers.auth_comments import get_current_user

    return get_current_user(authorization)

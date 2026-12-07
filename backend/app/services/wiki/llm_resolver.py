"""统一大模型角色解析与 LlmGateway 构造：供 Wiki 与评论 AI 诊断复用。"""
from __future__ import annotations

from typing import Any, Optional

from fastapi import HTTPException
from openai import OpenAI

from app.db.model_dao import get_all_models
from app.db.provider_dao import get_enabled_providers, get_provider_by_id
from app.services.ai_roles_manager import AIRolesConfigManager
from app.services.wiki.llm import LlmGateway
from app.utils.logger import get_logger

logger = get_logger(__name__)
_roles_mgr = AIRolesConfigManager()


def _field(obj: Any, name: str, default: Any = None) -> Any:
    """同时兼容 ORM 对象与 dict 的字段读取。"""
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def resolve_llm(
    provider_id: Optional[str] = None,
    model_name: Optional[str] = None,
    role: str = "chat",
    model_override: bool = False,
    *,
    roles_mgr: Any = None,
    get_provider_by_id_fn: Any = None,
    get_enabled_providers_fn: Any = None,
    get_all_models_fn: Any = None,
) -> tuple[OpenAI, str]:
    """按「多模型角色分工 → 请求指定模型 → 数据库默认启用供应商」优先级解析 LLM。"""
    mgr = roles_mgr or _roles_mgr
    by_id = get_provider_by_id_fn or get_provider_by_id
    enabled_fn = get_enabled_providers_fn or get_enabled_providers
    all_models_fn = get_all_models_fn or get_all_models

    roles = mgr.get_roles()
    role_cfg = roles.get(role) or {}
    if model_override:
        eff_provider_id = provider_id or role_cfg.get("provider_id")
        eff_model_name = model_name or role_cfg.get("model_name")
    else:
        eff_provider_id = role_cfg.get("provider_id") or provider_id
        eff_model_name = role_cfg.get("model_name") or model_name

    provider = None
    if eff_provider_id:
        p = by_id(eff_provider_id)
        if p and str(_field(p, "api_key") or "").strip():
            provider = p

    if provider is None:
        for p in enabled_fn():
            if str(_field(p, "api_key") or "").strip():
                provider = p
                break

    if provider is None:
        raise HTTPException(
            status_code=400,
            detail="尚未配置可用的模型供应商，请先在前端「设置 → 模型供应商」中添加并启用供应商及 API Key",
        )

    provider_id_value = _field(provider, "id")
    all_models = all_models_fn()
    provider_models = [
        str(_field(m, "model_name") or "").strip()
        for m in all_models
        if _field(m, "provider_id") == provider_id_value
    ]
    provider_models = [m for m in provider_models if m]
    resolved_model = (eff_model_name or "").strip()
    if resolved_model and provider_models and resolved_model not in provider_models:
        logger.warning(
            "模型「%s」已不在供应商「%s」启用列表，回退到「%s」",
            resolved_model,
            provider_id_value,
            provider_models[0],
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

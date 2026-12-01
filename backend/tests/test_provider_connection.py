"""
模型供应商连通性测试的回归测试。

背景：MiniMax 供应商填错 API 地址时，`/connect_test` 只返回
「API / API 地址不正确」，用户无法区分是 Key 错了、模型名错了还是地址错了。
现在 `probe_connection` 会把真实原因（401 / 404 / 超时 / 连接失败）带回来。
"""
from __future__ import annotations

import pytest

from app.exceptions.provider import ProviderError
from app.gpt.provider import OpenAI_compatible_provider as provider_mod
from app.gpt.provider.OpenAI_compatible_provider import (
    OpenAICompatibleProvider,
    _humanize_error,
)
from app.services import model as model_mod
from app.services.model import ModelService


# ── 错误翻译 ────────────────────────────────────────────────────────────────

def _err(name: str, status: int | None = None, msg: str = "boom"):
    attrs = {}
    if status is not None:
        attrs["status_code"] = status
    cls = type(name, (Exception,), attrs)
    return cls(msg)


def test_humanize_maps_auth_error():
    reason = _humanize_error(_err("AuthenticationError", 401, "Incorrect API key provided"))
    assert "401" in reason
    assert "API Key" in reason
    assert "Incorrect API key" in reason


def test_humanize_maps_not_found_to_url_or_model_hint():
    reason = _humanize_error(_err("NotFoundError", 404, "model not found"))
    assert "404" in reason
    assert "/v1" in reason


def test_humanize_maps_timeout_and_connection():
    assert "超时" in _humanize_error(_err("APITimeoutError", None, "timed out"))
    assert "无法连接" in _humanize_error(
        _err("APIConnectionError", None, "getaddrinfo failed")
    )


def test_humanize_falls_back_to_status_and_message():
    reason = _humanize_error(_err("WeirdError", 418, "short and stout"))
    assert "HTTP 418" in reason
    assert "short and stout" in reason


# ── probe_connection ────────────────────────────────────────────────────────

def test_probe_connection_success(monkeypatch):
    class _Completions:
        def create(self, **_kwargs):
            return object()

    class _Client:
        chat = type("Chat", (), {"completions": _Completions()})()

    monkeypatch.setattr(provider_mod, "build_openai_client", lambda *a, **k: _Client())
    ok, reason = OpenAICompatibleProvider.probe_connection("sk-x", "https://api.example.com/v1", "m")
    assert ok is True
    assert reason == ""


def test_probe_connection_returns_real_reason(monkeypatch):
    def _boom(*_a, **_k):
        raise _err("AuthenticationError", 401, "invalid api key")

    monkeypatch.setattr(provider_mod, "build_openai_client", _boom)
    ok, reason = OpenAICompatibleProvider.probe_connection("sk-x", "https://api.example.com/v1", "m")
    assert ok is False
    assert "401" in reason


def test_test_connection_stays_boolean(monkeypatch):
    monkeypatch.setattr(
        OpenAICompatibleProvider,
        "probe_connection",
        staticmethod(lambda *_a, **_k: (False, "401")),
    )
    assert OpenAICompatibleProvider.test_connection("sk", "https://x/v1", "m") is False


# ── connect_test 的错误消息 ────────────────────────────────────────────────

def test_connect_test_error_includes_url_model_and_reason(monkeypatch):
    monkeypatch.setattr(
        model_mod.ProviderService,
        "get_provider_by_id",
        staticmethod(lambda _id: {
            "id": "minimax",
            "name": "MiniMax Token Plan",
            "api_key": "sk-x",
            "base_url": "https://api.minimax.cn/v1",
            "enabled": 1,
        }),
    )
    monkeypatch.setattr(
        OpenAICompatibleProvider,
        "probe_connection",
        staticmethod(lambda **_k: (False, "无法连接到该地址｜getaddrinfo failed")),
    )

    with pytest.raises(ProviderError) as exc_info:
        ModelService.connect_test("minimax", model="MiniMax-M3.1-Flash")

    message = str(exc_info.value.message)
    assert "https://api.minimax.cn/v1" in message
    assert "MiniMax-M3.1-Flash" in message
    assert "无法连接到该地址" in message


def test_connect_test_returns_true_on_success(monkeypatch):
    monkeypatch.setattr(
        model_mod.ProviderService,
        "get_provider_by_id",
        staticmethod(lambda _id: {
            "id": "minimax",
            "name": "MiniMax",
            "api_key": "sk-x",
            "base_url": "https://api.minimaxi.com/v1",
            "enabled": 1,
        }),
    )
    monkeypatch.setattr(
        OpenAICompatibleProvider,
        "probe_connection",
        staticmethod(lambda **_k: (True, "")),
    )
    assert ModelService.connect_test("minimax", model="MiniMax-M2.5") is True


# ── base_url 校验 ───────────────────────────────────────────────────────────

def test_build_client_rejects_base_url_without_scheme():
    from app.utils.openai_client import build_openai_client

    with pytest.raises(ValueError) as exc_info:
        build_openai_client("sk-x", "api.minimax.cn/v1")
    assert "http://" in str(exc_info.value)


def test_build_client_trims_base_url():
    from app.utils.openai_client import build_openai_client

    client = build_openai_client("sk-x", "  https://api.example.com/v1  ")
    # OpenAI SDK 会把 base_url 规范化成带结尾斜杠的形式
    assert str(client.base_url).startswith("https://api.example.com/v1")

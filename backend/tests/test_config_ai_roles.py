"""
多模型角色分工保存接口的回归测试。

背景：`POST /api/ai_roles` 曾报
    'dict' object has no attribute 'model_dump'
原因是 `req.model_dump()` 返回的已经是嵌套 dict，代码又对每个值调用了一次
`model_dump()`。该异常会让「存储与模型分工」页面同时弹出两条错误提示
（角色分工失败 + 误导性的「保存失败，请检查目录权限」）。
"""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routers import config as config_router
from app.services.ai_roles_manager import AIRolesConfigManager


@pytest.fixture()
def client(tmp_path: Path, monkeypatch) -> TestClient:
    # 隔离配置文件，避免写入仓库里的 config/ai_roles.json
    manager = AIRolesConfigManager(config_file=tmp_path / "config" / "ai_roles.json")
    monkeypatch.setattr(config_router, "ai_roles_manager", manager)
    app = FastAPI()
    app.include_router(config_router.router, prefix="/api")
    from app.utils import auth_deps

    app.dependency_overrides[auth_deps.require_admin_dep] = lambda: {"id": 1, "role": "admin"}
    return TestClient(app)


def test_save_ai_roles_succeeds_and_persists(client: TestClient):
    res = client.post(
        "/api/ai_roles",
        json={
            "vlm": {"provider_id": "p1", "model_name": "qwen-vl-max"},
            "compile": {"provider_id": "p1", "model_name": "deepseek-flash"},
            "chat": {"provider_id": "p2", "model_name": "deepseek-chat"},
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["code"] == 0, body
    assert body["data"]["vlm"]["model_name"] == "qwen-vl-max"
    assert body["data"]["compile"]["provider_id"] == "p1"

    # 读回确认落盘
    res2 = client.get("/api/ai_roles")
    assert res2.json()["code"] == 0
    assert res2.json()["data"]["chat"]["model_name"] == "deepseek-chat"


def test_save_ai_roles_accepts_partial_payload(client: TestClient):
    """只传一个角色时，其余角色保持默认，不应报错。"""
    res = client.post("/api/ai_roles", json={"vlm": {"provider_id": "p1", "model_name": "m"}})
    assert res.status_code == 200
    body = res.json()
    assert body["code"] == 0, body
    assert body["data"]["vlm"]["model_name"] == "m"
    assert body["data"]["compile"]["model_name"] == ""


def test_save_ai_roles_accepts_empty_payload(client: TestClient):
    res = client.post("/api/ai_roles", json={})
    assert res.status_code == 200
    assert res.json()["code"] == 0


def test_saved_roles_are_read_back_by_a_new_manager(tmp_path: Path, monkeypatch):
    """确保写盘格式能被 `AIRolesConfigManager` 重新读出来。"""
    manager = AIRolesConfigManager(config_file=tmp_path / "config" / "ai_roles.json")
    monkeypatch.setattr(config_router, "ai_roles_manager", manager)
    app = FastAPI()
    app.include_router(config_router.router, prefix="/api")
    from app.utils import auth_deps

    app.dependency_overrides[auth_deps.require_admin_dep] = lambda: {"id": 1, "role": "admin"}
    client = TestClient(app)

    client.post(
        "/api/ai_roles",
        json={"compile": {"provider_id": "prov", "model_name": "model-x"}},
    )

    fresh = AIRolesConfigManager(config_file=manager.config_file)
    roles = fresh.get_roles()
    assert roles["compile"] == {"provider_id": "prov", "model_name": "model-x"}

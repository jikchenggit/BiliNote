"""
客户端课程状态云同步（/api/client-state）测试。

覆盖：
- 登录校验（GET/PUT 未登录 401）
- upsert 往返（PUT → GET 回读一致）
- 乐观冲突（stale base_updated_at → 409 + 服务器当前态）
- 2MB 上限（超限 400）
- 用户间隔离
"""
from __future__ import annotations

import sqlite3
import sys
import types

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient


@pytest.fixture()
def temp_db(tmp_path, monkeypatch):
    """stub auth_comments：get_current_user 按 token 区分用户，_conn 指向一次性 sqlite。"""
    db_path = tmp_path / "client_state.db"

    module = types.ModuleType("app.routers.auth_comments")

    def _conn():
        conn = sqlite3.connect(str(db_path))
        conn.row_factory = sqlite3.Row
        return conn

    def get_current_user(authorization):
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(status_code=401, detail="请先登录账号")
        uid = 8 if authorization.strip().endswith("u8") else 7
        return {"id": uid, "email": f"u{uid}@test.dev", "name": "u", "role": "student", "enabled": 1}

    module._conn = _conn
    module.get_current_user = get_current_user
    monkeypatch.setitem(sys.modules, "app.routers.auth_comments", module)
    yield


@pytest.fixture()
def client(temp_db):
    from app.routers import client_state as router_mod

    app = FastAPI()
    app.include_router(router_mod.router)
    return TestClient(app)


AUTH7 = {"Authorization": "Bearer u7"}
AUTH8 = {"Authorization": "Bearer u8"}

STATE_A = {
    "course": {"courses": [{"id": "kcsm", "name": "KCSM"}], "taskCourseMap": {"t1": "kcsm"}},
    "tasks": [{"id": "t1", "status": "SUCCESS"}],
    "currentTaskId": "t1",
}


def test_requires_login(client):
    assert client.get("/api/client-state").status_code == 401
    assert client.put("/api/client-state", json={"state": STATE_A}).status_code == 401


def test_put_get_round_trip(client):
    res = client.put("/api/client-state", json={"state": STATE_A}, headers=AUTH7)
    assert res.status_code == 200
    updated = res.json()["data"]["updated_at"]
    assert updated

    res = client.get("/api/client-state", headers=AUTH7)
    assert res.status_code == 200
    data = res.json()["data"]
    assert data["state"] == STATE_A
    assert data["updated_at"] == updated


def test_upsert_with_matching_base(client):
    first = client.put("/api/client-state", json={"state": STATE_A}, headers=AUTH7).json()["data"]["updated_at"]
    state_b = {**STATE_A, "currentTaskId": "t2"}
    res = client.put(
        "/api/client-state", json={"state": state_b, "base_updated_at": first}, headers=AUTH7
    )
    assert res.status_code == 200
    second = res.json()["data"]["updated_at"]
    assert client.get("/api/client-state", headers=AUTH7).json()["data"]["state"] == state_b
    assert second >= first


def test_stale_base_returns_409_with_server_state(client):
    first = client.put("/api/client-state", json={"state": STATE_A}, headers=AUTH7).json()["data"]["updated_at"]
    # 另一设备已推进服务器态
    state_b = {**STATE_A, "currentTaskId": "t2"}
    client.put("/api/client-state", json={"state": state_b, "base_updated_at": first}, headers=AUTH7)
    # 本设备仍拿旧 base 推送 → 409 + 服务器当前态
    res = client.put(
        "/api/client-state", json={"state": STATE_A, "base_updated_at": first}, headers=AUTH7
    )
    assert res.status_code == 409
    detail = res.json()["detail"]
    assert detail["state"] == state_b
    assert detail["updated_at"]


def test_oversize_state_rejected(client):
    big = {"blob": "x" * (2 * 1024 * 1024 + 16)}
    res = client.put("/api/client-state", json={"state": big}, headers=AUTH7)
    assert res.status_code == 400


def test_state_is_scoped_per_user(client):
    client.put("/api/client-state", json={"state": STATE_A}, headers=AUTH7)
    res = client.get("/api/client-state", headers=AUTH8)
    assert res.status_code == 200
    assert res.json()["data"]["state"] is None
    assert res.json()["data"]["updated_at"] is None
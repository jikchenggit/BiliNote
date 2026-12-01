"""
AI 对话反馈（点赞/点踩）落库测试。

覆盖：
- 新增 / 更新（同一用户 + 同一消息只保留一条）
- 删除
- 非法 rating 拒绝
- 接口层：登录校验、upsert、删除、按会话回读
"""
from __future__ import annotations

import sys
import types

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.db import chat_feedback_dao
from app.db import engine as engine_mod
from app.db.engine import Base


@pytest.fixture()
def temp_db(tmp_path, monkeypatch):
    """把 get_db() 指向一次性 SQLite，避免污染真实库。"""
    import app.db.models.chat_feedback  # noqa: F401 - 注册表

    test_engine = create_engine(
        f"sqlite:///{tmp_path / 'feedback.db'}",
        connect_args={"check_same_thread": False},
    )
    Session = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)
    Base.metadata.create_all(bind=test_engine)
    monkeypatch.setattr(engine_mod, "SessionLocal", Session)
    yield


def _stub_auth(role: str = "student"):
    module = types.ModuleType("app.routers.auth_comments")

    def get_current_user(authorization):
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(status_code=401, detail="请先登录账号")
        return {"id": 7, "email": "u@test.dev", "name": "u", "role": role, "enabled": 1}

    module.get_current_user = get_current_user
    return module


@pytest.fixture()
def client(temp_db, monkeypatch):
    monkeypatch.setitem(sys.modules, "app.routers.auth_comments", _stub_auth())
    from app.routers import chat_feedback as router_mod

    app = FastAPI()
    app.include_router(router_mod.router)
    return TestClient(app)


# ── DAO ────────────────────────────────────────────────────────────────────

def test_upsert_inserts_then_updates_in_place(temp_db):
    first = chat_feedback_dao.upsert_feedback(
        user_id=7,
        message_id="m-1",
        rating="up",
        session_id="s-1",
        task_id="t-1",
        course="KCSM",
        question="WAL 是什么",
        answer="写前日志",
    )
    assert first["rating"] == "up"

    second = chat_feedback_dao.upsert_feedback(
        user_id=7,
        message_id="m-1",
        rating="down",
        session_id="s-1",
    )
    assert second["rating"] == "down"

    rows = chat_feedback_dao.list_feedback(user_id=7, session_id="s-1")
    assert len(rows) == 1
    assert rows[0]["message_id"] == "m-1"
    assert rows[0]["rating"] == "down"


def test_feedback_is_scoped_per_user(temp_db):
    chat_feedback_dao.upsert_feedback(user_id=7, message_id="m-1", rating="up", session_id="s-1")
    chat_feedback_dao.upsert_feedback(user_id=8, message_id="m-1", rating="down", session_id="s-1")

    assert len(chat_feedback_dao.list_feedback(user_id=7, session_id="s-1")) == 1
    assert chat_feedback_dao.list_feedback(user_id=8, session_id="s-1")[0]["rating"] == "down"


def test_delete_feedback(temp_db):
    chat_feedback_dao.upsert_feedback(user_id=7, message_id="m-1", rating="up", session_id="s-1")
    assert chat_feedback_dao.delete_feedback(user_id=7, message_id="m-1") is True
    assert chat_feedback_dao.delete_feedback(user_id=7, message_id="m-1") is False
    assert chat_feedback_dao.list_feedback(user_id=7, session_id="s-1") == []


def test_invalid_rating_rejected(temp_db):
    with pytest.raises(ValueError):
        chat_feedback_dao.upsert_feedback(user_id=7, message_id="m-1", rating="meh")


# ── 接口 ───────────────────────────────────────────────────────────────────

def test_feedback_endpoint_requires_login(client):
    res = client.post("/api/ext/chat/feedback", json={"message_id": "m-1", "rating": "up"})
    assert res.status_code == 401


def test_feedback_endpoint_round_trip(client):
    auth = {"Authorization": "Bearer tok"}
    res = client.post(
        "/api/ext/chat/feedback",
        json={
            "message_id": "m-1",
            "rating": "up",
            "session_id": "s-1",
            "task_id": "t-1",
            "course": "KCSM",
            "question": "WAL 是什么",
            "answer": "写前日志",
        },
        headers=auth,
    )
    assert res.status_code == 200
    assert res.json()["code"] == 0

    res = client.get("/api/ext/chat/feedback", params={"session_id": "s-1"}, headers=auth)
    assert res.status_code == 200
    rows = res.json()["data"]
    assert len(rows) == 1
    assert rows[0]["rating"] == "up"

    res = client.delete("/api/ext/chat/feedback/m-1", headers=auth)
    assert res.status_code == 200
    assert res.json()["data"]["deleted"] is True

    res = client.get("/api/ext/chat/feedback", params={"session_id": "s-1"}, headers=auth)
    assert res.json()["data"] == []


def test_feedback_endpoint_rejects_bad_rating(client):
    res = client.post(
        "/api/ext/chat/feedback",
        json={"message_id": "m-1", "rating": "meh"},
        headers={"Authorization": "Bearer tok"},
    )
    assert res.status_code == 422

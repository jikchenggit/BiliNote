"""自助个人资料与头像端点测试：profile 更新 / 上传校验 / ALTER 幂等 / 旧库兼容。"""
import importlib
import sqlite3

import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def auth_mod(tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'knote.db'}")
    from app.routers import auth_comments as mod
    importlib.reload(mod)
    mod.init_auth_and_comments_db()
    return mod


@pytest.fixture()
def client(auth_mod):
    from fastapi import FastAPI
    app = FastAPI()
    app.include_router(auth_mod.router)
    return TestClient(app)


def _register(client, email="stu@knote.local"):
    r = client.post("/api/auth/register", json={"email": email, "password": "pass1234", "name": "学员"})
    assert r.status_code == 200, r.text
    return r.json()["token"]


def test_profile_patch_and_get(client, auth_mod):
    token = _register(client)
    h = {"Authorization": f"Bearer {token}"}
    r = client.patch("/api/auth/profile", json={"name": "新名字", "avatar": "preset:p03"}, headers=h)
    assert r.status_code == 200, r.text
    assert r.json()["data"]["name"] == "新名字"
    assert r.json()["data"]["avatar"] == "preset:p03"
    r = client.get("/api/auth/profile", headers=h)
    assert r.json()["data"]["avatar"] == "preset:p03"


def test_profile_avatar_whitelist(client, auth_mod):
    token = _register(client)
    h = {"Authorization": f"Bearer {token}"}
    r = client.patch("/api/auth/profile", json={"avatar": "/etc/passwd"}, headers=h)
    assert r.status_code == 422
    r = client.patch("/api/auth/profile", json={"name": ""}, headers=h)
    assert r.status_code == 422


def test_avatar_upload_validation(client, auth_mod):
    token = _register(client)
    h = {"Authorization": f"Bearer {token}"}
    r = client.post("/api/auth/avatar", files={"file": ("a.txt", b"hello", "text/plain")}, headers=h)
    assert r.status_code == 422
    r = client.post("/api/auth/avatar", files={"file": ("a.png", b"\x89PNG\r\n\x1a\n" + b"0" * 64, "image/png")}, headers=h)
    assert r.status_code == 200, r.text
    url = r.json()["data"]["avatar"]
    assert url.startswith("/uploads/avatars/")
    # 内容哈希幂等：同内容再传同名
    r2 = client.post("/api/auth/avatar", files={"file": ("a.png", b"\x89PNG\r\n\x1a\n" + b"0" * 64, "image/png")}, headers=h)
    assert r2.json()["data"]["avatar"] == url


def test_avatar_column_idempotent_and_legacy_db(tmp_path, monkeypatch):
    db = tmp_path / "knote.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{db}")
    from app.routers import auth_comments as mod
    importlib.reload(mod)
    mod.init_auth_and_comments_db()
    # 模拟旧库：删掉 avatar 列
    conn = sqlite3.connect(str(db))
    conn.execute("ALTER TABLE auth_users DROP COLUMN avatar")
    conn.commit()
    conn.close()
    mod.ensure_avatar_column()
    mod.ensure_avatar_column()  # 幂等
    conn = sqlite3.connect(str(db))
    cols = [r[1] for r in conn.execute("PRAGMA table_info(auth_users)")]
    conn.close()
    assert "avatar" in cols
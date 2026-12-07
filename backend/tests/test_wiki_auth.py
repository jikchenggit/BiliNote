"""
Wiki 路由层的鉴权边界测试。

AGENTS.md 约定：
「管理者与学员分离鉴权；新建/上传/删除课程、**Wiki 写入/暂停/取消**、
后台设置、评论 AI 诊断等能力仅限 `role === 'admin'`。」

本测试用**路由依赖内省**验证每个接口的归属，
不触碰真实数据库。
"""
from __future__ import annotations

import sys
import types

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.routers import wiki_ext


def _dependency_calls(router) -> dict[tuple[str, str], list]:
    """收集每个 (路径, 方法) 上挂载的依赖函数（含子依赖）。"""
    result: dict[tuple[str, str], list] = {}
    for route in router.routes:
        dependant = getattr(route, "dependant", None)
        if dependant is None:
            continue
        calls: list = []

        def collect(dep):
            calls.append(dep.call)
            for sub in dep.dependencies:
                collect(sub)

        collect(dependant)
        for method in sorted(getattr(route, "methods", []) or []):
            result[(route.path, method)] = calls
    return result


@pytest.fixture(scope="module")
def calls() -> dict[tuple[str, str], list]:
    return _dependency_calls(wiki_ext.router)


ADMIN_WRITE_PATHS = [
    ("/api/ext/wiki/ingest", "POST"),
    ("/api/ext/wiki/ingest-note", "POST"),
    ("/api/ext/wiki/jobs/{job_id}/pause", "POST"),
    ("/api/ext/wiki/jobs/{job_id}/resume", "POST"),
    ("/api/ext/wiki/jobs/{job_id}/cancel", "POST"),
    ("/api/ext/wiki/jobs/{job_id}/retry", "POST"),
    ("/api/ext/wiki/regenerate-index", "POST"),
    ("/api/ext/wiki/lint", "POST"),
    ("/api/ext/wiki/contradiction/resolve", "POST"),
    ("/api/ext/wiki/raw/{filename}", "DELETE"),
    ("/api/ext/wiki/migrate-pages", "POST"),
    ("/api/ext/wiki/ingest-answer", "POST"),
    ("/api/ext/wiki/schema", "PUT"),
    ("/api/ext/wiki/schema/reset", "POST"),
    ("/api/ext/wiki/export-zip", "GET"),
]

READ_PATHS = [
    ("/api/ext/wiki/overview", "GET"),
    ("/api/ext/wiki/jobs", "GET"),
    ("/api/ext/wiki/page", "GET"),
    ("/api/ext/wiki/page/{slug:path}", "GET"),
    ("/api/ext/wiki/raw/{filename}", "GET"),
    ("/api/ext/wiki/raw-text/{filename}", "GET"),
    ("/api/ext/wiki/query", "POST"),
    ("/api/ext/wiki/query-stream", "POST"),
    ("/api/ext/wiki/lint/report", "GET"),
    ("/api/ext/wiki/graph", "GET"),
    ("/api/ext/wiki/schema", "GET"),
    ("/api/ext/wiki/ingest-ledger", "GET"),
]


@pytest.mark.parametrize("path,method", ADMIN_WRITE_PATHS)
def test_write_endpoints_require_admin(calls, path, method):
    assert wiki_ext.require_admin_dep in calls[(path, method)], f"{method} {path} 缺少管理员校验"


@pytest.mark.parametrize("path,method", READ_PATHS)
def test_read_endpoints_stay_open(calls, path, method):
    """读接口与提问保持对学员开放（否则学员无法学习）。"""
    assert wiki_ext.require_admin_dep not in calls[(path, method)], f"{method} {path} 不应对读接口强制管理员"


def _make_stub_auth(role: str | None):
    """构造一个假的 auth_comments 模块，覆盖延迟导入。"""
    module = types.ModuleType("app.routers.auth_comments")

    def get_current_user(authorization):
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(status_code=401, detail="请先登录账号")
        if role is None:
            raise HTTPException(status_code=401, detail="登录已过期或无效，请重新登录")
        return {"id": 1, "email": "u@test.dev", "name": "u", "role": role, "enabled": 1}

    def require_admin(user):
        if user.get("role") != "admin":
            raise HTTPException(status_code=403, detail="仅管理员可执行此操作")
        return user

    module.get_current_user = get_current_user
    module.require_admin = require_admin
    return module


def _client_with_stub(monkeypatch, role: str | None) -> TestClient:
    monkeypatch.setitem(sys.modules, "app.routers.auth_comments", _make_stub_auth(role))
    app = FastAPI()

    @app.get("/probe")
    def probe(_admin: dict = __import__("fastapi").Depends(wiki_ext.require_admin_dep)):
        return {"ok": True}

    return TestClient(app)


def test_admin_guard_rejects_missing_token(monkeypatch):
    client = _client_with_stub(monkeypatch, "admin")
    assert client.get("/probe").status_code == 401


def test_admin_guard_rejects_student(monkeypatch):
    client = _client_with_stub(monkeypatch, "student")
    assert client.get("/probe", headers={"Authorization": "Bearer tok"}).status_code == 403


def test_admin_guard_allows_admin(monkeypatch):
    client = _client_with_stub(monkeypatch, "admin")
    res = client.get("/probe", headers={"Authorization": "Bearer tok"})
    assert res.status_code == 200
    assert res.json() == {"ok": True}


# ── 编排规范 schema 接口（端到端）──────────────────────────────────────────

def _app_client(tmp_path, monkeypatch, role: str = "admin") -> TestClient:
    from app.routers import wiki_ext

    monkeypatch.setattr(
        wiki_ext._storage_mgr,
        "get_raw_config",
        lambda: {"wiki_store_dir": str(tmp_path / "wiki_store")},
    )
    monkeypatch.setitem(sys.modules, "app.routers.auth_comments", _make_stub_auth(role))
    app = FastAPI()
    app.include_router(wiki_ext.router)
    return TestClient(app)


def test_schema_endpoint_read_write_reset(tmp_path, monkeypatch):
    client = _app_client(tmp_path, monkeypatch, role="admin")
    auth = {"Authorization": "Bearer tok"}

    # 默认模板可读
    res = client.get("/api/ext/wiki/schema", params={"course": "kcsm"})
    assert res.status_code == 200
    assert "编排规范" in res.json()["content"]

    # 管理员保存
    res = client.put(
        "/api/ext/wiki/schema",
        json={"content": "# 自定义规范\n\n- 只提取命令\n", "course": "kcsm"},
        headers=auth,
    )
    assert res.status_code == 200
    assert res.json()["saved"] is True
    assert "只提取命令" in res.json()["content"]

    # 读回就是刚写的
    res = client.get("/api/ext/wiki/schema", params={"course": "kcsm"})
    assert "只提取命令" in res.json()["content"]

    # 恢复默认
    res = client.post("/api/ext/wiki/schema/reset", params={"course": "kcsm"}, headers=auth)
    assert res.status_code == 200
    assert res.json()["reset"] is True
    assert "编排规范" in res.json()["content"]
    assert "只提取命令" not in res.json()["content"]


def test_schema_write_rejects_student(tmp_path, monkeypatch):
    client = _app_client(tmp_path, monkeypatch, role="student")
    res = client.put(
        "/api/ext/wiki/schema",
        json={"content": "# x", "course": "kcsm"},
        headers={"Authorization": "Bearer tok"},
    )
    assert res.status_code == 403


def test_schema_read_allowed_for_student(tmp_path, monkeypatch):
    client = _app_client(tmp_path, monkeypatch, role="student")
    res = client.get("/api/ext/wiki/schema", params={"course": "kcsm"})
    assert res.status_code == 200
    assert "编排规范" in res.json()["content"]


# ── 摄入台账 ingest-ledger（端到端）──────────────────────────────────────────

def test_ingest_ledger_statuses(tmp_path, monkeypatch):
    """台账聚合 raw/ 课件 + sources/ 溯源页 + 失败队列，逐源给出状态；学员可读。"""
    import json

    base = tmp_path / "wiki_store"
    raw_dir = base / "raw"
    sources_dir = base / "wiki" / "sources"
    raw_dir.mkdir(parents=True, exist_ok=True)
    sources_dir.mkdir(parents=True, exist_ok=True)

    # 三份课件：已成功（有 sources 页）/ 失败（队列 stage=failed）/ 未摄入
    (raw_dir / "lecture.pdf").write_bytes(b"%PDF-1.4 done")
    (raw_dir / "orphan.pdf").write_bytes(b"%PDF-1.4 failed")
    (raw_dir / "pending.pdf").write_bytes(b"%PDF-1.4 new")

    (sources_dir / "lecture.md").write_text(
        "---\ntype: source\ntags:\n  - courseware\nsource_file: raw/lecture.pdf\n"
        'content_hash: h1\nupdated: "2026-12-02"\n---\n\n# 第一讲课件\n\n正文。\n',
        encoding="utf-8",
    )
    (sources_dir / "note-ch1.md").write_text(
        "---\ntype: source\ntags:\n  - video-note\n"
        'updated: "2026-12-02"\n---\n\n# 视频笔记-第一章\n\n笔记正文。\n',
        encoding="utf-8",
    )

    (base / "_ingest_queue.json").write_text(
        json.dumps([{
            "id": "jobfail01",
            "course": "kcsm",
            "filename": "orphan.pdf",
            "raw_path": "raw/orphan.pdf",
            "stage": "failed",
            "source_tags": ["courseware"],
        }]),
        encoding="utf-8",
    )

    client = _app_client(tmp_path, monkeypatch, role="student")
    res = client.get("/api/ext/wiki/ingest-ledger", params={"course": "kcsm"})
    assert res.status_code == 200
    items = {it["name"]: it for it in res.json()["items"]}
    assert items["lecture.pdf"]["status"] == "done"
    assert items["lecture.pdf"]["kind"] == "courseware"
    assert items["orphan.pdf"]["status"] == "failed"
    assert items["pending.pdf"]["status"] == "not_ingested"
    assert items["视频笔记-第一章"]["status"] == "done"
    assert items["视频笔记-第一章"]["kind"] == "video-note"

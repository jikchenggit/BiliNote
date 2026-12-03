"""
矛盾人工裁定（wiki/contradiction.py + POST /wiki/contradiction/resolve）
与一致性巡检后台 job 化（POST /wiki/lint 阶段进度）的测试。

约定对齐 AGENTS.md：
- 裁定 record 留档 / resolve 删页清引用；人工裁定一律标 reviewed: true；
- frontmatter 键序 / 双链引号由代码裁定；收尾重建 index + 写审计账本；
- Lint 因果序六阶段进度上报任务中心，同一时刻只允许一个巡检 job。
"""
from __future__ import annotations

import sys
import types

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.routers import wiki_ext
from app.services import task_center
from app.services.wiki import contradiction as wiki_contradiction
from app.services.wiki import lint as wiki_lint
from app.services.wiki import store as wiki_store
from app.services.wiki.frontmatter import parse_frontmatter


# ── 基建 ─────────────────────────────────────────────────────────────────────

@pytest.fixture()
def store(tmp_path):
    return wiki_store.get_wiki_store(tmp_path / "wiki_store", "kcsm").store


def _make_contradiction(store, slug="claim-x-2026-12-01", claim="A 将 X 定义为 1"):
    body = wiki_store.build_contradiction_content(
        claim=claim,
        existing_view="X 是 2",
        resolution="",
        page_rel_path="entities/x",
        source_path="sources/lec",
        date="2026-12-01",
    )
    meta = {
        "type": "contradiction",
        "created": "2026-12-01",
        "updated": "2026-12-01",
        "tags": ["other"],
        "aliases": [claim[:40]],
        "reviewed": False,
        "sources": ["[[sources/lec]]"],
    }
    path = store / "wiki" / "contradictions" / f"{slug}.md"
    wiki_store.write_page_file(path, meta, body)
    return f"contradictions/{slug}", path


def _make_entity(store, slug="x", contradiction_refs=None, body=None):
    meta = {
        "type": "entity",
        "created": "2026-12-01",
        "updated": "2026-12-01",
        "tags": ["product"],
        "aliases": ["X"],
        "reviewed": False,
    }
    if contradiction_refs:
        meta["contradictions"] = list(contradiction_refs)
    path = store / "wiki" / "entities" / f"{slug}.md"
    wiki_store.write_page_file(path, meta, body or "# X\n\n旧正文：X 是 2。")
    return path


def _make_stub_auth(role):
    module = types.ModuleType("app.routers.auth_comments")

    def get_current_user(authorization):
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(status_code=401, detail="请先登录账号")
        return {"id": 1, "email": "u@test.dev", "name": "u", "role": role, "enabled": 1}

    def require_admin(user):
        if user.get("role") != "admin":
            raise HTTPException(status_code=403, detail="仅管理员可执行此操作")
        return user

    module.get_current_user = get_current_user
    module.require_admin = require_admin
    return module


def _app_client(tmp_path, monkeypatch, role="admin"):
    monkeypatch.setattr(
        wiki_ext._storage_mgr,
        "get_raw_config",
        lambda: {"wiki_store_dir": str(tmp_path / "wiki_store")},
    )
    monkeypatch.setitem(sys.modules, "app.routers.auth_comments", _make_stub_auth(role))
    app = FastAPI()
    app.include_router(wiki_ext.router)
    return TestClient(app)


AUTH = {"Authorization": "Bearer tok"}


# ── service：record 留档 ─────────────────────────────────────────────────────

def test_record_writes_resolution_and_reviewed(store):
    rel, path = _make_contradiction(store)
    result = wiki_contradiction.resolve_contradiction(
        store, rel, "以课件第 3 页为准：X 是 2。", action="record"
    )
    assert result["action"] == "record"
    assert result["removed"] is False
    assert path.exists()
    meta, body = parse_frontmatter(path.read_text(encoding="utf-8"))
    assert meta["reviewed"] is True
    assert "以课件第 3 页为准" in body
    assert "（待人工判定）" not in body
    # 其余小节保留
    assert "## 新主张" in body and "## 已有知识" in body and "## 记录时间" in body


def test_record_keeps_page_and_refs(store):
    rel, _ = _make_contradiction(store)
    entity = _make_entity(store, contradiction_refs=[f"[[{rel}]]"])
    wiki_contradiction.resolve_contradiction(store, rel, "留档结论", action="record")
    meta, _ = parse_frontmatter(entity.read_text(encoding="utf-8"))
    assert meta.get("contradictions") == [f"[[{rel}]]"]


def test_record_replaces_previous_resolution(store):
    rel, path = _make_contradiction(store)
    wiki_contradiction.resolve_contradiction(store, rel, "第一次结论", action="record")
    wiki_contradiction.resolve_contradiction(store, rel, "第二次结论", action="record")
    body = path.read_text(encoding="utf-8")
    assert "第二次结论" in body
    assert "第一次结论" not in body
    assert body.count("## 解决建议") == 1


def test_page_edits_update_body_and_reviewed(store):
    rel, _ = _make_contradiction(store)
    entity = _make_entity(store)
    result = wiki_contradiction.resolve_contradiction(
        store,
        rel,
        "X 应为 2",
        action="record",
        page_edits=[{"path": "entities/x", "body": "# X\n\n修正后：X 是 2。"}],
    )
    assert result["edited"] == ["entities/x"]
    meta, body = parse_frontmatter(entity.read_text(encoding="utf-8"))
    assert meta["reviewed"] is True
    assert "修正后：X 是 2。" in body


# ── service：resolve 删页清引用 ──────────────────────────────────────────────

def test_resolve_deletes_page_and_cleans_refs(store):
    rel, path = _make_contradiction(store)
    other_rel, _ = _make_contradiction(store, slug="claim-y-2026-12-01", claim="另一条矛盾")
    entity = _make_entity(
        store,
        contradiction_refs=[f"[[{rel}]]", f"[[{other_rel}]]"],
        body=f"# X\n\n旧正文，参见 [[{rel}]] 与 [[{other_rel}|另一条]]。",
    )
    result = wiki_contradiction.resolve_contradiction(store, rel, "消解结论", action="resolve")
    assert result["removed"] is True
    assert not path.exists()
    assert result["cleaned"] == ["entities/x"]
    meta, body = parse_frontmatter(entity.read_text(encoding="utf-8"))
    # 只移除被消解页的引用，另一条保留
    assert meta.get("contradictions") == [f"[[{other_rel}]]"]
    # 正文双链降级为纯文本，不留死链
    assert f"[[{rel}]]" not in body
    assert "claim-x-2026-12-01" in body
    assert f"[[{other_rel}|另一条]]" in body


def test_resolve_removes_empty_contradictions_key(store):
    rel, _ = _make_contradiction(store)
    entity = _make_entity(store, contradiction_refs=[f"[[{rel}]]"])
    wiki_contradiction.resolve_contradiction(store, rel, "消解", action="resolve")
    text = entity.read_text(encoding="utf-8")
    meta, _ = parse_frontmatter(text)
    assert "contradictions" not in meta
    assert "contradictions:" not in text


def test_resolve_alias_ref_removed(store):
    rel, _ = _make_contradiction(store)
    entity = _make_entity(store, contradiction_refs=[f"[[{rel}|显示名]]"])
    wiki_contradiction.resolve_contradiction(store, rel, "消解", action="resolve")
    meta, _ = parse_frontmatter(entity.read_text(encoding="utf-8"))
    assert "contradictions" not in meta


def test_resolve_rebuilds_index_and_writes_log(store):
    rel, _ = _make_contradiction(store)
    _make_entity(store, contradiction_refs=[f"[[{rel}]]"])
    wiki_contradiction.resolve_contradiction(store, rel, "消解", action="resolve")
    index = (store / "wiki" / "index.md").read_text(encoding="utf-8")
    assert rel not in index
    log = (store / "wiki" / "log.md").read_text(encoding="utf-8")
    assert "CONTRADICTION-RESOLVE" in log


# ── service：参数与路径防线 ──────────────────────────────────────────────────

def test_invalid_page_path_rejected(store):
    _make_entity(store)
    with pytest.raises(ValueError):
        wiki_contradiction.resolve_contradiction(store, "entities/x", "结论")
    with pytest.raises(ValueError):
        wiki_contradiction.resolve_contradiction(store, "contradictions/../entities/x", "结论")


def test_missing_page_raises_404_source(store):
    with pytest.raises(FileNotFoundError):
        wiki_contradiction.resolve_contradiction(store, "contradictions/nope", "结论")


def test_empty_resolution_and_bad_action_rejected(store):
    rel, _ = _make_contradiction(store)
    with pytest.raises(ValueError):
        wiki_contradiction.resolve_contradiction(store, rel, "  ", action="record")
    with pytest.raises(ValueError):
        wiki_contradiction.resolve_contradiction(store, rel, "结论", action="delete")


def test_page_edits_guardrails(store):
    rel, _ = _make_contradiction(store)
    _make_entity(store)
    with pytest.raises(ValueError):
        wiki_contradiction.resolve_contradiction(
            store, rel, "结论", page_edits=[{"path": rel, "body": "# x"}]
        )
    with pytest.raises(ValueError):
        wiki_contradiction.resolve_contradiction(
            store, rel, "结论", page_edits=[{"path": "entities/x", "body": "  "}]
        )
    with pytest.raises(FileNotFoundError):
        wiki_contradiction.resolve_contradiction(
            store, rel, "结论", page_edits=[{"path": "entities/ghost", "body": "# x"}]
        )


def test_path_normalization_accepts_prefix_and_suffix(store):
    rel, path = _make_contradiction(store)
    result = wiki_contradiction.resolve_contradiction(
        store, f"wiki/{rel}.md", "结论", action="record"
    )
    assert result["page"] == rel
    assert path.exists()


# ── 路由：鉴权与端到端 ───────────────────────────────────────────────────────

def test_resolve_endpoint_requires_admin(tmp_path, monkeypatch):
    client = _app_client(tmp_path, monkeypatch, role="student")
    res = client.post(
        "/api/ext/wiki/contradiction/resolve",
        json={"page": "contradictions/x", "resolution": "结论", "course": "kcsm"},
        headers=AUTH,
    )
    assert res.status_code == 403


def test_resolve_endpoint_record_and_resolve(tmp_path, monkeypatch):
    base = tmp_path / "wiki_store"
    paths = wiki_store.get_wiki_store(base, "kcsm")
    rel, path = _make_contradiction(paths.store)
    _make_entity(paths.store, contradiction_refs=[f"[[{rel}]]"])

    client = _app_client(tmp_path, monkeypatch, role="admin")
    res = client.post(
        "/api/ext/wiki/contradiction/resolve",
        json={"page": rel, "resolution": "以课件为准", "action": "record", "course": "kcsm"},
        headers=AUTH,
    )
    assert res.status_code == 200
    assert res.json()["removed"] is False
    assert path.exists()

    res = client.post(
        "/api/ext/wiki/contradiction/resolve",
        json={
            "page": rel,
            "resolution": "消解",
            "action": "resolve",
            "course": "kcsm",
            "page_edits": [{"path": "entities/x", "body": "# X\n\n修正正文。"}],
        },
        headers=AUTH,
    )
    assert res.status_code == 200
    data = res.json()
    assert data["removed"] is True
    assert data["edited"] == ["entities/x"]
    assert data["cleaned"] == ["entities/x"]
    assert not path.exists()


def test_resolve_endpoint_error_mapping(tmp_path, monkeypatch):
    client = _app_client(tmp_path, monkeypatch, role="admin")
    res = client.post(
        "/api/ext/wiki/contradiction/resolve",
        json={"page": "contradictions/ghost", "resolution": "结论", "course": "kcsm"},
        headers=AUTH,
    )
    assert res.status_code == 404
    res = client.post(
        "/api/ext/wiki/contradiction/resolve",
        json={"page": "entities/x", "resolution": "结论", "course": "kcsm"},
        headers=AUTH,
    )
    assert res.status_code == 400


def test_resolve_endpoint_in_admin_guard_list():
    """路由依赖内省：裁定接口必须挂管理员校验（与 test_wiki_auth 同口径）。"""
    for route in wiki_ext.router.routes:
        if getattr(route, "path", "") == "/api/ext/wiki/contradiction/resolve":
            calls = []

            def collect(dep):
                calls.append(dep.call)
                for sub in dep.dependencies:
                    collect(sub)

            collect(route.dependant)
            assert wiki_ext.require_admin_dep in calls
            return
    pytest.fail("未找到 /api/ext/wiki/contradiction/resolve 路由")


# ── 巡检后台 job：阶段进度 / 防重入 / 失败收敛 ───────────────────────────────

def _stub_lint(monkeypatch, tmp_path, fail=False):
    """替身 gateway 与 lint 算子，记录 task_center 阶段序列。"""
    monkeypatch.setattr(wiki_ext, "_gateway", lambda *a, **k: (object(), "stub-model"))
    records: list[tuple[str, int]] = []
    orig_update = task_center.update_job

    def spy(job_id, **kwargs):
        if "stage" in kwargs:
            records.append((kwargs["stage"], kwargs.get("progress")))
        return orig_update(job_id, **kwargs)

    monkeypatch.setattr(task_center, "update_job", spy)

    def fake_run_lint(store, gateway, *, schema_text="", detect_duplicates_enabled=True, progress=None):
        if fail:
            raise RuntimeError("模型调用失败")
        if progress:
            progress("程序化扫描（2 篇词条）：死链 / 孤儿…")
            progress("LLM 重复词条判定（耗时步骤，需逐组调用大模型）…")
        return wiki_lint.LintReport(total_pages=2, report_text="# lint report")

    def fake_fix(store, report, gateway, *, schema_text="", progress=None):
        for i in range(6):
            if progress:
                progress(f"Phase {i}：阶段{i}…")
        return ["entities/x"]

    monkeypatch.setattr(wiki_lint, "run_lint", fake_run_lint)
    monkeypatch.setattr(wiki_lint, "run_smart_fix_all", fake_fix)
    return records


def test_lint_job_stage_sequence_and_done(tmp_path, monkeypatch):
    records = _stub_lint(monkeypatch, tmp_path)
    client = _app_client(tmp_path, monkeypatch, role="admin")
    res = client.post("/api/ext/wiki/lint", json={"course": "kcsm"}, headers=AUTH)
    assert res.status_code == 200
    job_id = res.json()["job_id"]
    # TestClient 同步执行 BackgroundTasks，响应返回时 job 已终态
    job = task_center.get_job(job_id)
    assert job["status"] == "done"
    assert job["progress"] == 100
    assert job["extra"]["updated"] == ["entities/x"]
    assert job["extra"]["counts"]["total_pages"] == 2
    stages = [s for s, _ in records]
    assert stages == [
        "scan", "scan", "dedup", "dedup",
        "phase0", "phase1", "phase2", "phase3", "phase4", "phase5",
        "finalize", "done",
    ]
    # 进度单调不减
    pcts = [p for _, p in records if p is not None]
    assert pcts == sorted(pcts)
    assert wiki_ext._lint_running is False


def test_lint_job_reentry_rejected(tmp_path, monkeypatch):
    _stub_lint(monkeypatch, tmp_path)
    client = _app_client(tmp_path, monkeypatch, role="admin")
    monkeypatch.setattr(wiki_ext, "_lint_running", True)
    res = client.post("/api/ext/wiki/lint", json={"course": "kcsm"}, headers=AUTH)
    assert res.status_code == 400
    assert "正在进行" in res.json()["detail"]


def test_lint_job_failure_converges(tmp_path, monkeypatch):
    _stub_lint(monkeypatch, tmp_path, fail=True)
    client = _app_client(tmp_path, monkeypatch, role="admin")
    res = client.post("/api/ext/wiki/lint", json={"course": "kcsm"}, headers=AUTH)
    assert res.status_code == 200
    job = task_center.get_job(res.json()["job_id"])
    assert job["status"] == "failed"
    assert "模型调用失败" in job["message"]
    # 失败后必须释放防重入标志，允许用户重新发起
    assert wiki_ext._lint_running is False


def test_lint_requires_admin(tmp_path, monkeypatch):
    _stub_lint(monkeypatch, tmp_path)
    client = _app_client(tmp_path, monkeypatch, role="student")
    res = client.post("/api/ext/wiki/lint", json={"course": "kcsm"}, headers=AUTH)
    assert res.status_code == 403


def test_run_lint_progress_callback_readonly(store):
    """run_lint 的 progress 回调：无 gateway 时只报程序化扫描，不写任何文件。"""
    messages: list[str] = []
    report = wiki_lint.run_lint(store, None, progress=messages.append)
    assert report.total_pages == 0
    assert len(messages) == 1
    assert "程序化扫描" in messages[0]
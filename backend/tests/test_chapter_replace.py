"""
章节替换回归测试：replace-video / replace-pdf / replace-pdf-asset。

覆盖本轮新增语义：
1. 上传内容与原文件 sha256 相同 → 直接跳过（不动任何资产、不建摄入任务）；
2. replace-pdf 两段式（dry_run / confirm）同哈希均跳过；
3. 资产级替换课件（看板课件节点）：异内容迁移全部章节绑定，
   队列项携带 replace_cleanup（done 收尾才清理旧 raw）；
4. 旧课件存在在途摄入任务时 409，绑定与文件无损。

夹具口径仿 test_chapter_bindings：一次性 SQLite + 临时目录隔离，
鉴权直接覆盖 require_admin_dep，避免拉起真实 auth_comments。
"""
from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.db import engine as engine_mod
from app.db import video_task_dao
from app.db.engine import Base
from app.routers import chapter_manage, wiki_ext


@pytest.fixture()
def env(tmp_path, monkeypatch):
    import app.db.models.video_tasks  # noqa: F401 - 注册表

    uploads = tmp_path / "uploads"
    note = tmp_path / "note_results"
    wiki = tmp_path / "wiki_store"
    for d in (uploads, note, wiki):
        d.mkdir(parents=True, exist_ok=True)

    test_engine = create_engine(
        f"sqlite:///{tmp_path / 'video_tasks.db'}",
        connect_args={"check_same_thread": False},
    )
    Session = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)
    Base.metadata.create_all(bind=test_engine)
    monkeypatch.setattr(engine_mod, "SessionLocal", Session)

    # 章节管理与 wiki_ext 各持一个 StorageConfigManager 实例，都要隔离；
    # 固定 course 模式，避免宿主机 global 配置泄漏进测试。
    cfg = {
        "uploads_dir": str(uploads),
        "note_output_dir": str(note),
        "wiki_store_dir": str(wiki),
        "wiki_scope": "course",
    }
    monkeypatch.setattr(chapter_manage._storage_mgr, "get_raw_config", lambda: cfg)
    monkeypatch.setattr(wiki_ext._storage_mgr, "get_raw_config", lambda: cfg)
    monkeypatch.setenv("NOTE_OUTPUT_DIR", str(note))

    with wiki_ext._jobs_lock:
        wiki_ext._ingest_jobs.clear()

    monkeypatch.setattr(wiki_ext, "resolve_llm", lambda *a, **kw: (None, "mock-model"))
    dispatched: list = []
    monkeypatch.setattr(
        wiki_ext, "_dispatch_wiki_ingest_batch", lambda tasks: dispatched.append(tasks)
    )

    app = FastAPI()
    app.include_router(chapter_manage.router)
    from app.utils import auth_deps

    app.dependency_overrides[auth_deps.require_admin_dep] = lambda: {"id": 1, "role": "admin"}
    client = TestClient(app)

    raw_dir = wiki_ext._wiki_paths("kcsm").raw_dir
    raw_dir.mkdir(parents=True, exist_ok=True)
    return {"client": client, "uploads": uploads, "raw_dir": raw_dir, "dispatched": dispatched}


# ── ① replace-video：同哈希跳过，文件与台账不动 ──────────────────────────

def test_replace_video_identical_skips(env):
    client = env["client"]
    video_task_dao.insert_video_task("lesson-1", "local", "t-vid")
    video_task_dao.update_display_name("t-vid", "lesson-1")
    payload = b"fake-video-bytes" * 100
    current = env["uploads"] / "lesson-1.mp4"
    current.write_bytes(payload)
    mtime = current.stat().st_mtime_ns

    res = client.post(
        "/api/chapter/replace-video",
        data={"task_id": "t-vid"},
        files={"file": ("other-name.mp4", payload, "video/mp4")},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["code"] == 0
    assert body["data"]["skipped"] is True
    assert body["data"]["identical"] is True
    # 原文件未被触碰（mtime 不变），也没有落盘新文件
    assert current.stat().st_mtime_ns == mtime
    assert current.read_bytes() == payload
    assert not (env["uploads"] / "other-name.mp4").exists()
    assert video_task_dao.get_task_by_task_id("t-vid")["display_name"] == "lesson-1"


# ── ② replace-pdf：dry_run 与 confirm 同哈希均跳过，无摄入任务 ───────────

def test_replace_pdf_identical_skips_both_phases(env):
    client = env["client"]
    video_task_dao.update_pdf_filename("t-pdf", "old.md")
    old = env["raw_dir"] / "old.md"
    payload = b"# Old lesson\n"
    old.write_bytes(payload)
    mtime = old.stat().st_mtime_ns

    for confirm, dry_run in ((False, True), (True, False)):
        res = client.post(
            "/api/chapter/replace-pdf",
            data={"task_id": "t-pdf", "course": "kcsm", "confirm": str(confirm).lower()},
            files={"file": ("old.md", payload, "text/markdown")},
        )
        assert res.status_code == 200
        data = res.json()["data"]
        assert data["skipped"] is True
        assert data["identical"] is True
        assert data["dry_run"] is dry_run
        assert data["pdf_filename"] == "old.md"

    assert wiki_ext.list_all_ingest_jobs() == []
    assert wiki_ext._load_wiki_queue() == []
    assert env["dispatched"] == []
    assert old.stat().st_mtime_ns == mtime
    assert video_task_dao.list_pdf_bindings() == {"t-pdf": "old.md"}


# ── ③ replace-pdf-asset：异内容迁移全部绑定 + 队列携带 replace_cleanup ───

def test_replace_pdf_asset_migrates_all_bindings(env):
    client = env["client"]
    video_task_dao.update_pdf_filename("t-a", "old.md")
    video_task_dao.update_pdf_filename("t-b", "old.md")
    (env["raw_dir"] / "old.md").write_bytes(b"# Old\n")

    res = client.post(
        "/api/chapter/replace-pdf-asset",
        data={"old_filename": "old.md", "course": "kcsm"},
        files={"file": ("new.md", b"# New content\n", "text/markdown")},
    )
    assert res.status_code == 200
    data = res.json()["data"]
    assert data["skipped"] is False
    assert data["pdf_filename"] == "new.md"
    assert data["migrated_bindings"] == 2
    cleanup = data["replace_cleanup"]
    assert cleanup == {"old_raw": "old.md", "new_raw": "new.md", "task_id": None, "course": "kcsm"}
    # 全部绑定章节跟随新课件
    assert video_task_dao.list_pdf_bindings() == {"t-a": "new.md", "t-b": "new.md"}
    assert (env["raw_dir"] / "new.md").read_bytes() == b"# New content\n"
    # 旧 raw 不立即删：摄入 done 后 perform_replace_cleanup 复查引用才清理
    assert (env["raw_dir"] / "old.md").exists()

    queue = wiki_ext._load_wiki_queue()
    assert len(queue) == 1
    item = queue[0]
    assert item["filename"] == "new.md"
    assert item["force"] is False
    assert item["replace_cleanup"] == cleanup
    assert len(env["dispatched"]) == 1
    assert len(wiki_ext.list_all_ingest_jobs()) == 1


# ── ④ replace-pdf-asset：旧课件在途摄入 → 409，资产无损 ──────────────────

def test_replace_pdf_asset_busy_old_raw_409(env):
    client = env["client"]
    video_task_dao.update_pdf_filename("t-a", "old.md")
    old = env["raw_dir"] / "old.md"
    old.write_bytes(b"# Old\n")
    wiki_ext._persist_wiki_queue_item({
        "id": "job-busy",
        "filename": "old.md",
        "raw_path": str(old),
        "stage": "parsing",
        "course": "kcsm",
    })

    res = client.post(
        "/api/chapter/replace-pdf-asset",
        data={"old_filename": "old.md", "course": "kcsm"},
        files={"file": ("new.md", b"# New content\n", "text/markdown")},
    )
    assert res.status_code == 409
    # 绑定与文件均未动，也没有提交摄入
    assert video_task_dao.list_pdf_bindings() == {"t-a": "old.md"}
    assert not (env["raw_dir"] / "new.md").exists()
    assert env["dispatched"] == []
    assert wiki_ext.list_all_ingest_jobs() == []
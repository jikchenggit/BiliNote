"""
Knote 平台增强套件端到端测试：
1. PDF HTTP Range (206) 流式加载 & SelectiveGZipMiddleware 跳过二进制压缩
2. 课件暂存（upload-raw 仅存 raw/ 不触发摄入）vs 按需触发（ingest-staged）
3. 统一后台任务进度中心（video / wiki / kb / backup 聚合与 dismiss）
4. Wiki 清理 / KB 全量清理（验证磁盘真实删除）/ KB 导出下载导入与 Zip-Slip 防护
5. 全量应用备份 / 恢复 / 出厂初始化（config | courses | all 三作用域全覆盖）
6. 学员角色（student）调用管理员接口严格返回 403
"""
from __future__ import annotations

import io
import json
import sqlite3
import sys
import types
import zipfile
from pathlib import Path

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.routers import backup as backup_router
from app.routers import note as note_router
from app.routers import tasks_center as tasks_center_router
from app.routers import wiki_ext
from app.services import backup_service, task_center
from main import SelectiveGZipMiddleware


def _make_stub_auth(role: str | None):
    module = types.ModuleType("app.routers.auth_comments")

    def get_current_user(authorization):
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(status_code=401, detail="请先登录账号")
        if role is None:
            raise HTTPException(status_code=401, detail="登录已过期")
        return {"id": 1, "email": f"{role}@test.dev", "name": role, "role": role, "enabled": 1}

    def require_admin(user):
        if user.get("role") != "admin":
            raise HTTPException(status_code=403, detail="仅管理员可执行此操作")
        return user

    def init_auth_and_comments_db():
        db_path = backup_service._db_path()
        with sqlite3.connect(str(db_path)) as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS auth_users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    email TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'student',
                    password_hash TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS course_comments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    course TEXT NOT NULL DEFAULT 'KCSM',
                    task_id TEXT NOT NULL DEFAULT '',
                    chapter_title TEXT NOT NULL DEFAULT '',
                    user_email TEXT NOT NULL,
                    user_name TEXT NOT NULL,
                    user_role TEXT NOT NULL DEFAULT 'student',
                    category TEXT NOT NULL DEFAULT '课程内容',
                    timestamp_sec REAL,
                    content TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS study_progress (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    task_id TEXT NOT NULL,
                    completed INTEGER NOT NULL DEFAULT 0,
                    progress_ratio REAL NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    UNIQUE(user_id, task_id)
                )
                """
            )
            row = conn.execute("SELECT id FROM auth_users WHERE role = 'admin' LIMIT 1").fetchone()
            if not row:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO auth_users (email, name, role, password_hash, enabled, created_at)
                    VALUES ('admin@bilinote.local', '系统管理员', 'admin', 'salt$hash', 1, '2026-01-01 00:00:00')
                    """
                )
            conn.commit()

    module.get_current_user = get_current_user
    module.require_admin = require_admin
    module.init_auth_and_comments_db = init_auth_and_comments_db
    return module


def _init_temp_sqlite(db_file: Path) -> None:
    with sqlite3.connect(str(db_file)) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS providers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                logo TEXT NOT NULL,
                type TEXT NOT NULL,
                api_key TEXT NOT NULL,
                base_url TEXT NOT NULL,
                enabled INTEGER DEFAULT 1,
                created_at TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS models (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                provider_id TEXT NOT NULL,
                model_name TEXT NOT NULL,
                created_at TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS video_tasks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                video_id TEXT NOT NULL,
                platform TEXT NOT NULL,
                task_id TEXT UNIQUE NOT NULL,
                display_name TEXT,
                pdf_filename TEXT,
                created_at TEXT,
                updated_at TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS chat_feedback (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                message_id TEXT NOT NULL,
                session_id TEXT,
                task_id TEXT,
                course TEXT,
                rating TEXT NOT NULL,
                question TEXT,
                answer TEXT,
                created_at TEXT,
                updated_at TEXT
            )
            """
        )
        conn.commit()


@pytest.fixture()
def isolated_env(tmp_path, monkeypatch):
    """隔离全部磁盘目录、SQLite 数据库与内存任务注册表。"""
    wiki_dir = tmp_path / "wiki_store"
    note_dir = tmp_path / "note_results"
    uploads_dir = tmp_path / "uploads"
    shots_dir = tmp_path / "screenshots"
    backups_dir = tmp_path / "backups"
    config_dir = tmp_path / "config"
    db_file = tmp_path / "test_bilinote.db"

    for d in (wiki_dir, note_dir, uploads_dir, shots_dir, backups_dir, config_dir):
        d.mkdir(parents=True, exist_ok=True)

    _init_temp_sqlite(db_file)

    monkeypatch.setenv("WIKI_STORE_DIR", str(wiki_dir))
    monkeypatch.setenv("NOTE_OUTPUT_DIR", str(note_dir))
    monkeypatch.setenv("UPLOADS_DIR", str(uploads_dir))
    monkeypatch.setenv("OUT_DIR", str(shots_dir))
    monkeypatch.setenv("BACKUPS_DIR", str(backups_dir))
    monkeypatch.setenv("CONFIG_DIR", str(config_dir))
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{db_file.as_posix()}")

    monkeypatch.setattr(
        wiki_ext._storage_mgr,
        "get_raw_config",
        lambda: {
            "uploads_dir": str(uploads_dir),
            "note_output_dir": str(note_dir),
            "wiki_store_dir": str(wiki_dir),
            "screenshots_dir": str(shots_dir),
        },
    )

    # backup_service 内部新建 StorageConfigManager() 读真实 config/storage.json：
    # 若宿主机 wiki_scope=global，按课程清理守卫会 400（环境泄漏）。
    # 这里同样隔离：固定 course 模式 + 临时目录。
    class _IsolatedStorageMgr:
        def get_raw_config(self):
            return {
                "uploads_dir": str(uploads_dir),
                "note_output_dir": str(note_dir),
                "wiki_store_dir": str(wiki_dir),
                "screenshots_dir": str(shots_dir),
                "wiki_scope": "course",
            }

    monkeypatch.setattr(backup_service, "StorageConfigManager", _IsolatedStorageMgr)

    # 清理内存任务状态
    with task_center._lock:
        task_center._jobs.clear()
        task_center._dismissed_ids.clear()
    with wiki_ext._jobs_lock:
        wiki_ext._ingest_jobs.clear()

    # 避免 init_db / seed_default_providers 写入真实工作区 DB
    import app.db.init_db as init_db_mod
    import app.db.provider_dao as provider_dao_mod

    monkeypatch.setattr(init_db_mod, "init_db", lambda: _init_temp_sqlite(db_file))

    def _seed_temp_providers():
        with sqlite3.connect(str(db_file)) as conn:
            conn.execute(
                """
                INSERT OR IGNORE INTO providers (id, name, logo, type, api_key, base_url, enabled)
                VALUES ('openai', 'OpenAI', 'openai', 'built-in', '', 'https://api.openai.com/v1', 1)
                """
            )
            conn.commit()

    monkeypatch.setattr(provider_dao_mod, "seed_default_providers", _seed_temp_providers)

    return {
        "tmp_path": tmp_path,
        "wiki_dir": wiki_dir,
        "note_dir": note_dir,
        "uploads_dir": uploads_dir,
        "shots_dir": shots_dir,
        "backups_dir": backups_dir,
        "config_dir": config_dir,
        "db_file": db_file,
    }


def _build_client(monkeypatch, role: str = "admin") -> TestClient:
    stub_auth = _make_stub_auth(role)
    stub_auth.init_auth_and_comments_db()
    monkeypatch.setitem(sys.modules, "app.routers.auth_comments", stub_auth)

    app = FastAPI()
    app.add_middleware(SelectiveGZipMiddleware, minimum_size=1000)
    app.include_router(note_router.router, prefix="/api")
    app.include_router(wiki_ext.router)
    app.include_router(tasks_center_router.router)
    app.include_router(backup_router.router)

    @app.get("/api/test-large-json")
    def _large_json():
        return {"payload": "x" * 2500}

    return TestClient(app)


# ==================== 1. PDF 206 Range + SelectiveGZip ====================


def test_pdf_range_streaming_and_no_gzip(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    paths = wiki_ext._wiki_paths("kcsm")
    pdf_bytes = b"%PDF-1.7\n" + (b"0123456789ABCDEF" * 512)
    pdf_file = paths.raw_dir / "核心课件.pdf"
    pdf_file.write_bytes(pdf_bytes)

    # 1) 全量请求：不应被 GZip 压缩，应携带 Range/ETag/Cache-Control/RFC5987 头
    res = client.get(
        "/api/ext/wiki/raw/核心课件.pdf",
        params={"course": "kcsm"},
        headers={"Accept-Encoding": "gzip"},
    )
    assert res.status_code == 200
    assert res.headers.get("content-encoding") is None
    assert res.headers.get("accept-ranges") == "bytes"
    assert res.headers.get("content-length") == str(len(pdf_bytes))
    assert res.headers.get("cache-control") == "public, max-age=3600"
    assert "filename*=UTF-8''" in res.headers.get("content-disposition", "")
    etag = res.headers.get("etag")
    assert etag
    assert res.content == pdf_bytes

    # 2) HTTP Range 请求：返回 206 Partial Content 且精确返回字节切片
    r206 = client.get(
        "/api/ext/wiki/raw/核心课件.pdf",
        params={"course": "kcsm"},
        headers={"Range": "bytes=0-1023", "Accept-Encoding": "gzip"},
    )
    assert r206.status_code == 206
    assert r206.headers.get("content-encoding") is None
    assert r206.headers.get("content-range") == f"bytes 0-1023/{len(pdf_bytes)}"
    assert r206.headers.get("content-length") == "1024"
    assert r206.content == pdf_bytes[:1024]

    # 3) If-None-Match 命中 304
    r304 = client.get(
        "/api/ext/wiki/raw/核心课件.pdf",
        params={"course": "kcsm"},
        headers={"If-None-Match": etag},
    )
    assert r304.status_code == 304

    # 4) 越界 Range 返回 416
    r416 = client.get(
        "/api/ext/wiki/raw/核心课件.pdf",
        params={"course": "kcsm"},
        headers={"Range": "bytes=999999-1000000"},
    )
    assert r416.status_code == 416

    # 5) 普通大 JSON 响应仍正常启用 GZip 压缩
    r_json = client.get("/api/test-large-json", headers={"Accept-Encoding": "gzip"})
    assert r_json.status_code == 200
    assert r_json.headers.get("content-encoding") == "gzip"


# ==================== 3. 课件暂存 upload-raw vs ingest-staged ====================


def test_upload_raw_and_ingest_staged(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    auth = {"Authorization": "Bearer tok"}

    # 1) upload-raw 仅保存 raw/，不触发 Wiki 摄入任务
    res = client.post(
        "/api/ext/wiki/upload-raw",
        data={"course": "demo_course"},
        files=[("files", ("lesson1.md", b"# Lesson 1\nKingbaseES WAL", "text/markdown"))],
        headers=auth,
    )
    assert res.status_code == 200
    assert res.json() == {"uploaded": ["lesson1.md"], "course": "demo_course"}
    paths = wiki_ext._wiki_paths("demo_course")
    assert (paths.raw_dir / "lesson1.md").exists()
    assert wiki_ext.list_all_ingest_jobs() == []

    # 2) ingest-staged 按需触发后台摄入
    ingested_calls = []
    monkeypatch.setattr(wiki_ext, "resolve_llm", lambda *a, **kw: (None, "mock-model"))
    monkeypatch.setattr(
        wiki_ext,
        "bg_ingest_doc",
        lambda *args, **kwargs: ingested_calls.append((args, kwargs)),
    )

    res2 = client.post(
        "/api/ext/wiki/ingest-staged",
        json={"course": "demo_course", "filenames": ["lesson1.md"], "force": True},
        headers=auth,
    )
    assert res2.status_code == 200
    body = res2.json()
    assert body["course"] == "demo_course"
    assert body["ingesting"] == ["lesson1.md"]
    assert len(body["job_ids"]) == 1
    assert len(ingested_calls) == 1
    assert len(wiki_ext.list_all_ingest_jobs()) == 1


# ==================== 3b. 课件摄入失败重试 ====================


def test_wiki_ingest_retry(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    auth = {"Authorization": "Bearer tok"}
    paths = wiki_ext._wiki_paths("kcsm")
    raw = paths.raw_dir / "fail.pdf"
    raw.write_bytes(b"%PDF-1.4")

    # 构造一个失败任务：队列记录保留全部摄入参数
    jid = wiki_ext._create_job("kcsm", "fail.pdf")
    wiki_ext._update_job(jid, stage="failed", progress=100, message="摄入失败：boom", error="boom")
    wiki_ext._persist_wiki_queue_item(
        {
            "id": jid,
            "filename": "fail.pdf",
            "raw_path": str(raw),
            "course": "kcsm",
            "text": "",
            "provider_id": None,
            "model_name": None,
            "video_context": "",
            "source_tags": ["courseware"],
            "force": False,
            "stage": "failed",
        }
    )

    submitted: list[str] = []
    monkeypatch.setattr(
        wiki_ext,
        "_submit_wiki_job_from_record",
        lambda rec: submitted.append(rec["id"]) or True,
    )

    res = client.post(f"/api/ext/wiki/jobs/{jid}/retry", headers=auth)
    assert res.status_code == 200
    assert res.json()["stage"] == "queued"
    assert submitted == [jid]
    job = next(j for j in wiki_ext.list_all_ingest_jobs() if j["id"] == jid)
    assert job["stage"] == "queued"
    assert job["error"] == ""
    assert job["progress"] == 10
    saved = json.loads((isolated_env["wiki_dir"] / "_ingest_queue.json").read_text(encoding="utf-8"))
    assert next(x for x in saved if x["id"] == jid)["stage"] == "queued"

    # 非失败态不允许重试
    assert client.post(f"/api/ext/wiki/jobs/{jid}/retry", headers=auth).status_code == 400

    # 学员无权重试
    student = _build_client(monkeypatch, role="student")
    assert student.post(f"/api/ext/wiki/jobs/{jid}/retry", headers=auth).status_code == 403


def test_wiki_ingest_retry_requires_breakpoint(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    auth = {"Authorization": "Bearer tok"}
    jid = wiki_ext._create_job("kcsm", "gone.pdf")
    wiki_ext._update_job(jid, stage="failed", progress=100, message="摄入失败", error="x")

    # 队列记录缺失 → 明确提示重新上传
    res = client.post(f"/api/ext/wiki/jobs/{jid}/retry", headers=auth)
    assert res.status_code == 400
    assert "重试参数缺失" in res.json()["detail"]

    # 原始课件已被删除 → 同样拒绝重试
    wiki_ext._persist_wiki_queue_item(
        {
            "id": jid,
            "filename": "gone.pdf",
            "raw_path": str(isolated_env["wiki_dir"] / "nope.pdf"),
            "course": "kcsm",
            "stage": "failed",
        }
    )
    res2 = client.post(f"/api/ext/wiki/jobs/{jid}/retry", headers=auth)
    assert res2.status_code == 400
    assert "已不存在" in res2.json()["detail"]

    # 任务不存在 → 404
    assert client.post("/api/ext/wiki/jobs/nope/retry", headers=auth).status_code == 404


def test_wiki_ingest_retry_rebuilds_from_raw(isolated_env, monkeypatch):
    """队列断点丢失但原始课件还在 raw/ → 重建参数直接重试，不必重新上传。"""
    client = _build_client(monkeypatch, role="admin")
    auth = {"Authorization": "Bearer tok"}
    paths = wiki_ext._wiki_paths("kcsm")
    raw = paths.raw_dir / "lost.pdf"
    raw.write_bytes(b"%PDF-1.4")

    jid = wiki_ext._create_job("kcsm", "lost.pdf")
    wiki_ext._update_job(jid, stage="failed", progress=100, message="摄入失败", error="429")

    submitted: list[dict] = []
    monkeypatch.setattr(
        wiki_ext,
        "_submit_wiki_job_from_record",
        lambda rec: submitted.append(rec) or True,
    )
    res = client.post(f"/api/ext/wiki/jobs/{jid}/retry", headers=auth)
    assert res.status_code == 200
    assert res.json()["stage"] == "queued"
    assert len(submitted) == 1
    rec = submitted[0]
    assert rec["raw_path"] == str(raw)
    # 不写死模型，跟随当前角色分工解析
    assert rec["provider_id"] is None and rec["model_name"] is None
    saved = json.loads((isolated_env["wiki_dir"] / "_ingest_queue.json").read_text(encoding="utf-8"))
    assert next(x for x in saved if x["id"] == jid)["stage"] == "queued"

    # 视频笔记没有 raw 文件，断点丢失仍提示重新上传
    vid = wiki_ext._create_job("kcsm", "视频笔记-章节A")
    wiki_ext._update_job(vid, stage="failed", progress=100, message="摄入失败", error="x")
    res2 = client.post(f"/api/ext/wiki/jobs/{vid}/retry", headers=auth)
    assert res2.status_code == 400
    assert "重试参数缺失" in res2.json()["detail"]


# ==================== 4. 统一任务进度中心聚合与 dismiss ====================


def test_task_center_aggregation_and_dismiss(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    note_dir = isolated_env["note_dir"]

    # 构造 1 条运行中的视频任务 + 1 条 Wiki 任务 + 1 条已完成系统任务
    (note_dir / "vid_task_01.status.json").write_text(
        json.dumps({"status": "TRANSCRIBING", "message": "正在转写"}),
        encoding="utf-8",
    )
    wiki_jid = wiki_ext._create_job("kcsm", "chap1.pdf")
    sys_jid = task_center.create_job(kind="kb", title="导出完成", status="done", progress=100, message="OK")

    res = client.get("/api/tasks/center", headers={"Authorization": "Bearer tok"})
    assert res.status_code == 200
    data = res.json()
    ids = {t["id"] for t in data["tasks"]}
    kinds = {t["kind"] for t in data["tasks"]}
    assert "vid_task_01" in ids
    assert wiki_jid in ids
    assert sys_jid in ids
    assert {"video", "wiki", "kb"}.issubset(kinds)
    assert data["active_count"] == 2

    # dismiss 已完成任务后不再出现
    d_res = client.post(f"/api/tasks/center/{sys_jid}/dismiss", headers={"Authorization": "Bearer tok"})
    assert d_res.status_code == 200
    res_after = client.get("/api/tasks/center", headers={"Authorization": "Bearer tok"}).json()
    assert sys_jid not in {t["id"] for t in res_after["tasks"]}


def test_generate_note_rejects_missing_local_source(isolated_env, monkeypatch):
    """本地视频源缺失时投递入口直接拒绝，不再产生注定失败的后台卡片。"""
    client = _build_client(monkeypatch, role="admin")
    missing = isolated_env["uploads_dir"] / "no-such-video.mp4"
    res = client.post(
        "/api/generate_note",
        json={
            "video_url": str(missing),
            "platform": "local",
            "quality": "medium",
            "model_name": "m",
            "provider_id": "openai",
        },
        headers={"Authorization": "Bearer tok"},
    )
    body = res.json()
    assert body["code"] != 0
    assert "本地文件不存在" in body["msg"]


def test_wiki_resume_reports_queued_until_worker_starts(isolated_env, monkeypatch):
    """恢复端点不得抢写 compiling：worker 还在等并发名额时应显示排队，
    避免「2 并发却看到 3 个进行中」的误导。"""
    client = _build_client(monkeypatch, role="admin")
    auth = {"Authorization": "Bearer tok"}
    jid = wiki_ext._create_job("kcsm", "resume.pdf")
    wiki_ext._update_job(jid, stage="paused", progress=30, message="已暂停摄入，点击「继续」恢复")
    with wiki_ext._wiki_pause_cond:
        wiki_ext._paused_wiki_jobs.add(jid)
    monkeypatch.setattr(wiki_ext, "_submit_wiki_job_from_record", lambda rec: True)
    res = client.post(f"/api/ext/wiki/jobs/{jid}/resume", headers=auth)
    assert res.status_code == 200
    assert res.json()["stage"] == "queued"
    job = next(j for j in wiki_ext._ingest_jobs if j["id"] == jid)
    assert job["stage"] == "queued"
    assert jid not in wiki_ext._paused_wiki_jobs


def test_dismiss_persists_across_restart(isolated_env, monkeypatch):
    """dismiss 落盘：重启（内存清空）后已清理的失败卡片不复活。"""
    client = _build_client(monkeypatch, role="admin")
    note_dir = isolated_env["note_dir"]
    (note_dir / "dead_video.status.json").write_text(
        json.dumps({"status": "FAILED", "message": "本地文件不存在"}), encoding="utf-8"
    )
    auth = {"Authorization": "Bearer tok"}
    ids = {t["id"] for t in client.get("/api/tasks/center", headers=auth).json()["tasks"]}
    assert "dead_video" in ids
    assert client.post("/api/tasks/center/dead_video/dismiss", headers=auth).status_code == 200
    # 模拟重启：内存 dismissed 集合从磁盘重新加载
    monkeypatch.setattr(task_center, "_dismissed_ids", task_center._load_dismissed_ids())
    ids_after = {t["id"] for t in client.get("/api/tasks/center", headers=auth).json()["tasks"]}
    assert "dead_video" not in ids_after


# ==================== 5. Wiki 清理 / KB 清理 / 导出导入 & Zip-Slip ====================


def test_wiki_clear_and_kb_clear_and_export_import(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    auth = {"Authorization": "Bearer tok"}
    paths = wiki_ext._wiki_paths("kcsm")

    # 写入真实磁盘文件
    entity_file = paths.entities_dir / "KingbaseES.md"
    entity_file.write_text("# KingbaseES\n测试词条", encoding="utf-8")
    raw_file = paths.raw_dir / "doc1.txt"
    raw_file.write_text("原始课件内容", encoding="utf-8")
    (isolated_env["uploads_dir"] / "v1.mp4").write_bytes(b"mp4data")
    (isolated_env["note_dir"] / "t1.json").write_text("{}", encoding="utf-8")
    (isolated_env["shots_dir"] / "s1.jpg").write_bytes(b"jpgdata")

    with sqlite3.connect(str(isolated_env["db_file"])) as conn:
        conn.execute(
            "INSERT INTO video_tasks (video_id, platform, task_id) VALUES ('BV1', 'bilibili', 't1')"
        )
        conn.commit()

    # 1) 导出 KB -> 下载验证
    exp = client.post("/api/admin/kb/export", json={}, headers=auth)
    assert exp.status_code == 200
    exp_jid = exp.json()["job_id"]
    dl = client.get(f"/api/admin/kb/download/{exp_jid}", headers=auth)
    assert dl.status_code == 200
    assert dl.headers.get("content-encoding") is None
    exported_zip_bytes = dl.content

    # 2) Wiki 清理（include_raw=False）：词条被删、raw 保留、index/log/schema 重建
    r_wc = client.post(
        "/api/admin/wiki/clear",
        json={"course": "kcsm", "include_raw": False},
        headers=auth,
    )
    assert r_wc.status_code == 200
    assert not entity_file.exists()
    assert raw_file.exists()
    assert paths.index_file.exists()
    assert paths.log_file.exists()
    assert paths.schema_file.exists()

    # 3) Wiki 清理（include_raw=True）：raw 也被删
    r_wc2 = client.post(
        "/api/admin/wiki/clear",
        json={"course": "kcsm", "include_raw": True},
        headers=auth,
    )
    assert r_wc2.status_code == 200
    assert not raw_file.exists()

    # 4) KB 全量清理：4 个目录 + video_tasks 表全清
    r_kc = client.post("/api/admin/kb/clear", json={"confirm": "CLEAR_ALL_KB"}, headers=auth)
    assert r_kc.status_code == 200
    assert not (isolated_env["uploads_dir"] / "v1.mp4").exists()
    assert not (isolated_env["note_dir"] / "t1.json").exists()
    assert not (isolated_env["shots_dir"] / "s1.jpg").exists()
    with sqlite3.connect(str(isolated_env["db_file"])) as conn:
        cnt = conn.execute("SELECT COUNT(*) FROM video_tasks").fetchone()[0]
    assert cnt == 0

    # 5) KB 导入：刚才导出的 zip 恢复磁盘文件
    r_imp = client.post(
        "/api/admin/kb/import",
        files={"file": ("kb.zip", exported_zip_bytes, "application/zip")},
        headers=auth,
    )
    assert r_imp.status_code == 200
    assert entity_file.exists()
    assert raw_file.exists()
    assert (isolated_env["uploads_dir"] / "v1.mp4").exists()

    # 6) Zip-Slip 恶意包必须拦截失败
    evil_buf = io.BytesIO()
    with zipfile.ZipFile(evil_buf, "w") as zf:
        zf.writestr("../../evil.txt", "hacked")
    r_evil = client.post(
        "/api/admin/kb/import",
        files={"file": ("evil.zip", evil_buf.getvalue(), "application/zip")},
        headers=auth,
    )
    assert r_evil.status_code == 200
    evil_job = task_center.get_job(r_evil.json()["job_id"])
    assert evil_job["status"] == "failed"


# ==================== 6. 全量应用备份 / 恢复 / 初始化 (3 作用域) ====================


def test_backup_restore_and_init_all_three_scopes(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    auth = {"Authorization": "Bearer tok"}
    db_file = isolated_env["db_file"]
    cfg_dir = isolated_env["config_dir"]
    paths = wiki_ext._wiki_paths("kcsm")

    # 写入配置 + 课程数据
    (cfg_dir / "ai_roles.json").write_text(json.dumps({"chat": {"provider_id": "p1"}}), encoding="utf-8")
    (paths.concepts_dir / "MVCC.md").write_text("# MVCC\n多版本并发控制", encoding="utf-8")
    with sqlite3.connect(str(db_file)) as conn:
        conn.execute(
            "INSERT INTO providers (id, name, logo, type, api_key, base_url, enabled) "
            "VALUES ('p1', 'CustomLLM', 'custom', 'custom', 'sk-secret', 'https://llm.local/v1', 1)"
        )
        conn.execute(
            "INSERT INTO video_tasks (video_id, platform, task_id, display_name) "
            "VALUES ('BV99', 'bilibili', 'task99', '第1章')"
        )
        conn.commit()

    client_snapshot = {"courseStore": {"active": "kcsm"}, "taskStore": {"tasks": ["task99"]}}

    # 依次测试 config / courses / all 三个作用域创建备份
    zips_by_scope = {}
    for scope in ("config", "courses", "all"):
        res = client.post(
            "/api/admin/backup/create",
            json={"scope": scope, "client_state": client_snapshot},
            headers=auth,
        )
        assert res.status_code == 200
        jid = res.json()["job_id"]
        dl = client.get(f"/api/admin/backup/download/{jid}", headers=auth)
        assert dl.status_code == 200
        assert dl.headers.get("content-encoding") is None
        zips_by_scope[scope] = dl.content

    # 校验备份列表接口
    listed = client.get("/api/admin/backup/list", headers=auth)
    assert listed.status_code == 200
    assert len(listed.json()["backups"]) == 3

    # 1) 初始化 courses 作用域：课程被清空，但配置与供应商保留
    r_init_c = client.post(
        "/api/admin/system/init",
        json={"scope": "courses", "confirm": "INIT_SYSTEM"},
        headers=auth,
    )
    assert r_init_c.status_code == 200
    assert not (paths.concepts_dir / "MVCC.md").exists()
    assert (cfg_dir / "ai_roles.json").exists()

    # 用 courses 备份恢复，并检查 client_state 回传
    r_res_c = client.post(
        "/api/admin/backup/restore",
        data={"scope": "courses"},
        files={"file": ("courses.zip", zips_by_scope["courses"], "application/zip")},
        headers=auth,
    )
    assert r_res_c.status_code == 200
    job_c = task_center.get_job(r_res_c.json()["job_id"])
    assert job_c["status"] == "done"
    assert job_c["extra"]["client_state"] == client_snapshot
    assert (paths.concepts_dir / "MVCC.md").exists()

    # 2) 初始化 config 作用域：配置清空，重新种入默认 admin 与内置供应商，课程保留
    r_init_cfg = client.post(
        "/api/admin/system/init",
        json={"scope": "config", "confirm": "INIT_SYSTEM"},
        headers=auth,
    )
    assert r_init_cfg.status_code == 200
    assert not (cfg_dir / "ai_roles.json").exists()
    assert (paths.concepts_dir / "MVCC.md").exists()
    with sqlite3.connect(str(db_file)) as conn:
        admin_row = conn.execute("SELECT email FROM auth_users WHERE role = 'admin'").fetchone()
        p_ids = {r[0] for r in conn.execute("SELECT id FROM providers").fetchall()}
    # 注意：此处断言的是上方 stub init_auth_and_comments_db 硬编码的邮箱，
    # 真实代码默认值已改 admin@knote.local（auth_comments.py），stub 不读真实默认值
    assert admin_row is not None and admin_row[0] == "admin@bilinote.local"
    assert "openai" in p_ids and "p1" not in p_ids

    # 用 config 备份恢复
    r_res_cfg = client.post(
        "/api/admin/backup/restore",
        data={"scope": "config"},
        files={"file": ("config.zip", zips_by_scope["config"], "application/zip")},
        headers=auth,
    )
    assert r_res_cfg.status_code == 200
    assert (cfg_dir / "ai_roles.json").exists()
    with sqlite3.connect(str(db_file)) as conn:
        p_ids = {r[0] for r in conn.execute("SELECT id FROM providers").fetchall()}
    assert "p1" in p_ids

    # 3) 初始化 all 作用域后用 all 备份完整恢复
    r_init_all = client.post(
        "/api/admin/system/init",
        json={"scope": "all", "confirm": "INIT_SYSTEM"},
        headers=auth,
    )
    assert r_init_all.status_code == 200
    assert not (paths.concepts_dir / "MVCC.md").exists()
    assert not (cfg_dir / "ai_roles.json").exists()

    r_res_all = client.post(
        "/api/admin/backup/restore",
        data={"scope": "all"},
        files={"file": ("all.zip", zips_by_scope["all"], "application/zip")},
        headers=auth,
    )
    assert r_res_all.status_code == 200
    assert (paths.concepts_dir / "MVCC.md").exists()
    assert (cfg_dir / "ai_roles.json").exists()


# ==================== 7. 学员角色 403 鉴权边界 ====================


def test_student_forbidden_on_all_admin_endpoints(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="student")
    headers = {"Authorization": "Bearer student-tok"}

    checks = [
        client.post(
            "/api/ext/wiki/upload-raw",
            data={"course": "kcsm"},
            files=[("files", ("a.md", b"# a", "text/markdown"))],
            headers=headers,
        ),
        client.post(
            "/api/ext/wiki/ingest-staged",
            json={"course": "kcsm", "filenames": ["a.md"]},
            headers=headers,
        ),
        client.post("/api/admin/wiki/clear", json={"course": "kcsm"}, headers=headers),
        client.post("/api/admin/kb/clear", json={"confirm": "CLEAR_ALL_KB"}, headers=headers),
        client.post("/api/admin/kb/export", json={}, headers=headers),
        client.get("/api/admin/kb/download/fake_job", headers=headers),
        client.post(
            "/api/admin/kb/import",
            files={"file": ("a.zip", b"PK\x05\x06" + b"\x00" * 18, "application/zip")},
            headers=headers,
        ),
        client.post("/api/admin/backup/create", json={"scope": "all"}, headers=headers),
        client.get("/api/admin/backup/download/fake_job", headers=headers),
        client.get("/api/admin/backup/list", headers=headers),
        client.post(
            "/api/admin/backup/restore",
            data={"scope": "all"},
            files={"file": ("a.zip", b"PK\x05\x06" + b"\x00" * 18, "application/zip")},
            headers=headers,
        ),
        client.post(
            "/api/admin/system/init",
            json={"scope": "all", "confirm": "INIT_SYSTEM"},
            headers=headers,
        ),
    ]
    for resp in checks:
        assert resp.status_code == 403, f"Expected 403, got {resp.status_code}: {resp.text}"


# ==================== 8. 回归测试：PPTX 表格解析 / 异步解析 / 上传流式与安全 / 状态文件名 / 字幕下线 ====================


def test_parse_courseware_pptx_with_table(tmp_path):
    from pptx import Presentation

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[5])
    table = slide.shapes.add_table(2, 2, 0, 0, 1000, 1000).table
    table.cell(0, 0).text = "概念"
    table.cell(0, 1).text = "说明"
    table.cell(1, 0).text = "WAL"
    table.cell(1, 1).text = "预写日志"

    pptx_path = tmp_path / "with_table.pptx"
    prs.save(str(pptx_path))

    parsed = wiki_ext.parse_courseware(pptx_path)
    assert "概念 | 说明" in parsed
    assert "WAL | 预写日志" in parsed


def test_ingest_staged_defers_parsing_to_background(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    auth = {"Authorization": "Bearer tok"}

    paths = wiki_ext._wiki_paths("async_course")
    raw_file = paths.raw_dir / "deferred.md"
    raw_file.write_text("# Deferred\nKingbaseES MVCC", encoding="utf-8")

    monkeypatch.setattr(wiki_ext, "resolve_llm", lambda *a, **kw: (None, "mock-model"))

    parse_called_in_handler = []

    def _spy_parse(p):
        parse_called_in_handler.append(p)
        return "# Deferred\nKingbaseES MVCC"

    monkeypatch.setattr(wiki_ext, "parse_courseware", _spy_parse)

    # 先拦截 bg_ingest_doc 验证入队参数中 text 为空且带 raw_path，且同步请求阶段未调用 parse_courseware
    queued_calls = []

    def _capture_bg(*args, **kwargs):
        queued_calls.append((args, kwargs))

    monkeypatch.setattr(wiki_ext, "bg_ingest_doc", _capture_bg)
    res = client.post(
        "/api/ext/wiki/ingest-staged",
        json={"course": "async_course", "filenames": ["deferred.md"]},
        headers=auth,
    )
    assert res.status_code == 200
    assert parse_called_in_handler == []
    assert len(queued_calls) == 1
    assert queued_calls[0][0][1] == ""
    assert queued_calls[0][1]["raw_path"] == raw_file


def test_upload_sanitizes_filename_and_streams(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    uploads_dir = isolated_env["uploads_dir"]
    res = client.post(
        "/api/upload",
        files={"file": ("../../evil_dir/demo_video.mp4", b"video-bytes-123", "video/mp4")},
        headers={"Authorization": "Bearer tok"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["data"]["url"] == "/uploads/demo_video.mp4"
    assert (uploads_dir / "demo_video.mp4").read_bytes() == b"video-bytes-123"


def test_note_summarize_writes_correct_task_status_id(isolated_env, monkeypatch):
    from app.models.audio_model import AudioDownloadResult
    from app.models.transcriber_model import TranscriptResult, TranscriptSegment
    from app.services import note as note_service_mod

    note_dir = isolated_env["note_dir"]
    monkeypatch.setattr(note_service_mod, "NOTE_OUTPUT_DIR", note_dir)

    gen = object.__new__(note_service_mod.NoteGenerator)

    class _FakeGpt:
        def summarize(self, source):
            return "# 笔记\n内容"

    audio_meta = AudioDownloadResult(
        file_path="",
        title="测试视频",
        duration=10.0,
        cover_url="",
        platform="local",
        video_id="v1",
        raw_info={},
    )
    transcript = TranscriptResult(
        language="zh",
        full_text="你好",
        segments=[TranscriptSegment(start=0.0, end=1.0, text="你好")],
    )
    tid = "task-abc-123"
    md_cache = note_dir / f"{tid}_markdown.md"
    gen._summarize_text(
        audio_meta=audio_meta,
        transcript=transcript,
        gpt=_FakeGpt(),
        markdown_cache_file=md_cache,
        link=False,
        screenshot=False,
        formats=[],
        style=None,
        extras=None,
        video_img_urls=[],
    )
    assert (note_dir / f"{tid}.status.json").exists()
    assert not (note_dir / f"{tid}_markdown.status.json").exists()


def test_subtitle_endpoints_removed(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    r_vtt = client.get("/api/task_subtitle/any.vtt")
    assert r_vtt.status_code == 404
    r_rep = client.post("/api/task_subtitle/any/repair", json={}, headers={"Authorization": "Bearer tok"})
    assert r_rep.status_code == 404


def test_task_control_pause_all_does_not_affect_new_tasks():
    from app.services.task_control import TaskControlManager

    mgr = TaskControlManager()
    mgr.pause_all(["old-1", "old-2"])
    assert mgr.is_paused("old-1") is True
    assert mgr.is_paused("old-2") is True
    # 新提交的任务绝不应该被过去的「一键暂停全部」连带暂停
    assert mgr.is_paused("new-3") is False

    mgr.resume_task("old-1")
    assert mgr.is_paused("old-1") is False
    assert mgr.is_paused("old-2") is True

    mgr.resume_all()
    assert mgr.is_paused("old-2") is False


def test_default_concurrency_limits(monkeypatch):
    monkeypatch.delenv("TASK_MAX_WORKERS", raising=False)
    from app.services.task_serial_executor import ConcurrentTaskExecutor

    executor = ConcurrentTaskExecutor()
    try:
        assert executor._max_workers == 2
    finally:
        executor.shutdown(wait=False)

    assert wiki_ext._WIKI_INGEST_MAX_WORKERS == 2


def test_kb_clear_is_sync_without_task_center_job(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    auth = {"Authorization": "Bearer admin-tok"}
    before_ids = {t["id"] for t in task_center.list_jobs()["tasks"]}

    res = client.post("/api/admin/kb/clear", json={"confirm": "CLEAR_ALL_KB"}, headers=auth)
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "done"
    assert "job_id" not in body

    after_tasks = task_center.list_jobs()["tasks"]
    new_kb_jobs = [t for t in after_tasks if t["id"] not in before_ids and t["kind"] == "kb"]
    assert new_kb_jobs == []


def test_task_center_queued_status_and_ordering(isolated_env, monkeypatch):
    client = _build_client(monkeypatch, role="admin")
    note_dir = isolated_env["note_dir"]

    (note_dir / "vid_running.status.json").write_text(
        json.dumps({"status": "SUMMARIZING", "message": "AI 总结笔记中"}),
        encoding="utf-8",
    )
    (note_dir / "vid_queued.status.json").write_text(
        json.dumps({"status": "PENDING", "message": "任务排队中"}),
        encoding="utf-8",
    )
    wiki_running = wiki_ext._create_job("kcsm", "running_doc.pdf")
    wiki_ext._update_job(wiki_running, stage="compiling", progress=40, message="正在编译")
    wiki_queued = wiki_ext._create_job("kcsm", "queued_doc.pdf")

    res = client.get("/api/tasks/center", headers={"Authorization": "Bearer tok"})
    assert res.status_code == 200
    tasks = res.json()["tasks"]
    by_id = {t["id"]: t for t in tasks}

    assert by_id["vid_running"]["status"] == "running"
    assert by_id["vid_queued"]["status"] == "queued"
    assert by_id[wiki_running]["status"] == "running"
    assert by_id[wiki_queued]["status"] == "queued"

    ids = [t["id"] for t in tasks]
    assert ids.index("vid_running") < ids.index("vid_queued")
    assert ids.index(wiki_running) < ids.index(wiki_queued)


def test_security_hardening_guards(isolated_env, monkeypatch):
    from app.services.provider import ProviderService

    # 1) ProviderService.mask_key(None) 不应抛 TypeError
    assert ProviderService.mask_key(None) == ""

    # 2) 未登录访问 AI 问答 / image_proxy / comments 必须返回 401
    client_no_auth = _build_client(monkeypatch, role="student")
    assert client_no_auth.get("/api/image_proxy", params={"url": "https://i0.hdslb.com/a.jpg"}).status_code == 401
    assert client_no_auth.post(
        "/api/ext/wiki/query", json={"question": "test", "course": "kcsm"}
    ).status_code == 401
    assert client_no_auth.post(
        "/api/ext/wiki/query-stream", json={"question": "test", "course": "kcsm"}
    ).status_code == 401
    assert client_no_auth.post(
        "/api/ext/vlm/ask-frame",
        json={"cropped_image_b64": "data:image/png;base64,AA==", "question": "这是什么"},
    ).status_code == 401

    # 3) 已登录但 image_proxy 目标为非白名单域名或内网地址 -> 400
    auth = {"Authorization": "Bearer student-tok"}
    assert client_no_auth.get(
        "/api/image_proxy", params={"url": "http://127.0.0.1:8483/secret.png"}, headers=auth
    ).status_code == 400
    assert client_no_auth.get(
        "/api/image_proxy", params={"url": "https://evil.example.com/x.png"}, headers=auth
    ).status_code == 400

    # 4) /api/upload 拒绝高危非音视频扩展名
    admin_client = _build_client(monkeypatch, role="admin")
    r_up = admin_client.post(
        "/api/upload",
        files={"file": ("xss.html", b"<script>alert(1)</script>", "text/html")},
        headers={"Authorization": "Bearer admin-tok"},
    )
    assert r_up.status_code == 400


def test_atomic_json_weak_lock_and_rotating_logger(tmp_path):
    import gc
    from logging.handlers import RotatingFileHandler
    from app.utils import atomic_json, logger as app_logger

    # 1) 日志启用 RotatingFileHandler 防止无限膨胀
    assert isinstance(app_logger.file_handler, RotatingFileHandler)
    assert app_logger.file_handler.maxBytes == 10 * 1024 * 1024

    # 2) atomic_json 锁在写完后可被 GC 回收
    target = str(tmp_path / "weak_lock_test.json")
    atomic_json.write_json_atomic(target, {"ok": True})
    gc.collect()
    import os
    norm_key = os.path.normcase(os.path.abspath(target))
    assert norm_key not in atomic_json._locks

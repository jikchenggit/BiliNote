"""
BiliNote 平台增强套件端到端测试：
1. PDF HTTP Range (206) 流式加载 & SelectiveGZipMiddleware 跳过二进制压缩
2. AI 字幕修复 & WebVTT 自动生成、降级回退、懒构建路由与后台任务追踪
3. 课件暂存（upload-raw 仅存 raw/ 不触发摄入）vs 按需触发（ingest-staged）
4. 统一后台任务进度中心（video / wiki / subtitle / kb / backup 聚合与 dismiss）
5. Wiki 清理 / KB 全量清理（验证磁盘真实删除）/ KB 导出下载导入与 Zip-Slip 防护
6. 全量应用备份 / 恢复 / 出厂初始化（config | courses | all 三作用域全覆盖）
7. 学员角色（student）调用管理员接口严格返回 403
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
from app.services import backup_service, subtitle_service, task_center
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


# ==================== 2. AI 字幕修复 & WebVTT ====================


def test_subtitle_vtt_repair_and_fallback(isolated_env, monkeypatch):
    note_dir = isolated_env["note_dir"]
    raw_segments = [
        {"start": 0.0, "end": 2.5, "text": "大家好欢迎学习金苍数据库"},
        {"start": 2.5, "end": 5.2, "text": "今天我们讲一下沃尔日志机制"},
    ]

    # 1) 未配置 LLM 时平滑回退原始字幕并生成合法 WebVTT
    def _raise_no_llm(*args, **kwargs):
        raise HTTPException(status_code=400, detail="未配置模型")

    monkeypatch.setattr(wiki_ext, "resolve_llm", _raise_no_llm)
    fallback_res = subtitle_service.repair_subtitles_with_ai("task_fb", raw_segments, output_dir=note_dir)
    assert fallback_res["repaired"] is False
    assert fallback_res["fallback"] is True
    vtt_fb = note_dir / "task_fb.vtt"
    assert vtt_fb.exists()
    vtt_text = vtt_fb.read_text(encoding="utf-8")
    assert vtt_text.startswith("WEBVTT")
    assert "00:00:00.000 --> 00:00:02.500" in vtt_text
    assert "金苍数据库" in vtt_text

    # 2) 配置 LLM 时成功修复错别字与术语，且严格保留原始时间轴
    class _FakeChoice:
        def __init__(self, content):
            self.message = types.SimpleNamespace(content=content)

    class _FakeCompletions:
        def create(self, **kwargs):
            fixed = json.dumps(
                [
                    {"idx": 0, "text": "大家好，欢迎学习金仓数据库。"},
                    {"idx": 1, "text": "今天我们讲一下 WAL 日志机制。"},
                ],
                ensure_ascii=False,
            )
            return types.SimpleNamespace(choices=[_FakeChoice(fixed)])

    fake_client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=_FakeCompletions()))
    monkeypatch.setattr(wiki_ext, "resolve_llm", lambda *a, **kw: (fake_client, "gpt-test"))

    repaired_res = subtitle_service.repair_subtitles_with_ai("task_ok", raw_segments, output_dir=note_dir)
    assert repaired_res["repaired"] is True
    assert repaired_res["segments"][0]["start"] == 0.0
    assert repaired_res["segments"][0]["end"] == 2.5
    assert "金仓数据库" in repaired_res["segments"][0]["text"]
    assert "WAL" in repaired_res["segments"][1]["text"]
    assert "WAL" in (note_dir / "task_ok.vtt").read_text(encoding="utf-8")

    # 3) 路由：懒构建 .vtt + 后台触发 /repair 接入 task_center
    client = _build_client(monkeypatch, role="admin")
    lazy_tid = "task_lazy_01"
    (note_dir / f"{lazy_tid}_transcript.json").write_text(
        json.dumps({"language": "zh", "full_text": "金苍数据库", "segments": raw_segments}, ensure_ascii=False),
        encoding="utf-8",
    )
    r_vtt = client.get(f"/api/task_subtitle/{lazy_tid}.vtt")
    assert r_vtt.status_code == 200
    assert "text/vtt" in r_vtt.headers.get("content-type", "")
    assert "WEBVTT" in r_vtt.text

    r_rep = client.post(
        f"/api/task_subtitle/{lazy_tid}/repair",
        json={},
        headers={"Authorization": "Bearer tok"},
    )
    assert r_rep.status_code == 200
    job_id = r_rep.json()["job_id"]
    job = task_center.get_job(job_id)
    assert job is not None
    assert job["kind"] == "subtitle"
    assert job["status"] == "done"
    assert "WAL" in (note_dir / f"{lazy_tid}.vtt").read_text(encoding="utf-8")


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

    res = client.get("/api/tasks/center")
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
    d_res = client.post(f"/api/tasks/center/{sys_jid}/dismiss")
    assert d_res.status_code == 200
    res_after = client.get("/api/tasks/center").json()
    assert sys_jid not in {t["id"] for t in res_after["tasks"]}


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
            "/api/task_subtitle/fake_task/repair",
            json={},
            headers=headers,
        ),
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

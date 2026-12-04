"""
章节 ↔ 课件（PDF）绑定相关的回归测试。

线上现象：上传了 PDF，章节列表仍显示「未绑定」。原因有三层：
1. 上传接口只把文件写进 `wiki/raw/`，绑定要靠 `/chapter/bind|batch-bind`；
2. 自动配对只在「批量生成笔记」时触发，老章节永远不会走到；
3. 前端列表读的是 localStorage 里的 `chapterPdfMap`，后端 DB 的
   `pdf_filename` 从来没被读回来（换设备就全变成「未绑定」）。

这里覆盖配对算法与新增的 `/bindings`、`/unbind` 两个接口。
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
from app.routers import chapter_manage


# ── 文件名配对算法 ────────────────────────────────────────────────────────

def test_match_exact_stem():
    pdfs = ["01-迁移信息搜集.pdf", "02-割接方案.pdf"]
    assert chapter_manage.match_pdf_for_video("01-迁移信息搜集", pdfs) == "01-迁移信息搜集.pdf"


def test_match_ignores_version_suffix():
    """视频是 V0.16，课件是 V0.20，也应视作同一节。"""
    video = "04-割接上线-03-KFS双轨并行命令行配置（双轨第二阶段）-V0.16"
    pdfs = ["04-割接上线-03-KFS双轨并行命令行配置（双轨第二阶段）-V0.20.pdf"]
    assert chapter_manage.match_pdf_for_video(video, pdfs) == pdfs[0]


def test_match_ignores_separators_and_case():
    video = "06 运维保障 - 01 运维总体规划"
    pdfs = ["06-运维保障-01-运维总体规划.pdf"]
    assert chapter_manage.match_pdf_for_video(video, pdfs) == pdfs[0]


def test_match_returns_none_when_nothing_similar():
    assert chapter_manage.match_pdf_for_video("01-迁移信息搜集", ["99-完全无关.pdf"]) is None


def test_match_short_title_substring_no_cross_unit():
    """短标题（如「简介」）不得子串互含跨单元误配（线上「简介↔管控平台」类错绑根因）。"""
    pdfs = ["UNIT01-01-KFS简介-V0.43.pdf", "UNIT04-过滤器-01简介-V0.47.pdf"]
    assert chapter_manage.match_pdf_for_video("简介", pdfs) is None
    assert chapter_manage.match_pdf_for_video("安装", ["UNIT05-KFS管控平台的部署-V0.48.pdf"]) is None


def test_match_prefix_containment_still_works():
    """长名前缀包含仍允许：课件名比视频名多一段后缀（非版本号）时能配上。"""
    pdf = "UNIT04-过滤器-01简介-含练习-V0.47.pdf"
    assert chapter_manage.match_pdf_for_video("UNIT04-过滤器-01简介", [pdf]) == pdf


def test_match_skips_empty_candidates():
    assert chapter_manage.match_pdf_for_video("", ["01-迁移信息搜集.pdf"]) is None


# ── 接口：/bindings 与 /unbind ────────────────────────────────────────────

@pytest.fixture()
def api(monkeypatch):
    monkeypatch.setattr(
        chapter_manage,
        "list_pdf_bindings",
        lambda: {"task-1": "01-迁移信息搜集.pdf"},
    )
    monkeypatch.setattr(
        chapter_manage,
        "list_known_task_ids",
        lambda: ["task-1", "task-2"],
    )
    cleared: list[str] = []

    def fake_clear(task_id: str) -> bool:
        cleared.append(task_id)
        return task_id != "missing"

    monkeypatch.setattr(chapter_manage, "clear_pdf_filename", fake_clear)

    app = FastAPI()
    app.include_router(chapter_manage.router)
    # 写接口已强制管理员鉴权；单测直接覆盖依赖，避免拉起真实 auth_comments
    from app.utils import auth_deps

    app.dependency_overrides[auth_deps.require_admin_dep] = lambda: {"id": 1, "role": "admin"}
    client = TestClient(app)
    client.cleared = cleared  # type: ignore[attr-defined]
    return client


def test_bindings_route_not_shadowed_by_task_id_route(api):
    """`/bindings` 必须排在 `/{task_id}` 前面，否则会被当成 task_id。"""
    res = api.get("/api/chapter/bindings")
    assert res.status_code == 200
    body = res.json()
    assert body["code"] == 0
    assert body["data"]["bindings"] == {"task-1": "01-迁移信息搜集.pdf"}
    # 未绑定课件的章节也要带上，前端据此区分「本地残留」和「主动解绑」
    assert body["data"]["known_task_ids"] == ["task-1", "task-2"]


def test_unbind_clears_binding(api):
    res = api.post("/api/chapter/unbind", json={"task_id": "task-1"})
    assert res.status_code == 200
    assert res.json()["code"] == 0
    assert api.cleared == ["task-1"]


def test_unbind_missing_task_returns_error(api):
    res = api.post("/api/chapter/unbind", json={"task_id": "missing"})
    assert res.status_code == 200
    assert res.json()["code"] != 0


# ── DAO：任务尚未落库时的绑定 upsert ──────────────────────────────────────

@pytest.fixture()
def temp_db(tmp_path, monkeypatch):
    """把 get_db() 指向一次性 SQLite，避免污染真实库。"""
    import app.db.models.video_tasks  # noqa: F401 - 注册表

    test_engine = create_engine(
        f"sqlite:///{tmp_path / 'video_tasks.db'}",
        connect_args={"check_same_thread": False},
    )
    Session = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)
    Base.metadata.create_all(bind=test_engine)
    monkeypatch.setattr(engine_mod, "SessionLocal", Session)
    yield


def test_bind_before_task_exists_creates_placeholder(temp_db):
    """批量生成时会先绑课件、后出笔记，绑定不能丢。"""
    assert video_task_dao.update_pdf_filename("t-new", "01-迁移信息搜集.pdf") is True
    assert video_task_dao.list_pdf_bindings() == {"t-new": "01-迁移信息搜集.pdf"}

    rec = video_task_dao.get_task_by_task_id("t-new")
    assert rec["pdf_filename"] == "01-迁移信息搜集.pdf"
    assert rec["platform"] == "pending"


def test_insert_after_placeholder_fills_metadata_and_keeps_binding(temp_db):
    video_task_dao.update_pdf_filename("t-new", "01-迁移信息搜集.pdf")
    video_task_dao.insert_video_task(video_id="vid-1", platform="local", task_id="t-new")

    rec = video_task_dao.get_task_by_task_id("t-new")
    assert rec["video_id"] == "vid-1"
    assert rec["platform"] == "local"
    assert rec["pdf_filename"] == "01-迁移信息搜集.pdf"


def test_repeated_insert_keeps_single_row(temp_db):
    from app.db.models.video_tasks import VideoTask

    video_task_dao.insert_video_task(video_id="v1", platform="local", task_id="t-dup")
    video_task_dao.insert_video_task(video_id="v2", platform="local", task_id="t-dup")

    db = next(engine_mod.get_db())
    try:
        assert db.query(VideoTask).filter_by(task_id="t-dup").count() == 1
    finally:
        db.close()


def test_clear_pdf_filename_removes_from_bindings(temp_db):
    video_task_dao.update_pdf_filename("t-new", "a.pdf")
    assert video_task_dao.clear_pdf_filename("t-new") is True
    assert video_task_dao.list_pdf_bindings() == {}
    assert video_task_dao.get_task_by_task_id("t-new")["pdf_filename"] is None

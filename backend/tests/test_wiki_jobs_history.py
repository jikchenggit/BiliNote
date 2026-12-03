"""课件 Wiki 终态任务历史台账：重启后成功/失败列表不丢 + 首次自溯源页补齐。"""
from __future__ import annotations

import json

import pytest

from app.routers import wiki_ext


@pytest.fixture()
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("WIKI_STORE_DIR", str(tmp_path))
    monkeypatch.setattr(
        wiki_ext._storage_mgr,
        "get_raw_config",
        lambda: {"wiki_store_dir": str(tmp_path)},
    )
    with wiki_ext._jobs_lock:
        wiki_ext._ingest_jobs.clear()
    yield tmp_path
    with wiki_ext._jobs_lock:
        wiki_ext._ingest_jobs.clear()


def _insert_job(job_id: str, stage: str = "compiling") -> dict:
    job = {
        "id": job_id,
        "course": "kcsm",
        "filename": "a.pdf",
        "stage": stage,
        "progress": 40,
        "message": "编译中",
        "touched_pages": [],
        "error": "",
        "created_at": "2026-12-03 10:00:00",
        "updated_at": "2026-12-03 10:00:00",
    }
    with wiki_ext._jobs_lock:
        wiki_ext._ingest_jobs.insert(0, job)
    return job


class TestTerminalHistory:
    def test_terminal_stage_persisted_and_restored(self, store):
        _insert_job("j1")
        wiki_ext._update_job("j1", stage="done", progress=100, message="摄入完成，新增 2 篇词条")
        hist = json.loads((store / "_ingest_jobs_history.json").read_text(encoding="utf-8"))
        assert hist[0]["id"] == "j1"
        assert hist[0]["stage"] == "done"
        # 模拟重启：内存清空后从历史恢复
        with wiki_ext._jobs_lock:
            wiki_ext._ingest_jobs.clear()
        assert wiki_ext.restore_terminal_wiki_jobs() == 1
        with wiki_ext._jobs_lock:
            assert wiki_ext._ingest_jobs[0]["stage"] == "done"
            assert "新增 2 篇" in wiki_ext._ingest_jobs[0]["message"]

    def test_non_terminal_not_persisted(self, store):
        _insert_job("j2")
        wiki_ext._update_job("j2", stage="compiling", progress=60, message="编译中")
        assert not (store / "_ingest_jobs_history.json").exists()

    def test_failed_and_cancelled_restored(self, store):
        _insert_job("j3")
        wiki_ext._update_job("j3", stage="failed", progress=100, message="摄入失败：x", error="x")
        _insert_job("j4")
        wiki_ext._update_job("j4", stage="cancelled", message="已取消摄入")
        with wiki_ext._jobs_lock:
            wiki_ext._ingest_jobs.clear()
        assert wiki_ext.restore_terminal_wiki_jobs() == 2
        stages = {j["id"]: j["stage"] for j in wiki_ext.list_all_ingest_jobs()}
        assert stages == {"j3": "failed", "j4": "cancelled"}

    def test_restore_dedupes_with_queue_recovered(self, store):
        _insert_job("j5")
        wiki_ext._update_job("j5", stage="failed", message="摄入失败：x", error="x")
        # 模拟启动队列恢复已重建同 id 任务（重试入队场景）
        with wiki_ext._jobs_lock:
            wiki_ext._ingest_jobs.clear()
        _insert_job("j5", stage="queued")
        assert wiki_ext.restore_terminal_wiki_jobs() == 0
        assert len(wiki_ext.list_all_ingest_jobs()) == 1

    def test_terminal_upsert_keeps_single_record(self, store):
        _insert_job("j6")
        wiki_ext._update_job("j6", stage="failed", message="摄入失败：x", error="x")
        wiki_ext._update_job("j6", stage="queued", message="重试入队")
        wiki_ext._update_job("j6", stage="done", progress=100, message="摄入完成")
        hist = json.loads((store / "_ingest_jobs_history.json").read_text(encoding="utf-8"))
        assert len(hist) == 1
        assert hist[0]["stage"] == "done"


class TestSeedFromSources:
    def _write_source_page(self, store, name: str, source_file: str, updated: str):
        d = store / "wiki" / "sources"
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{name}.md").write_text(
            "---\n"
            "type: source\n"
            f"created: {updated}\n"
            f"updated: {updated}\n"
            "sources: []\n"
            "tags: []\n"
            "aliases: []\n"
            f"source_file: {source_file}\n"
            "---\n\n正文\n",
            encoding="utf-8",
        )

    def test_seed_restores_success_list(self, store):
        self._write_source_page(store, "s1", "raw/01-课件.pdf", "2026-12-01 10:00:00")
        self._write_source_page(store, "s2", "raw/02-课件.pdf", "2026-12-02 10:00:00")
        assert wiki_ext.restore_terminal_wiki_jobs() == 2
        jobs = wiki_ext.list_all_ingest_jobs()
        assert all(j["stage"] == "done" for j in jobs)
        assert jobs[0]["filename"] == "02-课件.pdf"  # 按 updated 倒序
        assert jobs[0]["extra"]["restored_from"] == "sources"
        # 种子落盘后二次重启不再重复种子
        with wiki_ext._jobs_lock:
            wiki_ext._ingest_jobs.clear()
        assert wiki_ext.restore_terminal_wiki_jobs() == 2

    def test_seed_skipped_when_history_exists(self, store):
        self._write_source_page(store, "s1", "raw/01-课件.pdf", "2026-12-01 10:00:00")
        (store / "_ingest_jobs_history.json").write_text("[]", encoding="utf-8")
        assert wiki_ext.restore_terminal_wiki_jobs() == 0

    def test_video_note_source_seeded(self, store):
        self._write_source_page(store, "n1", "视频笔记-第一章", "2026-12-01 10:00:00")
        assert wiki_ext.restore_terminal_wiki_jobs() == 1
        assert wiki_ext.list_all_ingest_jobs()[0]["filename"] == "视频笔记-第一章"
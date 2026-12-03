"""
逐源摄入台账测试：`services/wiki/ledger.build_ingest_ledger`。

覆盖：
- raw/ 课件无摄入证据时显示 not_ingested；
- sources/ 溯源页（source_file 回指）裁定为 done；
- 队列 raw_path 为绝对路径时仍能按文件名匹配到课件（历史死比较回归）；
- 失败队列 + 任务快照给出 failed 与失败原因；
- 课程归一化：KCSM / kcsm 同属根目录，其它课程队列不串味；
- 视频笔记队列（source_tags 含 video-note）单独成行。
"""
from __future__ import annotations

from pathlib import Path

import pytest

from app.services.wiki import ledger as wledger
from app.services.wiki import store as wstore


def _write_source_page(store: Path, slug: str, source_file: str, tags: str = "[]") -> None:
    paths = wstore.get_wiki_store(store, "kcsm")
    path = paths.sources_dir / f"{slug}.md"
    path.write_text(
        "---\n"
        "type: source\n"
        f"tags: {tags}\n"
        f"source_file: {source_file}\n"
        "---\n\n"
        f"# {slug}\n\n正文\n",
        encoding="utf-8",
    )


@pytest.fixture()
def paths(tmp_path: Path):
    return wstore.get_wiki_store(tmp_path / "store", "kcsm")


def test_courseware_without_evidence_is_not_ingested(paths):
    (paths.raw_dir / "a.pdf").write_bytes(b"%PDF-1.4")
    result = wledger.build_ingest_ledger(paths, "kcsm", [], [])
    assert result["items"] == [
        {
            "kind": "courseware",
            "name": "a.pdf",
            "course": "",
            "status": "not_ingested",
            "source_page": "",
            "error": "",
            "touched_pages": [],
            "updated": "",
            "skipped": False,
            "skip_reason": "",
        }
    ]


def test_source_page_marks_done(paths):
    (paths.raw_dir / "a.pdf").write_bytes(b"%PDF-1.4")
    _write_source_page(paths.store, "a", "raw/a.pdf")
    result = wledger.build_ingest_ledger(paths, "kcsm", [], [])
    item = result["items"][0]
    assert item["status"] == "done"
    assert item["source_page"] == "sources/a"


def test_absolute_raw_path_matches_queue(paths):
    """队列落盘的是绝对路径，台账必须按文件名匹配（回归旧版相对路径死比较）。"""
    raw = paths.raw_dir / "b.pdf"
    raw.write_bytes(b"%PDF-1.4")
    queue = [{"id": "q1", "course": "kcsm", "filename": "b.pdf", "raw_path": str(raw), "stage": "compiling"}]
    jobs = [{"id": "q1", "course": "kcsm", "stage": "compiling", "error": "", "touched_pages": [], "updated_at": "12:00:00"}]
    result = wledger.build_ingest_ledger(paths, "kcsm", queue, jobs)
    item = result["items"][0]
    assert item["status"] == "compiling"
    assert item["updated"] == "12:00:00"


def test_failed_queue_reports_error(paths):
    (paths.raw_dir / "c.pdf").write_bytes(b"%PDF-1.4")
    queue = [{"id": "q2", "course": "kcsm", "filename": "c.pdf", "raw_path": str(paths.raw_dir / "c.pdf"), "stage": "failed"}]
    jobs = [{"id": "q2", "course": "kcsm", "stage": "failed", "error": "LLM 超时", "touched_pages": [], "updated_at": "12:01:00"}]
    result = wledger.build_ingest_ledger(paths, "kcsm", queue, jobs)
    item = result["items"][0]
    assert item["status"] == "failed"
    assert item["error"] == "LLM 超时"


def test_course_normalization_and_isolation(paths):
    (paths.raw_dir / "a.pdf").write_bytes(b"%PDF-1.4")
    queue = [
        {"id": "q3", "course": "KCSM", "filename": "note-1", "stage": "queued", "source_tags": ["video-note"]},
        {"id": "q4", "course": "Other", "filename": "note-2", "stage": "queued", "source_tags": ["video-note"]},
    ]
    result = wledger.build_ingest_ledger(paths, "kcsm", queue, [])
    names = [i["name"] for i in result["items"]]
    assert "note-1" in names  # KCSM 与 kcsm 同属根目录
    assert "note-2" not in names  # 其它课程不串味
    note = next(i for i in result["items"] if i["name"] == "note-1")
    assert note["kind"] == "video-note"
    assert note["status"] == "queued"


def test_video_note_source_page_done(paths):
    _write_source_page(paths.store, "lesson-1", "", tags='["video-note"]')
    result = wledger.build_ingest_ledger(paths, "kcsm", [], [])
    assert len(result["items"]) == 1
    item = result["items"][0]
    assert item["kind"] == "video-note"
    assert item["status"] == "done"
    assert item["source_page"] == "sources/lesson-1"
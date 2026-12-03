"""
视频笔记台账 match_key 回配与终态可见性回归。

背景（线上取证）：视频笔记没有 raw 文件，溯源页 frontmatter `source_file`
按设计为空 → 台账 match_key 恒为空串 → 看板按「视频笔记-{章节}」精确对齐
失败，把「已入库」误报成「已生成未入库」；同时队列在终态即移除，失败的
入库任务若只查队列会在看板彻底消失。

覆盖：
- source_file 为空时按 slug 同源规则自摄入任务文件名回配 match_key；
- 「V0.13」被 Path.stem 剥掉「.13」的真实线上案例；
- unique_slug 冲突后缀 -2 仍可回配；
- 终态 failed 任务（不在队列）必须以 failed + 真因出现在台账；
- 溯源页存在但其后有更新的失败重试 → 以最新任务状态为准（不被历史成功掩盖）；
- 失败任务早于溯源页更新时间 → 仍裁定 done（旧失败不覆盖新成功）；
- 旧格式 source_file="raw/视频笔记-X" 归一为文件名。
"""
from __future__ import annotations

from pathlib import Path

import pytest

from app.services.wiki import ledger as wledger
from app.services.wiki import store as wstore
from app.services.wiki.slug import compute_slug

FILENAME = "视频笔记-02-软硬件环境选型-03-KFS需求评估工具-V0.13"
# 摄入时 slug 用 Path(filename).stem：「.13」被当扩展名剥掉
SLUG = compute_slug(Path(FILENAME).stem)


def _write_note_source(
    store: Path,
    slug: str,
    source_file: str = "",
    updated: str = "2026-12-01",
) -> None:
    paths = wstore.get_wiki_store(store, "kcsm")
    path = paths.sources_dir / f"{slug}.md"
    sf_line = f"source_file: {source_file}\n" if source_file else ""
    path.write_text(
        "---\n"
        "type: source\n"
        f"updated: {updated}\n"
        'tags: ["video-note", "tool"]\n'
        f"{sf_line}"
        "---\n\n"
        f"# {slug}\n\n正文\n",
        encoding="utf-8",
    )


def _job(stage: str, updated_at: str, error: str = "", jid: str = "j1") -> dict:
    return {
        "id": jid,
        "course": "kcsm",
        "filename": FILENAME,
        "stage": stage,
        "error": error,
        "touched_pages": [],
        "updated_at": updated_at,
    }


@pytest.fixture()
def paths(tmp_path: Path):
    return wstore.get_wiki_store(tmp_path / "store", "kcsm")


def test_slug_strips_dot_version():
    """线上真实案例：stem 剥掉「.13」，slug 尾是 -v0 而非 -v0-13。"""
    assert SLUG.endswith("-v0")
    assert wledger._note_slug_matches(SLUG, FILENAME)


def test_match_key_backfilled_from_job(paths):
    """source_file 为空的溯源页 + 历史 done 任务 → match_key 回配为文件名。"""
    _write_note_source(paths.store, SLUG)
    jobs = [_job("done", "2026-12-01 10:00:00")]
    result = wledger.build_ingest_ledger(paths, "kcsm", [], jobs)
    notes = [i for i in result["items"] if i["kind"] == "video-note"]
    assert len(notes) == 1
    assert notes[0]["match_key"] == FILENAME
    assert notes[0]["status"] == "done"
    assert notes[0]["source_page"] == f"sources/{SLUG}"


def test_match_key_backfill_collision_suffix(paths):
    """unique_slug 冲突追加 -2 后仍可回配。"""
    _write_note_source(paths.store, f"{SLUG}-2")
    jobs = [_job("done", "2026-12-01 10:00:00")]
    result = wledger.build_ingest_ledger(paths, "kcsm", [], jobs)
    notes = [i for i in result["items"] if i["kind"] == "video-note"]
    assert len(notes) == 1
    assert notes[0]["match_key"] == FILENAME


def test_terminal_failed_job_visible_without_queue(paths):
    """终态 failed 任务已从队列移除，仍必须以 failed + 真因出现在台账。"""
    jobs = [_job("failed", "2026-12-01 10:00:00", error="LLM 超时")]
    result = wledger.build_ingest_ledger(paths, "kcsm", [], jobs)
    notes = [i for i in result["items"] if i["kind"] == "video-note"]
    assert len(notes) == 1
    assert notes[0]["status"] == "failed"
    assert notes[0]["match_key"] == FILENAME
    assert notes[0]["error"] == "LLM 超时"


def test_newer_failed_retry_not_masked_by_source_page(paths):
    """溯源页存在但其后有更新的失败重试 → 以最新任务状态为准。"""
    _write_note_source(paths.store, SLUG, updated="2026-12-01")
    jobs = [_job("failed", "2026-12-02 09:00:00", error="模型限流")]
    result = wledger.build_ingest_ledger(paths, "kcsm", [], jobs)
    notes = [i for i in result["items"] if i["kind"] == "video-note"]
    assert len(notes) == 1
    assert notes[0]["status"] == "failed"
    assert notes[0]["error"] == "模型限流"
    assert notes[0]["match_key"] == FILENAME


def test_older_failed_job_does_not_override_newer_success(paths):
    """失败任务早于溯源页更新时间 → 仍裁定 done。"""
    _write_note_source(paths.store, SLUG, updated="2026-12-02")
    jobs = [_job("failed", "2026-12-01 09:00:00", error="旧失败")]
    result = wledger.build_ingest_ledger(paths, "kcsm", [], jobs)
    notes = [i for i in result["items"] if i["kind"] == "video-note"]
    assert len(notes) == 1
    assert notes[0]["status"] == "done"


def test_retry_latest_wins_single_row(paths):
    """同文件名多条重试记录只出一行，状态取最新。"""
    jobs = [
        _job("failed", "2026-12-01 09:00:00", error="旧失败", jid="j1"),
        _job("done", "2026-12-02 09:00:00", jid="j2"),
    ]
    result = wledger.build_ingest_ledger(paths, "kcsm", [], jobs)
    notes = [i for i in result["items"] if i["kind"] == "video-note"]
    assert len(notes) == 1
    assert notes[0]["status"] == "done"


def test_legacy_raw_prefixed_source_file_normalized(paths):
    """旧格式 source_file='raw/视频笔记-X' 归一为文件名。"""
    _write_note_source(paths.store, SLUG, source_file=f"raw/{FILENAME}")
    result = wledger.build_ingest_ledger(paths, "kcsm", [], [])
    notes = [i for i in result["items"] if i["kind"] == "video-note"]
    assert len(notes) == 1
    assert notes[0]["match_key"] == FILENAME
    assert notes[0]["status"] == "done"


def test_queue_item_not_duplicated_by_job_snapshot(paths):
    """队列里的进行中任务与其任务快照只出一行。"""
    queue = [{
        "id": "j1",
        "course": "kcsm",
        "filename": FILENAME,
        "stage": "compiling",
        "source_tags": ["video-note"],
    }]
    jobs = [_job("compiling", "2026-12-01 10:00:00")]
    result = wledger.build_ingest_ledger(paths, "kcsm", queue, jobs)
    notes = [i for i in result["items"] if i["kind"] == "video-note"]
    assert len(notes) == 1
    assert notes[0]["status"] == "compiling"
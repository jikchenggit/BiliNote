"""视频笔记重复生成判定（note_dedup service）单元测试。

覆盖：本地同名命中跳过（真实 raw_info 结构：path 为 .mp3 抽取产物）、
同 stem 异扩展名不误跳、旧结果 stem 退化兼容、非 SUCCESS 不复用、
B 站分 P 不一致不误跳、b23 短链不参与去重、youtube ID 命中。
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.services import note_dedup


@pytest.fixture()
def out_dir(tmp_path: Path, monkeypatch) -> Path:
    monkeypatch.setenv("NOTE_OUTPUT_DIR", str(tmp_path))
    return tmp_path


def _write_task(out_dir: Path, task_id: str, meta: dict, status: str = "SUCCESS") -> None:
    (out_dir / f"{task_id}.status.json").write_text(
        json.dumps({"status": status}), encoding="utf-8"
    )
    (out_dir / f"{task_id}.json").write_text(
        json.dumps({"markdown": "# note", "audio_meta": meta}), encoding="utf-8"
    )


def _stub_lookup(monkeypatch, mapping: dict) -> None:
    monkeypatch.setattr(
        note_dedup,
        "get_task_by_video",
        lambda vid, plat: mapping.get((vid, plat)),
    )


def test_local_same_filename_reused(out_dir, monkeypatch):
    # 真实结构：local_downloader 的 raw_info.path 是抽取后的 .mp3，
    # 原始上传文件名在 file_name / video_path
    _write_task(out_dir, "t1", {
        "title": "第一课",
        "raw_info": {
            "path": "/data/uploads/lesson1.mp3",
            "file_name": "lesson1.mp4",
            "video_path": "/data/uploads/lesson1.mp4",
        },
    })
    _stub_lookup(monkeypatch, {("lesson1", "local"): "t1"})
    reuse = note_dedup.find_reusable_note("/uploads/lesson1.mp4", "local")
    assert reuse is not None
    assert reuse["task_id"] == "t1"
    assert "已存在，已跳过" in reuse["reason"]


def test_local_same_stem_different_ext_not_reused(out_dir, monkeypatch):
    _write_task(out_dir, "t1", {
        "title": "第一课",
        "raw_info": {
            "path": "/data/uploads/lesson1.mp3",
            "file_name": "lesson1.mov",
            "video_path": "/data/uploads/lesson1.mov",
        },
    })
    _stub_lookup(monkeypatch, {("lesson1", "local"): "t1"})
    assert note_dedup.find_reusable_note("/uploads/lesson1.mp4", "local") is None


def test_local_legacy_result_stem_fallback_reused(out_dir, monkeypatch):
    # 旧结果只有抽取音频 path（.mp3），无原始文件名 → 退化为 stem 比较仍命中
    _write_task(out_dir, "t1", {"title": "第一课", "raw_info": {"path": "/data/uploads/lesson1.mp3"}})
    _stub_lookup(monkeypatch, {("lesson1", "local"): "t1"})
    reuse = note_dedup.find_reusable_note("/uploads/lesson1.mp4", "local")
    assert reuse is not None and reuse["task_id"] == "t1"


def test_local_legacy_result_stem_mismatch_not_reused(out_dir, monkeypatch):
    _write_task(out_dir, "t1", {"title": "第一课", "raw_info": {"path": "/data/uploads/other.mp3"}})
    _stub_lookup(monkeypatch, {("lesson1", "local"): "t1"})
    assert note_dedup.find_reusable_note("/uploads/lesson1.mp4", "local") is None


def test_non_success_status_not_reused(out_dir, monkeypatch):
    _write_task(
        out_dir,
        "t1",
        {"title": "第一课", "raw_info": {"path": "/data/uploads/lesson1.mp3", "file_name": "lesson1.mp4"}},
        status="FAILED",
    )
    _stub_lookup(monkeypatch, {("lesson1", "local"): "t1"})
    assert note_dedup.find_reusable_note("/uploads/lesson1.mp4", "local") is None


def test_missing_result_file_not_reused(out_dir, monkeypatch):
    (out_dir / "t1.status.json").write_text(json.dumps({"status": "SUCCESS"}), encoding="utf-8")
    _stub_lookup(monkeypatch, {("lesson1", "local"): "t1"})
    assert note_dedup.find_reusable_note("/uploads/lesson1.mp4", "local") is None


def test_bilibili_same_p_reused(out_dir, monkeypatch):
    _write_task(out_dir, "t2", {"title": "BV 课件", "raw_info": {"id": "BV1abc411b7Wa_p2"}})
    _stub_lookup(monkeypatch, {("BV1abc411b7Wa", "bilibili"): "t2"})
    url = "https://www.bilibili.com/video/BV1abc411b7Wa?p=2"
    reuse = note_dedup.find_reusable_note(url, "bilibili")
    assert reuse is not None and reuse["task_id"] == "t2"


def test_bilibili_different_p_not_reused(out_dir, monkeypatch):
    _write_task(out_dir, "t2", {"title": "BV 课件", "raw_info": {"id": "BV1abc411b7Wa_p2"}})
    _stub_lookup(monkeypatch, {("BV1abc411b7Wa", "bilibili"): "t2"})
    url = "https://www.bilibili.com/video/BV1abc411b7Wa?p=3"
    assert note_dedup.find_reusable_note(url, "bilibili") is None


def test_bilibili_no_p_submitted_but_candidate_p2_not_reused(out_dir, monkeypatch):
    _write_task(out_dir, "t2", {"title": "BV 课件", "raw_info": {"id": "BV1abc411b7Wa_p2"}})
    _stub_lookup(monkeypatch, {("BV1abc411b7Wa", "bilibili"): "t2"})
    url = "https://www.bilibili.com/video/BV1abc411b7Wa"
    assert note_dedup.find_reusable_note(url, "bilibili") is None


def test_b23_short_link_not_deduped():
    assert note_dedup.video_lookup_key("https://b23.tv/abc123", "bilibili") is None


def test_youtube_id_reused(out_dir, monkeypatch):
    _write_task(out_dir, "t3", {"title": "YT", "raw_info": {"id": "dQw4w9WgXcQ"}})
    _stub_lookup(monkeypatch, {("dQw4w9WgXcQ", "youtube"): "t3"})
    reuse = note_dedup.find_reusable_note("https://youtu.be/dQw4w9WgXcQ", "youtube")
    assert reuse is not None and reuse["task_id"] == "t3"


def test_unknown_video_no_key(monkeypatch):
    _stub_lookup(monkeypatch, {})
    assert note_dedup.find_reusable_note("https://example.com/watch", "youtube") is None
"""备份列表内容分类（contents 徽章）的单元测试：只读派生 + 坏包兜底 + 缓存行为。"""
from __future__ import annotations

import os
import zipfile
from pathlib import Path

import pytest

from app.services import backup_service


@pytest.fixture()
def backups_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("BACKUPS_DIR", str(tmp_path))
    return tmp_path


def _make_zip(bdir: Path, name: str, entries: dict[str, str]) -> Path:
    p = bdir / name
    with zipfile.ZipFile(p, "w", zipfile.ZIP_DEFLATED) as zf:
        for entry, content in entries.items():
            zf.writestr(entry, content)
    return p


def _name(scope: str, prefix: str = "knote") -> str:
    return f"{prefix}_backup_{scope}_20261206_120000_tc_abc123.zip"


CONFIG_ENTRIES = {"manifest.json": "{}", "config/providers.json": "{}", "db/config_db.json": "{}"}
COURSE_ENTRIES = {
    "manifest.json": "{}",
    "db/courses_db.json": "{}",
    "files/wiki_store/kcsm/index.md": "# wiki",
    "files/note_results/n1.md": "# note",
    "files/uploads/u1.pdf": "pdf",
    "files/screenshots/s1.png": "png",
}


class TestClassifyContents:
    def test_config_scope_only_config(self, backups_dir):
        _make_zip(backups_dir, _name("config"), CONFIG_ENTRIES)
        items = backup_service.list_saved_backups()
        assert len(items) == 1
        assert items[0]["contents"] == ["config"]
        assert items[0]["contents_inferred"] is False

    def test_courses_scope_real_entries(self, backups_dir):
        _make_zip(backups_dir, _name("courses"), COURSE_ENTRIES)
        items = backup_service.list_saved_backups()
        assert items[0]["contents"] == ["courses", "wiki", "notes", "uploads"]
        assert items[0]["contents_inferred"] is False

    def test_courses_without_wiki_files_no_wiki_badge(self, backups_dir):
        entries = {k: v for k, v in COURSE_ENTRIES.items() if not k.startswith("files/wiki_store/")}
        _make_zip(backups_dir, _name("courses"), entries)
        items = backup_service.list_saved_backups()
        assert "wiki" not in items[0]["contents"]
        assert items[0]["contents"] == ["courses", "notes", "uploads"]

    def test_all_scope_full_categories(self, backups_dir):
        entries = dict(CONFIG_ENTRIES)
        entries.update(COURSE_ENTRIES)
        entries["db/knote.db"] = "sqlite"
        _make_zip(backups_dir, _name("all"), entries)
        items = backup_service.list_saved_backups()
        assert items[0]["contents"] == ["config", "courses", "wiki", "notes", "uploads"]

    def test_legacy_prefix_no_manifest(self, backups_dir):
        entries = {k: v for k, v in COURSE_ENTRIES.items() if k != "manifest.json"}
        _make_zip(backups_dir, _name("courses", prefix="bilinote"), entries)
        items = backup_service.list_saved_backups()
        assert items[0]["contents"] == ["courses", "wiki", "notes", "uploads"]
        assert items[0]["contents_inferred"] is False

    def test_corrupt_zip_falls_back_to_scope(self, backups_dir):
        # 对齐 test_backup_delete 的假字节造包方式：坏包不得抛异常
        p = backups_dir / _name("all")
        p.write_bytes(b"PK\x03\x04fake-zip-content")
        items = backup_service.list_saved_backups()
        assert items[0]["contents"] == ["config", "courses", "wiki", "notes", "uploads"]
        assert items[0]["contents_inferred"] is True

    def test_corrupt_config_zip_fallback(self, backups_dir):
        p = backups_dir / _name("config")
        p.write_bytes(b"not-a-zip")
        items = backup_service.list_saved_backups()
        assert items[0]["contents"] == ["config"]
        assert items[0]["contents_inferred"] is True

    def test_existing_fields_unchanged(self, backups_dir):
        _make_zip(backups_dir, _name("config"), CONFIG_ENTRIES)
        item = backup_service.list_saved_backups()[0]
        assert item["filename"] == _name("config")
        assert item["scope"] == "config"
        assert item["job_id"] == "tc_abc123"
        assert item["download_url"] == "/api/admin/backup/download/tc_abc123"
        assert isinstance(item["size_bytes"], int)
        assert item["created_at"]


class TestContentsCache:
    def test_cache_hit_avoids_rescan(self, backups_dir, monkeypatch):
        _make_zip(backups_dir, _name("config"), CONFIG_ENTRIES)
        first = backup_service.list_saved_backups()

        def boom(*args, **kwargs):
            raise AssertionError("缓存命中时不应重新打开 zip")

        monkeypatch.setattr(backup_service.zipfile, "ZipFile", boom)
        second = backup_service.list_saved_backups()
        assert second[0]["contents"] == first[0]["contents"]

    def test_cache_invalidated_on_rewrite(self, backups_dir):
        p = _make_zip(backups_dir, _name("courses"), COURSE_ENTRIES)
        assert "wiki" in backup_service.list_saved_backups()[0]["contents"]
        # 原地替换为不含 wiki 的包，并强制 mtime 前移确保失效信号
        entries = {k: v for k, v in COURSE_ENTRIES.items() if not k.startswith("files/wiki_store/")}
        with zipfile.ZipFile(p, "w", zipfile.ZIP_DEFLATED) as zf:
            for entry, content in entries.items():
                zf.writestr(entry, content)
        st = p.stat()
        os.utime(p, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
        assert "wiki" not in backup_service.list_saved_backups()[0]["contents"]

    def test_directories_isolated(self, backups_dir, tmp_path, monkeypatch):
        same_name = _name("courses")
        _make_zip(backups_dir, same_name, COURSE_ENTRIES)
        assert "wiki" in backup_service.list_saved_backups()[0]["contents"]
        other = tmp_path / "other_backups"
        other.mkdir()
        monkeypatch.setenv("BACKUPS_DIR", str(other))
        entries = {k: v for k, v in COURSE_ENTRIES.items() if not k.startswith("files/wiki_store/")}
        _make_zip(other, same_name, entries)
        items = backup_service.list_saved_backups()
        assert "wiki" not in items[0]["contents"]

    def test_delete_evicts_cache(self, backups_dir):
        p = _make_zip(backups_dir, _name("config"), CONFIG_ENTRIES)
        backup_service.list_saved_backups()
        key = str(p.resolve())
        assert key in backup_service._contents_cache
        backup_service.delete_saved_backup(p.name)
        assert key not in backup_service._contents_cache

    def test_external_removal_pruned_on_list(self, backups_dir):
        p = _make_zip(backups_dir, _name("config"), CONFIG_ENTRIES)
        backup_service.list_saved_backups()
        key = str(p.resolve())
        assert key in backup_service._contents_cache
        p.unlink()
        backup_service.list_saved_backups()
        assert key not in backup_service._contents_cache
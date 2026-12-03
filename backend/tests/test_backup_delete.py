"""系统备份删除 + 重启时前端 dev 进程扫描的单元测试。"""
from __future__ import annotations

import os
from pathlib import Path

import pytest

from app.services import backup_service
from app.routers import backup as backup_router


@pytest.fixture()
def backups_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("BACKUPS_DIR", str(tmp_path))
    return tmp_path


def _make_backup(bdir: Path, name: str = "bilinote_backup_all_20261203_120000_tc_abc123.zip") -> Path:
    p = bdir / name
    p.write_bytes(b"PK\x03\x04fake-zip-content")
    return p


class TestDeleteSavedBackup:
    def test_delete_ok(self, backups_dir):
        p = _make_backup(backups_dir)
        size = p.stat().st_size
        result = backup_service.delete_saved_backup(p.name)
        assert result["filename"] == p.name
        assert result["size_bytes"] == size
        assert not p.exists()

    def test_delete_missing_raises(self, backups_dir):
        with pytest.raises(FileNotFoundError):
            backup_service.delete_saved_backup("bilinote_backup_all_20261203_120000_tc_none.zip")

    @pytest.mark.parametrize(
        "name",
        [
            "",
            "../evil.zip",
            "a/b.zip",
            "..\\evil.zip",
            "bilinote_kb_all_20261203.zip",
            "bilinote_backup_all.txt",
            "other.zip",
        ],
    )
    def test_invalid_names_rejected(self, backups_dir, name):
        with pytest.raises(ValueError):
            backup_service.delete_saved_backup(name)

    def test_kb_export_not_touchable(self, backups_dir):
        kb = backups_dir / "bilinote_kb_all_20261203_120000_tc_x.zip"
        kb.write_bytes(b"kb")
        with pytest.raises(ValueError):
            backup_service.delete_saved_backup(kb.name)
        assert kb.exists()

    def test_delete_only_target_file(self, backups_dir):
        keep = _make_backup(backups_dir, "bilinote_backup_config_20261203_120001_tc_keep.zip")
        target = _make_backup(backups_dir)
        backup_service.delete_saved_backup(target.name)
        assert keep.exists()
        assert not target.exists()


class TestScanFrontendDevProcs:
    """用假 /proc 目录树验证扫描口径：cwd 必须精确等于前端目录。"""

    def _build_proc(self, tmp_path, entries):
        proc = tmp_path / "proc"
        proc.mkdir()
        for pid, argv in entries.items():
            d = proc / pid
            d.mkdir()
            (d / "cmdline").write_bytes(b"\0".join(a.encode() for a in argv) + b"\0")
        return proc

    def _patch_readlink(self, monkeypatch, cwd_map, exe="/usr/bin/node"):
        real_readlink = os.readlink

        def fake(path):
            p = str(path)
            if p.endswith("cwd"):
                pid = Path(p).parent.name
                if pid in cwd_map:
                    return cwd_map[pid]
                raise OSError("permission denied")
            if p.endswith("exe"):
                return exe
            return real_readlink(path)

        proxy = _OsProxy(os, os.name)
        proxy.readlink = fake
        monkeypatch.setattr(backup_router, "os", proxy)

    def test_matches_vite_and_pnpm_dev_in_frontend_dir(self, tmp_path, monkeypatch):
        fe = tmp_path / "BillNote_frontend"
        fe.mkdir()
        proc = self._build_proc(
            tmp_path,
            {
                "100": ["node", "/usr/local/bin/pnpm", "dev"],
                "101": ["sh", "-c", "vite"],
                "102": ["node", str(fe / "node_modules/vite/bin/vite.js")],
                "200": ["node", "/other/project/vite/bin/vite.js"],
                "300": [".venv/bin/python", "main.py"],
                "self": ["ignored"],
            },
        )
        self._patch_readlink(
            monkeypatch,
            {"100": str(fe), "101": str(fe), "102": str(fe), "200": "/other/project", "300": str(fe)},
        )
        (proc / "100" / "environ").write_bytes(
            b"VITE_API_BASE_URL=http://192.168.10.166:8483\0PATH=/usr/bin\0"
        )
        procs = backup_router._scan_frontend_dev_procs(fe, proc)
        assert sorted(p["pid"] for p in procs) == [100, 101, 102]
        assert all(p["exe"] == "/usr/bin/node" for p in procs)
        root = next(p for p in procs if p["pid"] == 100)
        assert root["environ"]["VITE_API_BASE_URL"] == "http://192.168.10.166:8483"
        assert root["environ"]["PATH"] == "/usr/bin"

    def test_no_match_returns_empty(self, tmp_path, monkeypatch):
        fe = tmp_path / "BillNote_frontend"
        fe.mkdir()
        proc = self._build_proc(tmp_path, {"100": ["node", "/usr/local/bin/pnpm", "dev"]})
        self._patch_readlink(monkeypatch, {"100": "/other/project"})
        assert backup_router._scan_frontend_dev_procs(fe, proc) == []

    def test_missing_proc_root_returns_empty(self, tmp_path):
        fe = tmp_path / "BillNote_frontend"
        fe.mkdir()
        assert backup_router._scan_frontend_dev_procs(fe, tmp_path / "no_proc") == []


class _OsProxy:
    """只覆盖 backup 模块看到的 os.name，不污染全局 os（pathlib 依赖 os.name 选择 flavour）。"""

    def __init__(self, real_os, name):
        self._real = real_os
        self.name = name

    def __getattr__(self, item):
        return getattr(self._real, item)


class TestRestartFrontendDev:
    def test_windows_unsupported(self, monkeypatch):
        monkeypatch.setattr(backup_router, "os", _OsProxy(os, "nt"))
        result = backup_router._restart_frontend_dev()
        assert result["status"] == "unsupported"

    def test_static_deploy_not_detected(self, monkeypatch):
        monkeypatch.setattr(backup_router, "os", _OsProxy(os, "posix"))
        monkeypatch.setattr(backup_router, "_scan_frontend_dev_procs", lambda *a, **k: [])
        result = backup_router._restart_frontend_dev()
        assert result["status"] == "not_detected"
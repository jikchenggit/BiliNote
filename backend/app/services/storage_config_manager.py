import json
import os
from pathlib import Path
from typing import Dict, Any

from app.brand import default_database_url

CONFIG_FILE = Path("config/storage.json")

# Wiki 知识库范围：course = 按课程隔离（默认），global = 所有课程共享根库
WIKI_SCOPES = ("course", "global")


def _dir_stats(path: Path) -> Dict[str, Any]:
    resolved = path.resolve()
    exists = resolved.exists()
    file_count = 0
    total_bytes = 0
    if exists and resolved.is_dir():
        try:
            for item in resolved.rglob("*"):
                if item.is_file():
                    file_count += 1
                    try:
                        total_bytes += item.stat().st_size
                    except OSError:
                        pass
        except OSError:
            pass
    return {
        "configured": str(path),
        "resolved": str(resolved),
        "exists": exists,
        "file_count": file_count,
        "size_mb": round(total_bytes / (1024 * 1024), 2),
    }


class StorageConfigManager:
    """统一管理视频、笔记、Wiki 知识库与截图的本地存储目录配置。"""

    def __init__(self, config_file: Path = CONFIG_FILE):
        self.config_file = config_file

    def _defaults(self) -> Dict[str, str]:
        return {
            "uploads_dir": os.getenv("UPLOADS_DIR", "uploads"),
            "note_output_dir": os.getenv("NOTE_OUTPUT_DIR", "note_results"),
            "wiki_store_dir": os.getenv("WIKI_STORE_DIR", "./data/wiki_store"),
            "screenshots_dir": os.getenv("OUT_DIR", "./static/screenshots"),
            "wiki_scope": "course",
        }

    def get_raw_config(self) -> Dict[str, str]:
        cfg = self._defaults()
        if self.config_file.exists():
            try:
                saved = json.loads(self.config_file.read_text(encoding="utf-8"))
                for key in cfg:
                    val = saved.get(key)
                    if isinstance(val, str) and val.strip():
                        cfg[key] = val.strip()
            except Exception:
                pass
        if cfg.get("wiki_scope") not in WIKI_SCOPES:
            cfg["wiki_scope"] = "course"
        return cfg

    def get_status(self) -> Dict[str, Any]:
        cfg = self.get_raw_config()
        db_url = os.getenv("DATABASE_URL") or default_database_url()
        db_path = db_url.replace("sqlite:///", "")
        db_resolved = Path(db_path).resolve()
        return {
            "uploads_dir": _dir_stats(Path(cfg["uploads_dir"])),
            "note_output_dir": _dir_stats(Path(cfg["note_output_dir"])),
            "wiki_store_dir": _dir_stats(Path(cfg["wiki_store_dir"])),
            "screenshots_dir": _dir_stats(Path(cfg["screenshots_dir"])),
            "database_path": str(db_resolved),
            "working_dir": str(Path.cwd().resolve()),
            "wiki_scope": cfg["wiki_scope"],
        }

    def update_config(self, updates: Dict[str, str]) -> Dict[str, Any]:
        cfg = self.get_raw_config()
        for key in ("uploads_dir", "note_output_dir", "wiki_store_dir", "screenshots_dir"):
            if key in updates and isinstance(updates[key], str) and updates[key].strip():
                target = Path(updates[key].strip())
                target.mkdir(parents=True, exist_ok=True)
                cfg[key] = updates[key].strip()

        if "wiki_scope" in updates:
            scope = updates["wiki_scope"]
            if not isinstance(scope, str) or scope.strip() not in WIKI_SCOPES:
                raise ValueError(f"wiki_scope 仅支持 {'/'.join(WIKI_SCOPES)}")
            cfg["wiki_scope"] = scope.strip()

        self.config_file.parent.mkdir(parents=True, exist_ok=True)
        self.config_file.write_text(
            json.dumps(cfg, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

        # 同步到当前进程环境变量（Wiki 目录立即生效；uploads/static 挂载点重启后端后切换）
        os.environ["UPLOADS_DIR"] = cfg["uploads_dir"]
        os.environ["NOTE_OUTPUT_DIR"] = cfg["note_output_dir"]
        os.environ["WIKI_STORE_DIR"] = cfg["wiki_store_dir"]
        os.environ["OUT_DIR"] = cfg["screenshots_dir"]

        return self.get_status()


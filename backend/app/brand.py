"""Knote 品牌单源（后端）。

所有默认 DB 文件名 / 环境变量名统一从这里取：
- 环境变量双读：先 ``KNOTE_*``，回退旧名 ``BILINOTE_*``（清理期移除回退）。
- DB 路径解析：显式 ``DATABASE_URL`` > ``knote.db`` 存在 > ``bili_note.db`` 回退 > 默认 ``knote.db``。
"""
import os
from pathlib import Path

APP_NAME = "Knote"
DB_FILENAME = "knote.db"
LEGACY_DB_FILENAME = "bili_note.db"


def env(name: str, default=None):
    """读 KNOTE_<name>，缺失回退 BILINOTE_<name>，再缺失用 default。"""
    val = os.getenv(f"KNOTE_{name}")
    if val is None:
        val = os.getenv(f"BILINOTE_{name}")
    return default if val is None else val


def explicit_database_url():
    """显式配置的 DATABASE_URL（未配置返回 None）。"""
    return os.getenv("DATABASE_URL")


def resolve_sqlite_path(base_dir) -> Path:
    """原生 sqlite3 连接用的 DB 文件路径（与 engine 同口径）。

    显式 DATABASE_URL 指向 sqlite 时取其文件部分；否则按
    knote.db 存在 > bili_note.db 回退 > 默认 knote.db 裁定。
    """
    base = Path(base_dir)
    url = explicit_database_url()
    if url:
        if url.startswith("sqlite:///"):
            return Path(url[len("sqlite:///"):])
        return base / DB_FILENAME
    if (base / DB_FILENAME).exists():
        return base / DB_FILENAME
    if (base / LEGACY_DB_FILENAME).exists():
        return base / LEGACY_DB_FILENAME
    return base / DB_FILENAME


def default_database_url() -> str:
    """SQLAlchemy 用的 URL：显式配置优先，否则默认新文件名。"""
    return explicit_database_url() or f"sqlite:///{DB_FILENAME}"
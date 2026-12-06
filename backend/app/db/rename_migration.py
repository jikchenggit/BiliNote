"""启动期幂等 DB 改名迁移：bili_note.db -> knote.db（硬链接，同 inode）。

- 仅 sqlite 场景；目标已存在直接返回（幂等）。
- 旧库存在时先 ``PRAGMA wal_checkpoint(TRUNCATE)`` 合并 WAL，再 ``os.link``
  建立新目录项：回滚旧代码读旧名零丢失，清理期 unlink 旧名不丢数据。
- 显式 DATABASE_URL 指向 sqlite 时以该路径为目标（Docker 数据卷升级同适用）；
  目标为旧名或不存在旧库时不做任何事。
"""
import logging
import os
import sqlite3
from pathlib import Path

from app.brand import DB_FILENAME, LEGACY_DB_FILENAME, explicit_database_url

logger = logging.getLogger(__name__)


def _target_path() -> Path:
    url = explicit_database_url()
    if url:
        if url.startswith("sqlite:///"):
            return Path(url[len("sqlite:///"):])
        return Path(DB_FILENAME)  # 非 sqlite 后端：不迁移
    return Path(DB_FILENAME)


def ensure_renamed() -> None:
    target = _target_path()
    if target.name != DB_FILENAME:
        return  # 显式指向旧名/自定义名：尊重配置，不迁移
    if target.exists():
        return
    legacy = target.with_name(LEGACY_DB_FILENAME)
    if not legacy.exists():
        return
    try:
        conn = sqlite3.connect(str(legacy))
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        finally:
            conn.close()
        os.link(str(legacy), str(target))
        logger.info("DB rename migration: %s -> %s (hardlink)", legacy, target)
    except OSError as e:
        # 跨文件系统 etc.：退化为拷贝会破坏回滚零丢失语义，显式报错让用户介入
        raise RuntimeError(f"DB 改名迁移失败（{legacy} -> {target}）：{e}") from e
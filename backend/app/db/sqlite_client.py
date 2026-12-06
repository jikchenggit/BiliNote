import sqlite3
from pathlib import Path

from app.brand import resolve_sqlite_path


def get_connection():
    # 与 engine 同口径：显式 DATABASE_URL > knote.db > bili_note.db 回退
    return sqlite3.connect(str(resolve_sqlite_path(Path.cwd())))
"""
按登录用户持久化的「客户端课程状态」云同步（服务层）。

课程树 / 课程归属 / N:M 绑定原本只存在浏览器 origin 隔离的本地存储
（courseStore localStorage + taskStore IndexedDB），换反代域名 / 换设备 /
换浏览器即为空。这里把「课程域 + 章节元数据」按用户落盘到与 auth 同库的
sqlite，前端登录时水合、变更时防抖推送。

笔记正文 / 转写**不**进同步 payload：服务器 note_results 为唯一权威，
水合后的 SUCCESS 章节由前端经 GET /api/note/task_status/{id} 按需回源。
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from typing import Any, Optional

# 单用户状态上限 2MB（课程域 + 章节元数据，不含笔记正文），超限路由 400
MAX_STATE_BYTES = 2 * 1024 * 1024


def _conn() -> sqlite3.Connection:
    # 延迟导入：复用 auth 同库连接，避免服务层 import 期拉起 auth→wiki_ext 重链
    from app.routers.auth_comments import _conn as auth_conn

    return auth_conn()


def _ensure_table(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS user_client_state (
            user_id INTEGER PRIMARY KEY,
            state_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """
    )


def _now() -> str:
    # 微秒级：乐观冲突靠 updated_at 变化判定，秒级精度会让同秒内两次写入
    # 时间戳相同而误判「base 匹配」放过 stale 推送
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def get_state(user_id: int) -> tuple[Optional[dict[str, Any]], Optional[str]]:
    """回读当前用户状态；无记录或损坏内容一律返回 (None, None)。"""
    conn = _conn()
    try:
        _ensure_table(conn)
        row = conn.execute(
            "SELECT state_json, updated_at FROM user_client_state WHERE user_id = ?",
            (user_id,),
        ).fetchone()
    finally:
        conn.close()
    if not row:
        return None, None
    try:
        state = json.loads(row["state_json"])
    except Exception:
        return None, None
    if not isinstance(state, dict):
        return None, None
    return state, row["updated_at"]


def put_state(
    user_id: int,
    state: dict[str, Any],
    base_updated_at: Optional[str],
) -> tuple[str, Optional[dict[str, Any]]]:
    """Upsert 用户状态。

    返回 (updated_at, conflict_server_state)：
    - 成功：(新 updated_at, None)
    - 乐观冲突（服务器已有记录且 base 与其 updated_at 不一致）：
      (服务器 updated_at, 服务器当前 state)，路由据此回 409 供前端合并重试。
    """
    if not isinstance(state, dict):
        raise ValueError("state 必须为对象")
    blob = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
    if len(blob.encode("utf-8")) > MAX_STATE_BYTES:
        raise ValueError("客户端状态超过 2MB 上限，请清理暂存或绑定后重试")

    conn = _conn()
    try:
        _ensure_table(conn)
        row = conn.execute(
            "SELECT state_json, updated_at FROM user_client_state WHERE user_id = ?",
            (user_id,),
        ).fetchone()
        server_updated = row["updated_at"] if row else None
        if server_updated is not None and base_updated_at != server_updated:
            try:
                conflict = json.loads(row["state_json"])
            except Exception:
                conflict = None
            if isinstance(conflict, dict):
                return server_updated, conflict
            # 服务器内容损坏：视为无冲突，允许覆盖修复
        updated = _now()
        conn.execute(
            """
            INSERT INTO user_client_state (user_id, state_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
                state_json = excluded.state_json,
                updated_at = excluded.updated_at
            """,
            (user_id, blob, updated),
        )
        conn.commit()
    finally:
        conn.close()
    return updated, None
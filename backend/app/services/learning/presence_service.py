"""学员实时在线状态追踪服务（轻量内存心跳 + 管理员在线看板查询）。"""
from __future__ import annotations

import threading
import time
from datetime import datetime
from typing import Any

from sqlalchemy import text

from app.db.engine import get_db

ONLINE_THRESHOLD_SECONDS = 90

_lock = threading.Lock()
_presence: dict[int, dict[str, Any]] = {}


def record_heartbeat(
    *,
    user: dict[str, Any],
    course: str = "",
    chapter: str = "",
    activity: str = "active",
) -> dict[str, Any]:
    uid = int(user["id"])
    now_ts = time.time()
    now_iso = datetime.utcnow().isoformat()
    entry = {
        "user_id": uid,
        "name": str(user.get("name") or user.get("email") or f"用户{uid}"),
        "email": str(user.get("email") or ""),
        "role": str(user.get("role") or "student"),
        "avatar": str(user.get("avatar") or ""),
        "course": (course or "").strip()[:128],
        "chapter": (chapter or "").strip()[:256],
        "activity": (activity or "active").strip()[:32],
        "last_seen_ts": now_ts,
        "last_seen_at": now_iso,
    }
    with _lock:
        _presence[uid] = entry
    return {"ok": True, "server_time": now_iso}


def mark_offline(*, user_id: int) -> None:
    with _lock:
        _presence.pop(int(user_id), None)


def reset_presence() -> None:
    with _lock:
        _presence.clear()


def list_online_users(threshold_seconds: int = ONLINE_THRESHOLD_SECONDS) -> dict[str, Any]:
    now_ts = time.time()
    with _lock:
        snapshot = {uid: dict(data) for uid, data in _presence.items()}

    users_map: dict[int, dict[str, Any]] = {}
    db = next(get_db())
    try:
        rows = db.execute(
            text(
                "SELECT id, name, email, role, avatar FROM auth_users WHERE enabled = 1"
            )
        ).fetchall()
        for r in rows:
            uid = int(r[0])
            users_map[uid] = {
                "user_id": uid,
                "name": r[1] or r[2] or f"用户{uid}",
                "email": r[2] or "",
                "role": r[3] or "student",
                "avatar": r[4] or "",
            }
    except Exception:
        pass
    finally:
        db.close()

    # 合并在内存里存在但 DB 暂未查到的记录（如测试桩）
    for uid, rec in snapshot.items():
        if uid not in users_map:
            users_map[uid] = {
                "user_id": uid,
                "name": rec["name"],
                "email": rec["email"],
                "role": rec["role"],
                "avatar": rec["avatar"],
            }

    items: list[dict[str, Any]] = []
    online_count = 0
    for uid, base in users_map.items():
        rec = snapshot.get(uid)
        last_ts = float(rec["last_seen_ts"]) if rec else 0.0
        idle_sec = int(max(0.0, now_ts - last_ts)) if last_ts > 0 else None
        is_online = bool(last_ts > 0 and (now_ts - last_ts) <= threshold_seconds)
        if is_online:
            online_count += 1
        items.append(
            {
                **base,
                "online": is_online,
                "last_seen_at": rec["last_seen_at"] if rec else None,
                "idle_seconds": idle_sec,
                "course": rec["course"] if rec else "",
                "chapter": rec["chapter"] if rec else "",
                "activity": rec["activity"] if rec else "offline",
                "_sort_ts": last_ts,
            }
        )

    items.sort(key=lambda x: (1 if x["online"] else 0, x["_sort_ts"]), reverse=True)
    for it in items:
        it.pop("_sort_ts", None)

    return {
        "online_count": online_count,
        "total_users": len(items),
        "threshold_seconds": threshold_seconds,
        "items": items,
    }

"""
原子写 / 容错读 JSON。

为什么需要单独一层：
- 任务状态文件会被「后台线程写」与「前端轮询读」同时访问。原地 `open('w')`
  会有一瞬间文件为空，轮询接口直接 `JSONDecodeError`；
- Windows 上 `os.replace` 在目标被其它句柄占用时会抛 `PermissionError`，
  多线程同时写同一任务需要按路径串行 + 少量重试；
- 临时文件名必须唯一，固定 `.tmp` 会让两个写者互相抢文件。
"""
from __future__ import annotations

import json
import os
import threading
import time
import uuid
import weakref
from typing import Any


class _WeakLock:
    """可弱引用的锁包装，随调用方离开作用域自动从 _locks 中回收。"""

    __slots__ = ("lock", "__weakref__")

    def __init__(self) -> None:
        self.lock = threading.Lock()


_locks_guard = threading.Lock()
_locks: weakref.WeakValueDictionary[str, _WeakLock] = weakref.WeakValueDictionary()

_REPLACE_RETRIES = 5
_REPLACE_RETRY_DELAY = 0.01


def _lock_for(path: str) -> _WeakLock:
    key = os.path.normcase(os.path.abspath(path))
    with _locks_guard:
        holder = _locks.get(key)
        if holder is None:
            holder = _WeakLock()
            _locks[key] = holder
        return holder


def write_json_atomic(path: str, payload: Any) -> None:
    """
    原子写入 JSON：同进程内按路径串行，唯一临时文件，最后 `os.replace` 替换。

    任何异常都会向上抛给调用方决定如何处理，但临时文件一定被清理。
    """
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, exist_ok=True)
    tmp = f"{path}.{uuid.uuid4().hex}.tmp"

    lock_holder = _lock_for(path)
    with lock_holder.lock:
        try:
            with open(tmp, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, ensure_ascii=False, indent=2)
                handle.flush()
                os.fsync(handle.fileno())

            last_error: Exception | None = None
            for _ in range(_REPLACE_RETRIES):
                try:
                    os.replace(tmp, path)
                    last_error = None
                    break
                except PermissionError as exc:  # Windows: 目标被占用
                    last_error = exc
                    time.sleep(_REPLACE_RETRY_DELAY)
            if last_error is not None:
                raise last_error
        finally:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass


def read_json_safe(path: str) -> Any:
    """读 JSON；文件不存在 / 内容损坏 / 正在写时返回 None，不抛异常。"""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None

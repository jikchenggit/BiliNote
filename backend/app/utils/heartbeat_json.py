"""慢 LLM 请求的心跳保活响应（反代空闲超时防截断）。

Lucky 等反向代理对响应侧存在空闲读超时（约 60s）：LLM 往返期间后端一个字节
都不吐时，代理会截断连接并回 HTML 错误页，前端 res.json() 抛
"Unexpected token '<'"。实证请求侧无此超时（80s chunked 慢上传可透传），
因此只要响应期间持续有字节流动即可保活。

策略：业务调用放进工作线程，先等 FIRST_WAIT_SECONDS 秒——
- 窗口内拿到结果 → 返回普通 JSONResponse（错误状态码语义不变）；
- 仍未完成 → 转 chunked 流式，每 HEARTBEAT_INTERVAL_SECONDS 秒发一个
  空白字符心跳，最后输出 JSON 正文。前导空白不影响 JSON.parse / res.json()。

注意：
- 流式一旦开始，状态码锁定 200，业务错误改由正文 detail 字段承载，
  前端需在 res.ok 时也检查 data.detail（ChatPanel / FrameCropOverlay 已适配）。
- 该响应必须绕过 SelectiveGZipMiddleware（它全量缓冲 body 会吞掉心跳），
  见 main.py 的 _GZIP_BYPASS_PREFIXES。
"""

import json
import queue
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any, Callable

from fastapi import HTTPException
from fastapi.responses import JSONResponse, StreamingResponse

from app.utils.logger import get_logger

logger = get_logger(__name__)

FIRST_WAIT_SECONDS = 8.0
HEARTBEAT_INTERVAL_SECONDS = 10.0

_executor = ThreadPoolExecutor(max_workers=8, thread_name_prefix="ai-heartbeat")


def _error_payload(exc: Exception) -> tuple[int, dict]:
    if isinstance(exc, HTTPException):
        return exc.status_code, {"detail": exc.detail}
    return 500, {"detail": str(exc) or exc.__class__.__name__}


def run_json_with_heartbeat(fn: Callable[[], Any]):
    """执行 fn（返回可 JSON 序列化 dict），慢调用自动转心跳流式响应。"""
    fut = _executor.submit(fn)
    try:
        return JSONResponse(fut.result(timeout=FIRST_WAIT_SECONDS))
    except FutureTimeout:
        pass
    except Exception as exc:
        status, payload = _error_payload(exc)
        logger.warning("AI 请求快速失败：%s", exc)
        return JSONResponse(payload, status_code=status)

    def _stream():
        payload: dict = {}
        while True:
            try:
                payload = fut.result(timeout=HEARTBEAT_INTERVAL_SECONDS)
                break
            except FutureTimeout:
                yield b" "
            except Exception as exc:
                logger.warning("AI 请求流式期间失败：%s", exc)
                _, payload = _error_payload(exc)
                break
        yield json.dumps(payload, ensure_ascii=False).encode("utf-8")

    return StreamingResponse(_stream(), media_type="application/json")


def stream_events_with_heartbeat(worker: Callable[[Callable[[dict], None]], None]):
    """NDJSON 事件流响应：worker(push) 在工作线程执行，push(event) 逐条下发。

    空闲超过 HEARTBEAT_INTERVAL_SECONDS 时发空白心跳保活（前端按行解析，
    空白行直接跳过）；worker 抛异常时以 {"type": "error", "detail": ...} 收尾。
    同样必须绕过 SelectiveGZipMiddleware（前缀 /api/ext/wiki/query 已覆盖）。
    """
    q: queue.Queue = queue.Queue()

    def _run():
        try:
            worker(q.put)
        except Exception as exc:
            logger.warning("AI 流式请求失败：%s", exc)
            _, payload = _error_payload(exc)
            q.put({"type": "error", **payload})
        finally:
            q.put(None)

    _executor.submit(_run)

    def _gen():
        while True:
            try:
                ev = q.get(timeout=HEARTBEAT_INTERVAL_SECONDS)
            except queue.Empty:
                yield b" "
                continue
            if ev is None:
                break
            yield (json.dumps(ev, ensure_ascii=False) + "\n").encode("utf-8")

    return StreamingResponse(_gen(), media_type="application/x-ndjson")
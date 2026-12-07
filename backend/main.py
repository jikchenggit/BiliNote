import gzip
import io
import os
from app.brand import env as brand_env
import sys
import threading
import time
from contextlib import asynccontextmanager


def _ensure_live_stdio() -> None:
    """标准 I/O 存活探针（必须在导入 app 模块之前执行）。

    进程若从临时终端（SSH 会话 / 本地 shell）拉起且该终端随后关闭，
    stdout/stderr 会指向 deleted pty：任何裸 print / 控制台日志写入都会抛
    OSError [Errno 5] Input/output error，再被接口 except 透传成前端 toast
    （表现为「刷新页面报 Errno 5」）。这里用零字节写探针检测死流，
    并把它们重定向到 logs/server.out，使所有 print 链路不再炸。
    """
    dead: list[str] = []
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name, None)
        if stream is None:
            continue
        try:
            fd = stream.fileno()
        except (OSError, ValueError, AttributeError):
            continue  # pytest 捕获流等无 fd 场景保持原样
        try:
            os.write(fd, b"")
        except OSError:
            dead.append(name)
    if not dead:
        return
    log_dir = brand_env("LOG_DIR", "logs")
    try:
        os.makedirs(log_dir, exist_ok=True)
        target = open(os.path.join(log_dir, "server.out"), "a", encoding="utf-8", buffering=1)
    except OSError:
        target = open(os.devnull, "w", encoding="utf-8")
    for name in dead:
        setattr(sys, name, target)


_ensure_live_stdio()

import uvicorn
from fastapi import FastAPI
from starlette.datastructures import Headers, MutableHeaders
from starlette.middleware.cors import CORSMiddleware
from starlette.staticfiles import StaticFiles
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from dotenv import load_dotenv

from app.db.init_db import init_db
from app.db.provider_dao import seed_default_providers
from app.exceptions.exception_handlers import register_exception_handlers
# from app.db.model_dao import init_model_table
# from app.db.provider_dao import init_provider_table
from app.utils.logger import get_logger
from app.utils.boot_info import BOOT_ID
from app import create_app
from app.services.transcriber_config_manager import TranscriberConfigManager
from events import register_handler
from ffmpeg_helper import ensure_ffmpeg_or_raise

logger = get_logger(__name__)
load_dotenv()

# 读取 .env 及 config/storage.json 中的路径
from app.services.storage_config_manager import StorageConfigManager

_storage_cfg = StorageConfigManager().get_raw_config()
os.environ.setdefault("NOTE_OUTPUT_DIR", _storage_cfg["note_output_dir"])
os.environ.setdefault("OUT_DIR", _storage_cfg["screenshots_dir"])
os.environ.setdefault("WIKI_STORE_DIR", _storage_cfg["wiki_store_dir"])

static_path = os.getenv('STATIC', '/static')
out_dir = _storage_cfg["screenshots_dir"]

# 自动创建本地目录（static、screenshots 和 uploads）
static_dir = "static"
uploads_dir = _storage_cfg["uploads_dir"]
if not os.path.exists(static_dir):
    os.makedirs(static_dir)
if not os.path.exists(uploads_dir):
    os.makedirs(uploads_dir)

if not os.path.exists(out_dir):
    os.makedirs(out_dir)

@asynccontextmanager
async def lifespan(app: FastAPI):
    # 启动序列拆成 5 步、每步独立日志 + 异常时打明确的 [startup N/5 FAILED] 标记。
    # 目的：用户 docker logs 一眼能看出后端死在哪一步，避免「容器一直重启但看不出原因」。
    try:
        logger.info("[startup 1/5] register_handler() — 注册事件处理器")
        register_handler()

        logger.info("[startup 2/5] init_db() — 初始化 SQLite 数据库")
        init_db()

        logger.info("[startup 3/5] TranscriberConfigManager — 读取转写器配置")
        # 转写器不再在启动时强制初始化，而是在首次生成笔记时按需创建。
        # 如果配置了不可用的类型（如 mlx-whisper 未安装），会在使用时报错而非静默回退。
        _cfg = TranscriberConfigManager().get_config()
        logger.info(
            f"           当前转写器: type={_cfg['transcriber_type']}, "
            f"model_size={_cfg['whisper_model_size']}"
        )

        logger.info("[startup 4/5] seed_default_providers() — 初始化默认 LLM 供应商")
        seed_default_providers()

        # 把已配置的代理 export 到环境变量，让 huggingface_hub（whisper 模型下载）
        # 也能走代理——含转写时的按需下载（issue #417）。
        from app.services.proxy_config_manager import ProxyConfigManager
        _proxy = ProxyConfigManager().apply_to_env()
        if _proxy:
            logger.info(f"           已应用全局代理到环境变量: {_proxy}")

        # 崩溃/Ctrl-C 后启动自动断点恢复
        if brand_env("DISABLE_AUTO_RECOVERY") != "1":
            try:
                from app.routers.note import recover_unfinished_video_tasks
                from app.routers.wiki_ext import recover_unfinished_wiki_jobs
                v_cnt = recover_unfinished_video_tasks()
                w_cnt = recover_unfinished_wiki_jobs()
                if v_cnt or w_cnt:
                    logger.info(f"[startup] 已自动恢复未完成任务: 视频={v_cnt}, 课件Wiki={w_cnt}")
            except Exception as rec_exc:
                logger.warning(f"[startup] 自动恢复未完成任务时出现异常（已忽略）: {rec_exc}")

        # 终态摄入任务历史恢复（成功/失败/取消列表重启不丢；首次自溯源页补齐）
        try:
            from app.routers.wiki_ext import restore_terminal_wiki_jobs
            h_cnt = restore_terminal_wiki_jobs()
            if h_cnt:
                logger.info(f"[startup] 已恢复 Wiki 摄入历史终态任务: {h_cnt}")
        except Exception as hist_exc:
            logger.warning(f"[startup] 恢复 Wiki 摄入历史终态任务时出现异常（已忽略）: {hist_exc}")

        logger.info(f"[startup 5/5] 启动完成，等待请求 (boot_id={BOOT_ID})")
    except Exception:
        logger.exception("[startup FAILED] 后端启动期异常，详见堆栈；容器会退出并由 restart 策略决定是否重试")
        raise

    yield

    _shutdown_gracefully()


def _shutdown_gracefully() -> None:
    """Ctrl-C (SIGINT) / SIGTERM 优雅停机：保存断点 → 取消排队任务 → 看门狗兜底强杀。

    为什么需要看门狗：视频下载 / Whisper 转写跑在线程池里，Python 无法从外部打断线程；
    解释器退出时会 `join` 这些非守护线程，于是「按了 Ctrl-C 但进程还在跑十分钟」。
    这里给一段可配置的宽限期（默认 3s），到点直接 `os._exit`，保证终端和容器都能立刻停下来；
    真正的续跑交给重启后的 `recover_unfinished_*`。
    """
    try:
        from app.routers.note import mark_interrupted_video_tasks_on_shutdown
        from app.routers.wiki_ext import mark_interrupted_wiki_jobs_on_shutdown
        v_saved = mark_interrupted_video_tasks_on_shutdown()
        w_saved = mark_interrupted_wiki_jobs_on_shutdown()
        if v_saved or w_saved:
            logger.info(f"[shutdown] 已保存中断任务断点: 视频={v_saved}, 课件Wiki={w_saved}")
    except Exception as sd_exc:
        logger.warning(f"[shutdown] 保存中断任务断点失败: {sd_exc}")

    try:
        from app.services.task_serial_executor import task_serial_executor
        from app.routers.wiki_ext import shutdown_wiki_ingest_executor
        task_serial_executor.shutdown(wait=False, cancel_futures=True)
        shutdown_wiki_ingest_executor()
    except Exception as ex_exc:
        logger.warning(f"[shutdown] 关闭后台线程池失败: {ex_exc}")

    try:
        grace = float(str(brand_env("SHUTDOWN_GRACE_SECONDS", "3")).split("#", 1)[0].strip() or 3)
    except ValueError:
        grace = 3.0

    def _watchdog() -> None:
        time.sleep(max(0.5, grace))
        logger.warning("[shutdown] 后台任务仍未退出，强制结束进程（断点已落盘，重启后自动恢复）")
        os._exit(0)

    threading.Thread(target=_watchdog, name="shutdown-watchdog", daemon=True).start()


app = create_app(lifespan=lifespan)

# 允许的源：本地 web 端 + Tauri 桌面端 + 浏览器扩展（chrome/edge/firefox）
# 用 regex 是因为 chrome-extension://<id> 的 id 在每次开发版加载时不固定
# Tauri 2 不同平台 webview origin 不一样，必须全列：
#   - macOS:   tauri://localhost  （自定义协议）
#   - Windows: https://tauri.localhost  （Edge WebView2）
#   - Linux:   http://tauri.localhost   （WebKitGTK）
# 漏掉哪个都会导致桌面端 fetch 返回 200 但 browser 因为 CORS 拒绝读响应，
# 表现为前端「连不上后端」但后端日志一片 200 OK。
CORS_ORIGIN_REGEX = (
    r"^chrome-extension://[a-z]+$"
    r"|^moz-extension://.+$"
    r"|^http://(localhost|127\.0\.0\.1)(:\d+)?$"
    r"|^tauri://localhost$"
    r"|^https?://tauri\.localhost$"
)

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=CORS_ORIGIN_REGEX,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
_GZIP_BYPASS_PREFIXES = (
    "/api/ext/wiki/raw/",
    "/uploads/",
    "/api/admin/backup/download/",
    "/api/admin/kb/download/",
    # AI 问答/框选提问的心跳流式响应（heartbeat_json）：全量缓冲会吞掉保活字节，
    # 导致反代空闲超时截断慢 LLM 请求
    "/api/ext/wiki/query",
    "/api/ext/vlm/ask-frame",
    "/api/learning/podcast/",
)

_GZIP_BYPASS_CONTENT_TYPES = (
    "application/pdf",
    "video/",
    "audio/",
    "application/zip",
    "image/",
)


class SelectiveGZipMiddleware:
    """
    选择性 GZip 压缩中间件：
    - 跳过 PDF/视频/音频/压缩包/图片等二进制流路径与 Content-Type，避免全量缓冲导致
      浏览器新标签页打开 PDF 缓慢或破坏 HTTP Range (206) 实时流式加载。
    - 对常规 JSON/HTML/文本响应仍按 minimum_size 启用 gzip 压缩。
    """

    def __init__(self, app: ASGIApp, minimum_size: int = 1000, compresslevel: int = 6) -> None:
        self.app = app
        self.minimum_size = minimum_size
        self.compresslevel = compresslevel

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "") or ""
        if any(path.startswith(prefix) for prefix in _GZIP_BYPASS_PREFIXES):
            await self.app(scope, receive, send)
            return

        req_headers = Headers(scope=scope)
        if "gzip" not in req_headers.get("accept-encoding", "").lower():
            await self.app(scope, receive, send)
            return

        started = False
        bypass = False
        initial_message: Message = {}
        body_chunks: list[bytes] = []

        async def _send_wrapper(message: Message) -> None:
            nonlocal started, bypass, initial_message
            msg_type = message["type"]

            if msg_type == "http.response.start":
                status_code = message.get("status", 200)
                resp_headers = Headers(raw=message.get("headers", []))
                content_type = resp_headers.get("content-type", "").lower().split(";", 1)[0].strip()
                has_encoding = "content-encoding" in resp_headers
                is_binary_ct = any(content_type.startswith(ct) for ct in _GZIP_BYPASS_CONTENT_TYPES)

                if status_code in (204, 206, 304) or status_code < 200 or has_encoding or is_binary_ct:
                    bypass = True
                    started = True
                    await send(message)
                    return

                initial_message = message
                return

            if msg_type == "http.response.body":
                if bypass:
                    await send(message)
                    return

                chunk = message.get("body", b"")
                more_body = message.get("more_body", False)
                if chunk:
                    body_chunks.append(chunk)

                if more_body:
                    return

                raw_body = b"".join(body_chunks)
                headers = MutableHeaders(raw=list(initial_message.get("headers", [])))

                if len(raw_body) >= self.minimum_size:
                    buf = io.BytesIO()
                    with gzip.GzipFile(mode="wb", fileobj=buf, compresslevel=self.compresslevel) as gz:
                        gz.write(raw_body)
                    compressed = buf.getvalue()
                    headers["Content-Encoding"] = "gzip"
                    headers["Content-Length"] = str(len(compressed))
                    headers.add_vary_header("Accept-Encoding")
                    initial_message["headers"] = headers.raw
                    if not started:
                        started = True
                        await send(initial_message)
                    await send({"type": "http.response.body", "body": compressed, "more_body": False})
                else:
                    if not started:
                        started = True
                        await send(initial_message)
                    await send({"type": "http.response.body", "body": raw_body, "more_body": False})
                return

            await send(message)

        await self.app(scope, receive, _send_wrapper)


app.add_middleware(SelectiveGZipMiddleware, minimum_size=1000)
register_exception_handlers(app)
app.mount(static_path, StaticFiles(directory=static_dir), name="static")
app.mount("/uploads", StaticFiles(directory=uploads_dir), name="uploads")


# 头像内容哈希文件名 -> immutable 缓存；仅 avatars 子路径，勿全局加（破坏视频 Range）
@app.middleware("http")
async def _avatar_immutable_cache(request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/uploads/avatars/"):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return response


if __name__ == "__main__":
    # 兼容 systemd EnvironmentFile / 旧版 .env 中带行内 "# 注释" 的写法
    raw_port = str(os.getenv("BACKEND_PORT", "8483")).split("#", 1)[0].strip()
    port = int(raw_port or "8483")
    host = str(os.getenv("BACKEND_HOST", "0.0.0.0")).split("#", 1)[0].strip() or "0.0.0.0"
    logger.info(f"Starting server on {host}:{port}")
    uvicorn.run(app, host=host, port=port, reload=False)

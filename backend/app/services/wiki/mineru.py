"""
MinerU PDF→Markdown 转换服务（对齐 GD4AI/obsidian-llm-wiki 的内置 MinerU 后端），支持双模式：

- online：mineru.net 在线 API——申请签名上传地址 → PUT 原始文件 → 服务端自动提交解析 →
  轮询 batch 结果 → 下载 full_zip_url 取出 full.md；
- local：局域网自建 MinerU 服务，自动适配两代协议（无配额/慢速队列）：
  4.3+ task-first：POST /v1/tasks → PUT 上传链接 → 轮询 task → result_url 下载 zip 取 markdown.md；
  4.0.x uploads：POST /v1/uploads → PUT content → complete → POST /v1/parse/jobs → 轮询 → 取 markdown。

- 配置（启用开关 / 模式 / token / 本地地址与档位）由设置页维护，存 `config/mineru.json`（MineruConfigManager，已 gitignore），
  不写进代码或 .env；未启用时由调用方回退本地文本提取；
- 转换失败一律抛 `MineruError`，让摄入任务显式失败、可重试，不静默降级成空文本；
- 结果按内容哈希缓存到课程 store 的 `pdf_cache/`（与 raw/ 同级），同一课件重复摄入不再重复计费。
"""
from __future__ import annotations

import hashlib
import io
import os
import time
import zipfile
from pathlib import Path
from typing import Callable, Optional

import requests

from app.services.mineru_config_manager import MineruConfigManager
from app.utils.logger import get_logger

logger = get_logger(__name__)

POLL_INTERVAL = 3.0
# MinerU 每日前 1000 页走最高优先级队列，超出后自动降级慢速队列，pending 可能远超 15 分钟；
# 900s 会在慢速队列下频繁超时，形成「失败→重试→重新排队」循环。对齐 MinerU SDK 批量默认 1800s，
# 并允许 MINERU_POLL_TIMEOUT 环境变量按账号配额情况调档。
POLL_TIMEOUT = float(os.getenv("MINERU_POLL_TIMEOUT", "1800"))
MAX_PDF_BYTES = 200 * 1024 * 1024  # MinerU 单文件上限 200MB

_STATE_LABELS = {"pending": "排队中", "running": "解析中", "waiting-file": "等待上传"}
_LOCAL_STATE_LABELS = {"queued": "排队中", "pending": "排队中", "running": "解析中", "waiting-file": "等待上传"}


def _cfg() -> dict:
    return MineruConfigManager().get_config()


class MineruError(Exception):
    """MinerU 转换失败（调用方应让摄入任务显式失败，而不是静默降级）。"""


def is_enabled() -> bool:
    cfg = _cfg()
    if not cfg["enabled"]:
        return False
    if cfg.get("mode", "online") == "local":
        return bool(cfg.get("local_base_url"))
    return bool(cfg["api_token"])


def _headers(cfg: dict) -> dict:
    return {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {cfg['api_token']}",
    }


def _json_ok(resp: requests.Response, what: str) -> dict:
    if resp.status_code != 200:
        raise MineruError(f"MinerU {what}失败: HTTP {resp.status_code}")
    try:
        body = resp.json()
    except ValueError as exc:
        raise MineruError(f"MinerU {what}返回非 JSON") from exc
    if body.get("code") != 0:
        raise MineruError(f"MinerU {what}失败: {body.get('msg') or body}")
    return body


def _extract_full_md(zip_bytes: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        names = [n for n in zf.namelist() if n.endswith("full.md")]
        if not names:
            # 4.3+ 自建服务结果包里 markdown 文件名是 markdown.md
            names = [n for n in zf.namelist() if n.endswith("markdown.md")]
        if not names:
            raise MineruError("MinerU 结果包里没有 full.md/markdown.md")
        return zf.read(names[0]).decode("utf-8", "replace")


def _local_json(resp: requests.Response, what: str) -> dict:
    """本地 v1 协议：2xx + JSON 对象；错误体为 {"error": {message}}，无在线版的 code/msg 包装。"""
    if resp.status_code // 100 != 2:
        detail = ""
        try:
            detail = (resp.json().get("error") or {}).get("message") or ""
        except ValueError:
            pass
        msg = f"本地 MinerU {what}失败: HTTP {resp.status_code}"
        if detail:
            msg = f"{msg}（{detail}）"
        raise MineruError(msg)
    try:
        return resp.json()
    except ValueError as exc:
        raise MineruError(f"本地 MinerU {what}返回非 JSON") from exc


def pdf_to_markdown(
    path: Path,
    *,
    progress: Optional[Callable[[str, int, str], None]] = None,
    on_poll: Optional[Callable[[], float]] = None,
) -> str:
    """把 PDF 通过 MinerU（在线 API 或本地自建服务）转成 Markdown；失败抛 MineruError。

    `on_poll` 每轮轮询前调用（摄入侧注入暂停/取消检查）：返回的挂起秒数
    会顺延超时窗口，暂停期间不吃解析等待额度；抛异常则中断转换。
    """
    cfg = _cfg()
    mode = cfg.get("mode", "online")
    if not cfg["enabled"]:
        raise MineruError("MinerU 未启用")
    if mode == "local":
        if not cfg.get("local_base_url"):
            raise MineruError("本地 MinerU 服务地址未配置")
    elif not cfg["api_token"]:
        raise MineruError("MinerU 未启用或未配置 API Token")
    data = path.read_bytes()
    if len(data) > MAX_PDF_BYTES:
        raise MineruError(f"PDF 超过 MinerU 200MB 上限: {len(data) / 1048576:.1f}MB")

    # 内容哈希缓存：raw/ 与 pdf_cache/ 同级，同属一个课程 store
    digest = hashlib.sha256(data).hexdigest()
    cache = path.parent.parent / "pdf_cache" / f"{digest}.md"
    if cache.exists():
        logger.info("MinerU 缓存命中: %s", path.name)
        return cache.read_text(encoding="utf-8")

    def report(pct: int, msg: str) -> None:
        if progress:
            progress("parsing", pct, msg)

    if mode == "local":
        md = _local_convert(path, cfg, data, digest, report, on_poll)
    else:
        md = _online_convert(path, cfg, data, digest, report, on_poll)
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(md, encoding="utf-8")
    logger.info("MinerU 转换完成: %s → %d 字符（已缓存）", path.name, len(md))
    return md


def _online_convert(
    path: Path,
    cfg: dict,
    data: bytes,
    digest: str,
    report: Callable[[int, str], None],
    on_poll: Optional[Callable[[], float]],
) -> str:
    """mineru.net 在线 API：签名上传 → 服务端自动解析 → 轮询 batch → 下载 zip 取 full.md。"""
    api_base = cfg["api_base"]
    report(21, f"正在上传《{path.name}》到 MinerU 转换...")
    payload = {
        "files": [{"name": path.name, "is_ocr": True, "data_id": digest[:16]}],
        "enable_formula": True,
        "enable_table": True,
        "language": "ch",
        "model_version": cfg["model_version"],
    }
    body = _json_ok(
        requests.post(f"{api_base}/file-urls/batch", headers=_headers(cfg), json=payload, timeout=30),
        "申请上传地址",
    )
    batch_id = body["data"]["batch_id"]
    urls = body["data"]["file_urls"]
    # 签名 URL 上传不能带 Content-Type（签名未包含该头）
    up = requests.put(urls[0], data=data, timeout=300)
    if up.status_code not in (200, 201):
        raise MineruError(f"MinerU 上传文件失败: HTTP {up.status_code}")

    # batch_id 落日志：服务端排队卡住时凭它可直接查 MinerU 侧批次状态
    logger.info("MinerU 提交解析: 《%s》 batch=%s model=%s", path.name, batch_id, cfg["model_version"])
    report(24, f"MinerU 正在解析《{path.name}》（排队中）...")
    started = time.monotonic()
    deadline = started + POLL_TIMEOUT
    zip_url = ""
    last_state = ""
    slow_warned = False
    paused_total = 0.0
    while time.monotonic() < deadline:
        if on_poll is not None:
            paused = on_poll()
            deadline += paused
            paused_total += paused
        time.sleep(POLL_INTERVAL)
        result = _json_ok(
            requests.get(f"{api_base}/extract-results/batch/{batch_id}", headers=_headers(cfg), timeout=30),
            "查询解析结果",
        )
        records = (result.get("data") or {}).get("extract_result") or []
        rec = records[0] if records else {}
        state = rec.get("state", "")
        if state != last_state:
            logger.info(
                "MinerU batch=%s 《%s》状态: %s → %s",
                batch_id, path.name, last_state or "提交", state or "空",
            )
            last_state = state
        if state == "done":
            zip_url = rec.get("full_zip_url") or ""
            break
        if state == "failed":
            raise MineruError(f"MinerU 解析失败: {rec.get('err_msg') or '未知错误'}")
        waited = int(time.monotonic() - started - paused_total)
        if state == "pending" and waited >= 300 and not slow_warned:
            slow_warned = True
            logger.warning(
                "MinerU batch=%s 《%s》已排队 %ds：每日前 1000 页高优先级配额用尽后降级慢速队列，"
                "请耐心等待或低峰重试",
                batch_id, path.name, waited,
            )
        label = _STATE_LABELS.get(state, state or "等待中")
        # 消息带已等待秒数：排队期间进度文案持续变化，前端可见任务仍存活而非冻死
        report(25, f"MinerU 正在解析《{path.name}》（{label}，已等待 {waited}s）...")
    if not zip_url:
        raise MineruError(
            f"MinerU 解析超时（{int(POLL_TIMEOUT)}s，batch={batch_id}）：服务端排队拥挤"
            "（每日前 1000 页高优先级配额用尽后降级慢速队列），建议稍后或低峰重试"
        )

    report(28, f"正在下载《{path.name}》的 MinerU 转换结果...")
    zr = requests.get(zip_url, timeout=120)
    if zr.status_code != 200:
        raise MineruError(f"MinerU 结果下载失败: HTTP {zr.status_code}")
    return _extract_full_md(zr.content)


def _local_convert(
    path: Path,
    cfg: dict,
    data: bytes,
    digest: str,
    report: Callable[[int, str], None],
    on_poll: Optional[Callable[[], float]],
) -> str:
    """局域网自建 MinerU：优先 4.3+ task-first 协议，/v1/tasks 不存在（404）时回退 4.0.x uploads 流。"""
    base = cfg["local_base_url"]
    tier = cfg.get("local_tier") or "standard"
    report(21, f"正在上传《{path.name}》到本地 MinerU...")
    resp = requests.post(f"{base}/v1/tasks", json={
        "tier": tier,
        "output_formats": ["default"],
        "files": [{"file_name": path.name, "bytes": len(data), "sha256sum": digest}],
    }, timeout=30)
    if resp.status_code == 404:
        return _local_convert_legacy(path, cfg, data, digest, report, on_poll)
    task = _local_json(resp, "创建解析任务")
    task_id = task["task_id"]
    files = task.get("files") or []
    f0 = files[0] if files else {}
    up = f0.get("upload") or {}
    if up.get("url"):
        # 上传地址与请求头原样使用服务端给出的值（TaskUploadLink 契约）
        pr = requests.put(up["url"], data=data, headers=up.get("headers") or {}, timeout=300)
        if pr.status_code not in (200, 201, 204):
            raise MineruError(f"本地 MinerU 上传文件失败: HTTP {pr.status_code}")
    # task_id 落日志：本地服务卡住时凭它可直接查 MinerU 侧任务状态
    logger.info("本地 MinerU 提交解析: 《%s》 task=%s tier=%s", path.name, task_id, tier)
    report(24, f"本地 MinerU 正在解析《{path.name}》（排队中）...")
    started = time.monotonic()
    deadline = started + POLL_TIMEOUT
    md: Optional[str] = None
    last_state = ""
    paused_total = 0.0
    while time.monotonic() < deadline:
        if on_poll is not None:
            paused = on_poll()
            deadline += paused
            paused_total += paused
        time.sleep(POLL_INTERVAL)
        result = _local_json(
            requests.get(f"{base}/v1/tasks/{task_id}", timeout=30),
            "查询解析结果",
        )
        state = result.get("status", "")
        if state != last_state:
            logger.info(
                "本地 MinerU task=%s 《%s》状态: %s → %s",
                task_id, path.name, last_state or "提交", state or "空",
            )
            last_state = state
        recs = result.get("files") or []
        rec = recs[0] if recs else {}
        if state in ("failed", "canceled", "partial") or rec.get("status") == "failed":
            err = (rec.get("error") or result.get("error") or {}).get("message") or state or "未知错误"
            raise MineruError(f"本地 MinerU 解析失败: {err}")
        if state == "completed":
            result_url = rec.get("result_url") or ""
            if not result_url:
                raise MineruError("本地 MinerU 解析完成但未返回结果下载地址")
            if result_url.startswith("/"):
                result_url = base + result_url
            report(28, f"正在下载《{path.name}》的 MinerU 转换结果...")
            cr = requests.get(result_url, timeout=120)
            if cr.status_code != 200:
                raise MineruError(f"本地 MinerU 结果下载失败: HTTP {cr.status_code}")
            # default 输出实测为 zip（含 markdown.md）；兼容直发 markdown 文本的服务
            if cr.content[:2] == b"PK":
                md = _extract_full_md(cr.content)
            else:
                md = cr.content.decode("utf-8", "replace")
            break
        waited = int(time.monotonic() - started - paused_total)
        label = _LOCAL_STATE_LABELS.get(state, state or "等待中")
        report(25, f"本地 MinerU 正在解析《{path.name}》（{label}，已等待 {waited}s）...")
    if md is None:
        raise MineruError(
            f"本地 MinerU 解析超时（{int(POLL_TIMEOUT)}s，task={task_id}）："
            "请检查本地服务负载（GPU/并发）或稍后重试"
        )
    return md


def _local_convert_legacy(
    path: Path,
    cfg: dict,
    data: bytes,
    digest: str,
    report: Callable[[int, str], None],
    on_poll: Optional[Callable[[], float]],
) -> str:
    """旧版（4.0.x）自建 MinerU：上传三步曲 → 提交 job → 轮询 → 取 markdown 内容。

    服务端按 sha256 秒传去重：同内容已传过时 uploads 直接返回 completed，跳过 PUT/complete。
    """
    base = cfg["local_base_url"]
    tier = cfg.get("local_tier") or "standard"
    up = _local_json(
        requests.post(f"{base}/v1/uploads", json={
            "filename": path.name,
            "bytes": len(data),
            "mime_type": "application/pdf",
            "purpose": "parse",
            "sha256sum": digest,
        }, timeout=30),
        "创建上传",
    )
    upload_id = up["id"]
    file_id = (up.get("file") or {}).get("id") or ""
    if up.get("status") != "completed" or not file_id:
        upload_url = up.get("upload_url") or f"{base}/v1/uploads/{upload_id}/content"
        # 上传头以服务端返回的 upload_headers 为准（实测要求 application/pdf 而非 octet-stream）
        headers = up.get("upload_headers") or {"Content-Type": "application/octet-stream"}
        pr = requests.put(upload_url, data=data, headers=headers, timeout=300)
        if pr.status_code not in (200, 201, 204):
            raise MineruError(f"本地 MinerU 上传文件失败: HTTP {pr.status_code}")
        comp = _local_json(
            requests.post(f"{base}/v1/uploads/{upload_id}/complete", json={"sha256sum": digest}, timeout=30),
            "确认上传",
        )
        file_id = (comp.get("file") or {}).get("id") or ""
    if not file_id:
        raise MineruError("本地 MinerU 上传完成后未返回 file_id")

    job = _local_json(
        requests.post(f"{base}/v1/parse/jobs", json={
            "files": [{"source": {"type": "file_id", "file_id": file_id}}],
            "tier": tier,
            "output_formats": ["markdown"],
        }, timeout=30),
        "提交解析任务",
    )
    job_id = job["job_id"]
    # job_id 落日志：本地服务卡住时凭它可直接查 MinerU 侧任务状态
    logger.info("本地 MinerU 提交解析: 《%s》 job=%s tier=%s", path.name, job_id, tier)
    report(24, f"本地 MinerU 正在解析《{path.name}》（排队中）...")
    started = time.monotonic()
    deadline = started + POLL_TIMEOUT
    md: Optional[str] = None
    last_state = ""
    paused_total = 0.0
    while time.monotonic() < deadline:
        if on_poll is not None:
            paused = on_poll()
            deadline += paused
            paused_total += paused
        time.sleep(POLL_INTERVAL)
        result = _local_json(
            requests.get(f"{base}/v1/parse/jobs/{job_id}", timeout=30),
            "查询解析结果",
        )
        state = result.get("status", "")
        if state != last_state:
            logger.info(
                "本地 MinerU job=%s 《%s》状态: %s → %s",
                job_id, path.name, last_state or "提交", state or "空",
            )
            last_state = state
        files = result.get("files") or []
        rec = files[0] if files else {}
        if state in ("failed", "canceled", "partial") or rec.get("status") == "failed":
            err = (rec.get("error") or {}).get("message") or state or "未知错误"
            raise MineruError(f"本地 MinerU 解析失败: {err}")
        if state == "completed":
            md_ref = ((rec.get("output_files") or {}).get("markdown") or {}).get("file_id")
            if not md_ref:
                raise MineruError("本地 MinerU 解析完成但未返回 markdown 结果")
            report(28, f"正在下载《{path.name}》的 MinerU 转换结果...")
            cr = requests.get(f"{base}/v1/files/{md_ref}/content", timeout=120)
            if cr.status_code != 200:
                raise MineruError(f"本地 MinerU 结果下载失败: HTTP {cr.status_code}")
            md = cr.content.decode("utf-8", "replace")
            break
        waited = int(time.monotonic() - started - paused_total)
        label = _LOCAL_STATE_LABELS.get(state, state or "等待中")
        # 消息带已等待秒数：排队期间进度文案持续变化，前端可见任务仍存活而非冻死
        report(25, f"本地 MinerU 正在解析《{path.name}》（{label}，已等待 {waited}s）...")
    if md is None:
        raise MineruError(
            f"本地 MinerU 解析超时（{int(POLL_TIMEOUT)}s，job={job_id}）："
            "请检查本地服务负载（GPU/并发）或稍后重试"
        )
    return md


def test_connection() -> dict:
    """设置页「测试连接」：online 只申请一个上传地址验证 token（不触发解析、不耗额度）；
    local 调 GET /v1/health 探活并回传服务版本。
    """
    cfg = _cfg()
    if cfg.get("mode", "online") == "local":
        base = cfg.get("local_base_url") or ""
        if not base:
            raise MineruError("请先填写本地 MinerU 服务地址")
        body = _local_json(requests.get(f"{base}/v1/health", timeout=15), "健康检查")
        if body.get("status") != "ok":
            raise MineruError(f"本地 MinerU 服务状态异常: {body.get('status') or '未知'}")
        return {"ok": True, "version": body.get("version", "")}
    if not cfg["api_token"]:
        raise MineruError("请先填写 API Token")
    payload = {"files": [{"name": "connection-test.pdf", "is_ocr": False}]}
    _json_ok(
        requests.post(f"{cfg['api_base']}/file-urls/batch", headers=_headers(cfg), json=payload, timeout=30),
        "连接测试",
    )
    return {"ok": True}
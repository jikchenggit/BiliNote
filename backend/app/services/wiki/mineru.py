"""
MinerU 在线 PDF→Markdown 转换服务（对齐 GD4AI/obsidian-llm-wiki 的内置 MinerU 后端）。

流程：申请签名上传地址 → PUT 原始文件 → 服务端自动提交解析任务 →
轮询 batch 结果 → 下载 full_zip_url 并取出 full.md。

- 配置（启用开关 / token / 解析版本）由设置页维护，存 `config/mineru.json`（MineruConfigManager，已 gitignore），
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


def _cfg() -> dict:
    return MineruConfigManager().get_config()


class MineruError(Exception):
    """MinerU 转换失败（调用方应让摄入任务显式失败，而不是静默降级）。"""


def is_enabled() -> bool:
    cfg = _cfg()
    return bool(cfg["enabled"] and cfg["api_token"])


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
            raise MineruError("MinerU 结果包里没有 full.md")
        return zf.read(names[0]).decode("utf-8", "replace")


def pdf_to_markdown(
    path: Path,
    *,
    progress: Optional[Callable[[str, int, str], None]] = None,
    on_poll: Optional[Callable[[], float]] = None,
) -> str:
    """把 PDF 通过 MinerU 在线 API 转成 Markdown；失败抛 MineruError。

    `on_poll` 每轮轮询前调用（摄入侧注入暂停/取消检查）：返回的挂起秒数
    会顺延超时窗口，暂停期间不吃解析等待额度；抛异常则中断转换。
    """
    cfg = _cfg()
    if not (cfg["enabled"] and cfg["api_token"]):
        raise MineruError("MinerU 未启用或未配置 API Token")
    api_base = cfg["api_base"]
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
    md = _extract_full_md(zr.content)
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(md, encoding="utf-8")
    logger.info("MinerU 转换完成: %s → %d 字符（已缓存）", path.name, len(md))
    return md


def test_connection() -> dict:
    """设置页「测试连接」：只申请一个上传地址验证 token 有效性。

    不上传文件就不会触发解析任务，不消耗解析额度；上传链接 24h 后自动过期。
    """
    cfg = _cfg()
    if not cfg["api_token"]:
        raise MineruError("请先填写 API Token")
    payload = {"files": [{"name": "connection-test.pdf", "is_ocr": False}]}
    _json_ok(
        requests.post(f"{cfg['api_base']}/file-urls/batch", headers=_headers(cfg), json=payload, timeout=30),
        "连接测试",
    )
    return {"ok": True}
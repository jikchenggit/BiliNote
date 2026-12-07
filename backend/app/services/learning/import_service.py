"""多源一键导入服务：网页 URL / 微信公众号文章抓取清洗 + 会议录音 Faster-Whisper 转写编入 Wiki。"""
from __future__ import annotations

import io
import ipaddress
import os
import re
import socket
import threading
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from bs4 import BeautifulSoup, Tag

from app.utils.logger import get_logger

logger = get_logger(__name__)

MAX_HTML_BYTES = 5 * 1024 * 1024  # 5 MB
MAX_AUDIO_BYTES = 200 * 1024 * 1024  # 200 MB
ALLOWED_AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".webm", ".aac"}
_AUDIO_TMP_DIR = Path("uploads") / "audio_imports"


def validate_public_url(url: str) -> str:
    """校验 URL 合法性并拦截内网/回环/保留 IP（防 SSRF）。"""
    raw = (url or "").strip()
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("仅支持有效的 http/https 网页链接")

    host = parsed.hostname.strip().lower()
    if host in ("localhost", "localhost.localdomain"):
        raise ValueError("禁止访问本地或内网地址")

    # 若本身是 IP 字面量，先直接校验
    try:
        ip_obj = ipaddress.ip_address(host)
        if (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
            or ip_obj.is_unspecified
        ):
            raise ValueError("禁止访问内网或保留 IP 地址")
        return raw
    except ValueError as exc:
        if "禁止访问" in str(exc):
            raise

    # 域名 DNS 解析校验
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError as exc:
        raise ValueError(f"无法解析域名 {host}: {exc}") from exc

    for info in infos:
        addr = info[4][0]
        try:
            ip_obj = ipaddress.ip_address(addr.split("%")[0])
        except ValueError:
            continue
        if (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
            or ip_obj.is_unspecified
        ):
            raise ValueError("禁止访问内网或保留 IP 地址")

    return raw


def _safe_filename_stem(title: str, fallback: str = "web-import") -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n]+', "-", (title or "").strip())
    cleaned = re.sub(r"\s+", "_", cleaned).strip("._-")
    return (cleaned[:64] or fallback)


def _node_to_markdown(root: Tag) -> str:
    """把清洗后的 HTML DOM 树转为简洁 Markdown。"""
    for bad in root.select("script, style, noscript, iframe, svg, nav, footer, aside"):
        bad.decompose()

    lines: list[str] = []
    for el in root.find_all(
        ["h1", "h2", "h3", "h4", "p", "li", "pre", "blockquote"],
        recursive=True,
    ):
        # 跳过嵌套在 pre/blockquote 内的重复 p
        if el.name == "p" and el.find_parent(["li", "blockquote", "pre"]):
            continue
        text = el.get_text(" ", strip=True)
        if not text:
            continue
        if el.name == "h1":
            lines.append(f"# {text}")
        elif el.name == "h2":
            lines.append(f"## {text}")
        elif el.name == "h3":
            lines.append(f"### {text}")
        elif el.name == "h4":
            lines.append(f"#### {text}")
        elif el.name == "li":
            lines.append(f"- {text}")
        elif el.name == "blockquote":
            lines.append(f"> {text}")
        elif el.name == "pre":
            code_txt = el.get_text("\n", strip=False).strip()
            lines.append(f"```\n{code_txt}\n```")
        else:
            lines.append(text)

    if not lines:
        fallback = root.get_text("\n", strip=True)
        return re.sub(r"\n{3,}", "\n\n", fallback)
    return "\n\n".join(lines)


def extract_html_to_markdown(
    html: str,
    url: str,
    fallback_title: str = "",
) -> tuple[str, str]:
    """抽取网页或微信公众号正文为 (title, markdown)。"""
    soup = BeautifulSoup(html or "", "lxml")
    is_wechat = "mp.weixin.qq.com" in (url or "").lower()

    title = (fallback_title or "").strip()
    if not title and is_wechat:
        wx_title = soup.select_one("#activity-name")
        if wx_title:
            title = wx_title.get_text(" ", strip=True)
    if not title:
        h1 = soup.find("h1")
        if h1:
            title = h1.get_text(" ", strip=True)
    if not title and soup.title:
        title = soup.title.get_text(" ", strip=True)
    if not title:
        title = "网页导入文档"

    body_node: Tag | None = None
    if is_wechat:
        body_node = soup.select_one("#js_content")
    if body_node is None:
        body_node = (
            soup.find("article")
            or soup.find("main")
            or soup.select_one(".markdown-body")
            or soup.body
        )

    content_md = _node_to_markdown(body_node) if body_node is not None else ""
    if not content_md.strip():
        raise ValueError("未能从该网页提取到有效正文内容")

    full_md = f"# {title}\n\n> 来源链接：{url}\n\n{content_md.strip()}\n"
    return title, full_md


def _enqueue_raw_file_to_wiki(
    *,
    raw_path: Path,
    saved_name: str,
    course: str,
    provider_id: str | None = None,
    model_name: str | None = None,
) -> str:
    from app.routers import wiki_ext

    job_id = wiki_ext._create_job(course, saved_name)
    wiki_ext._update_job(
        job_id,
        stage="queued",
        progress=10,
        message=f"已保存多源导入文档《{saved_name}》，等待后台编入 Wiki...",
    )
    rec = {
        "id": job_id,
        "filename": saved_name,
        "text": "",
        "provider_id": provider_id,
        "model_name": model_name,
        "video_context": "",
        "course": course,
        "source_tags": ["courseware"],
        "force": False,
        "raw_path": str(raw_path),
        "stage": "queued",
    }
    wiki_ext._persist_wiki_queue_item(rec)
    wiki_ext._submit_wiki_job_from_record(rec)
    return job_id


def import_url_to_wiki(
    *,
    url: str,
    course: str = "kcsm",
    title: str = "",
    auto_ingest: bool = True,
    provider_id: str | None = None,
    model_name: str | None = None,
) -> dict[str, Any]:
    """抓取公开网页/公众号文章并保存为 raw/*.md，可选自动提交 Wiki 摄入。"""
    safe_url = validate_public_url(url)
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        ),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    try:
        resp = httpx.get(
            safe_url,
            headers=headers,
            timeout=20.0,
            follow_redirects=True,
        )
        resp.raise_for_status()
    except httpx.HTTPError as exc:
        raise ValueError(f"抓取网页失败：{exc}") from exc

    # 重定向后再次校验最终 URL，防跳入内网
    validate_public_url(str(resp.url))
    raw_bytes = resp.content or b""
    if len(raw_bytes) > MAX_HTML_BYTES:
        raise ValueError("网页内容超过 5 MB 限制")

    extracted_title, md_text = extract_html_to_markdown(
        resp.text, str(resp.url), fallback_title=title
    )

    from app.routers import wiki_ext

    paths = wiki_ext._wiki_paths(course)
    paths.raw_dir.mkdir(parents=True, exist_ok=True)
    fname = f"{_safe_filename_stem(extracted_title)}.md"
    saved_name = wiki_ext._save_raw_file(
        paths.raw_dir, fname, io.BytesIO(md_text.encode("utf-8")), course
    )
    saved_path = (paths.raw_dir / saved_name).resolve()

    job_id = ""
    if auto_ingest:
        wiki_ext.resolve_llm(provider_id, model_name, role="compile")
        job_id = _enqueue_raw_file_to_wiki(
            raw_path=saved_path,
            saved_name=saved_name,
            course=course,
            provider_id=provider_id,
            model_name=model_name,
        )

    return {
        "filename": saved_name,
        "title": extracted_title,
        "char_count": len(md_text),
        "job_id": job_id,
        "course": course,
    }


def _format_ts(sec: float) -> str:
    total = max(0, int(sec))
    mm, ss = divmod(total, 60)
    return f"{mm:02d}:{ss:02d}"


def _run_audio_import_worker(
    *,
    tc_job_id: str,
    audio_path: Path,
    original_name: str,
    title: str,
    course: str,
    provider_id: str | None,
    model_name: str | None,
) -> None:
    from app.routers import wiki_ext
    from app.services import task_center
    from app.transcriber.transcriber_provider import get_transcriber

    try:
        task_center.update_job(
            tc_job_id,
            stage="transcribing",
            progress=25,
            message=f"正在语音转写《{original_name}》...",
        )
        transcriber_type = os.getenv("TRANSCRIBER_TYPE", "fast-whisper")
        transcriber = get_transcriber(transcriber_type=transcriber_type)
        result = transcriber.transcript(file_path=str(audio_path))
        segments = getattr(result, "segments", None) or []
        full_text = (getattr(result, "full_text", "") or "").strip()

        lines = [f"# {title}", "", f"> 音频来源：{original_name}", ""]
        if segments:
            for seg in segments:
                s_start = float(getattr(seg, "start", 0.0) or 0.0)
                s_text = str(getattr(seg, "text", "") or "").strip()
                if s_text:
                    lines.append(f"- [{_format_ts(s_start)}] {s_text}")
        elif full_text:
            lines.append(full_text)
        else:
            raise ValueError("音频转写结果为空")

        md_text = "\n".join(lines) + "\n"
        paths = wiki_ext._wiki_paths(course)
        paths.raw_dir.mkdir(parents=True, exist_ok=True)
        md_name = f"{_safe_filename_stem(title, fallback='meeting-audio')}.md"
        saved_name = wiki_ext._save_raw_file(
            paths.raw_dir, md_name, io.BytesIO(md_text.encode("utf-8")), course
        )
        saved_path = (paths.raw_dir / saved_name).resolve()

        wiki_job_id = _enqueue_raw_file_to_wiki(
            raw_path=saved_path,
            saved_name=saved_name,
            course=course,
            provider_id=provider_id,
            model_name=model_name,
        )
        task_center.update_job(
            tc_job_id,
            stage="done",
            status="done",
            progress=100,
            message=f"音频转写完成并已加入 Wiki 摄入队列（{saved_name}）",
            extra={"filename": saved_name, "wiki_job_id": wiki_job_id},
        )
    except Exception as exc:
        logger.error(f"音频导入失败 ({original_name}): {exc}", exc_info=True)
        task_center.update_job(
            tc_job_id,
            stage="failed",
            status="failed",
            progress=100,
            message=f"音频导入失败: {exc}",
        )
    finally:
        try:
            if audio_path.exists():
                audio_path.unlink()
        except Exception:
            pass


def import_audio_to_wiki(
    *,
    filename: str,
    content: bytes,
    course: str = "kcsm",
    title: str = "",
    provider_id: str | None = None,
    model_name: str | None = None,
) -> dict[str, Any]:
    """校验会议录音文件并在后台线程转写为带时间轴 Markdown 后编入 Wiki。"""
    safe_name = Path(filename or "audio.mp3").name
    ext = Path(safe_name).suffix.lower()
    if ext not in ALLOWED_AUDIO_EXTS:
        allowed_str = ", ".join(sorted(ALLOWED_AUDIO_EXTS))
        raise ValueError(f"不支持的音频格式 {ext}，仅支持：{allowed_str}")
    if not content:
        raise ValueError("上传音频文件为空")
    if len(content) > MAX_AUDIO_BYTES:
        raise ValueError("音频文件超过 200 MB 限制")

    from app.routers import wiki_ext
    from app.services import task_center

    wiki_ext.resolve_llm(provider_id, model_name, role="compile")

    _AUDIO_TMP_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = (_AUDIO_TMP_DIR / f"{uuid.uuid4().hex}{ext}").resolve()
    tmp_path.write_bytes(content)

    doc_title = (title or "").strip() or Path(safe_name).stem
    tc_job_id = task_center.create_job(
        kind="wiki",
        title=f"会议录音导入：{doc_title}",
        course=course,
        stage="queued",
        status="running",
        progress=5,
        message=f"已接收音频《{safe_name}》，准备语音转写...",
    )

    t = threading.Thread(
        target=_run_audio_import_worker,
        kwargs={
            "tc_job_id": tc_job_id,
            "audio_path": tmp_path,
            "original_name": safe_name,
            "title": doc_title,
            "course": course,
            "provider_id": provider_id,
            "model_name": model_name,
        },
        daemon=True,
        name=f"audio-import-{tc_job_id[:8]}",
    )
    t.start()

    return {"job_id": tc_job_id, "filename": safe_name, "title": doc_title, "status": "running"}

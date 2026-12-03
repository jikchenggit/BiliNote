"""
视频笔记重复生成判定（幂等跳过的 service 层落点）。

判定口径（确定性指纹，不消耗 LLM / 不发网络请求）：
- 本地视频（platform=local 或 /uploads/ 路径）：以上传文件名为准。
  `/api/upload` 同名覆盖写盘，文件名即内容槽位；DB 的 video_id 存的是去扩展名
  的 stem（local_downloader），故先按 stem 查候选，再用成功结果里
  `audio_meta.raw_info.file_name / video_path`（原始上传文件名）复核，
  避免 a.mp4 / a.mov 同 stem 误跳过。注意 `raw_info.path` 是抽取后的 .mp3，
  不能直接拿来比对；旧结果未记录原始文件名时退化为 stem 比较（与 DB 同口径）。
- 哔哩哔哩：BV 号（正则提取，b23.tv 短链需网络解析，直接不参与去重）；
  分 P 以 URL 的 p 参数与结果 raw_info 的 page_num / id 尾缀 _pN 复核，
  p 不一致视为不同视频，不跳过。
- youtube / douyin：extract_video_id 的正则 ID（内容身份）。
- 复用前提：候选任务状态文件为 SUCCESS 且 `{task_id}.json` 成功结果存在。

路由层只做参数解析与鉴权；重试（显式携带 task_id）不受本判定限制。
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Optional

from app.db.video_task_dao import get_task_by_video
from app.utils.logger import get_logger
from app.utils.url_parser import extract_bilibili_p_number, extract_video_id

logger = get_logger(__name__)


def _note_output_dir() -> Path:
    # 与 app.services.note.NOTE_OUTPUT_DIR 同口径；不 import note 服务，
    # 避免轻量判定链路触发转写器模块的重型导入。
    return Path(os.getenv("NOTE_OUTPUT_DIR", "note_results"))


def _read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def video_lookup_key(video_url: str, platform: str) -> Optional[tuple[str, str]]:
    """返回 (DB video_id 查询键, platform)；无法确定性识别时返回 None（不去重）。"""
    url = (video_url or "").strip()
    if not url:
        return None
    if platform == "local" or url.startswith("/uploads/"):
        stem = Path(url).stem
        return (stem, "local") if stem else None
    if platform == "bilibili":
        if "b23.tv" in url:
            return None
        match = re.search(r"BV([0-9A-Za-z]+)", url)
        return (f"BV{match.group(1)}", "bilibili") if match else None
    video_id = extract_video_id(url, platform)
    return (video_id, platform) if video_id else None


def _submitted_p(video_url: str, platform: str) -> Optional[int]:
    if platform != "bilibili" or "b23.tv" in video_url:
        return None
    return extract_bilibili_p_number(video_url)


def _candidate_p(audio_meta: dict) -> Optional[int]:
    raw = audio_meta.get("raw_info") or {}
    page = raw.get("page_num") or raw.get("p")
    if page:
        try:
            return int(page)
        except (TypeError, ValueError):
            return None
    vid = str(raw.get("id") or audio_meta.get("video_id") or "")
    match = re.search(r"_p(\d+)$", vid)
    return int(match.group(1)) if match else None


def find_reusable_note(video_url: str, platform: str) -> Optional[dict]:
    """同一视频已有成功笔记时返回 {task_id, title, reason}，否则 None。"""
    key = video_lookup_key(video_url, platform)
    if not key:
        return None
    lookup_id, plat = key
    try:
        task_id = get_task_by_video(lookup_id, plat)
    except Exception as exc:
        logger.warning(f"重复生成判定查询失败（忽略，走正常生成）：{exc}")
        return None
    if not task_id:
        return None

    out_dir = _note_output_dir()
    status = _read_json(out_dir / f"{task_id}.status.json")
    if str(status.get("status") or "").upper() != "SUCCESS":
        return None
    result = _read_json(out_dir / f"{task_id}.json")
    if not result:
        return None
    meta = result.get("audio_meta") or {}

    if plat == "local":
        raw = meta.get("raw_info") or {}
        original = str(raw.get("file_name") or "")
        if not original:
            video_path = str(raw.get("video_path") or "")
            original = Path(video_path).name if video_path else ""
        if original:
            if original != Path(video_url).name:
                return None
        else:
            # 旧结果未记录原始文件名：raw_info.path 是抽取音频（.mp3），
            # 只能退化为 stem 比较（与 DB video_id 同口径），无法区分扩展名差异
            raw_path = str(raw.get("path") or "")
            if not raw_path or Path(raw_path).stem != Path(video_url).stem:
                return None
    elif plat == "bilibili":
        want = _submitted_p(video_url, plat)
        got = _candidate_p(meta)
        if want is not None and got != want:
            return None
        if want is None and got not in (None, 1):
            return None

    title = str(meta.get("title") or "")
    label = title or lookup_id
    return {
        "task_id": task_id,
        "title": title,
        "reason": f"已存在，已跳过：同一视频已有成功笔记《{label}》",
    }
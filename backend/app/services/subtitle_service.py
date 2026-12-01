"""
AI 字幕纠错修复与 WebVTT 自动生成服务。

- 将 Whisper `TranscriptResult` 分段转换为标准 WebVTT（`note_results/{task_id}.vtt`）。
- 通过 `resolve_llm(..., role="chat")` 分批修复 ASR 错别字、专业术语与标点，
  严格保留原始 `start` / `end` 时间轴；若未配置 LLM 或调用失败则平滑回退到原始字幕，
  绝不阻塞或中断笔记生成。
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any, Callable, Optional, Sequence

from app.services.storage_config_manager import StorageConfigManager
from app.utils.atomic_json import read_json_safe, write_json_atomic
from app.utils.logger import get_logger

logger = get_logger(__name__)

_BATCH_SIZE = 25


def _note_output_dir(output_dir: Optional[Path] = None) -> Path:
    if output_dir is not None:
        return Path(output_dir)
    env_dir = os.getenv("NOTE_OUTPUT_DIR")
    if env_dir:
        return Path(env_dir)
    cfg = StorageConfigManager().get_raw_config()
    return Path(cfg["note_output_dir"])


def _normalize_segment(seg: Any) -> Optional[dict[str, Any]]:
    if isinstance(seg, dict):
        start = seg.get("start", 0.0)
        end = seg.get("end", 0.0)
        text = str(seg.get("text") or "").strip()
    else:
        start = getattr(seg, "start", 0.0)
        end = getattr(seg, "end", 0.0)
        text = str(getattr(seg, "text", "") or "").strip()
    if not text:
        return None
    try:
        s_val = max(0.0, float(start))
    except (TypeError, ValueError):
        s_val = 0.0
    try:
        e_val = max(0.0, float(end))
    except (TypeError, ValueError):
        e_val = s_val + 0.5
    if e_val <= s_val:
        e_val = s_val + 0.5
    return {"start": s_val, "end": e_val, "text": text}


def format_vtt_timestamp(seconds: float) -> str:
    """将秒数格式化为标准 WebVTT 时间戳 HH:MM:SS.mmm。"""
    total_ms = max(0, int(round(float(seconds) * 1000)))
    ms = total_ms % 1000
    total_sec = total_ms // 1000
    sec = total_sec % 60
    total_min = total_sec // 60
    minute = total_min % 60
    hour = total_min // 60
    return f"{hour:02d}:{minute:02d}:{sec:02d}.{ms:03d}"


def segments_to_vtt(segments: Sequence[Any]) -> str:
    """将分段字幕转换为标准 WebVTT 文本。"""
    lines: list[str] = ["WEBVTT", ""]
    cue_idx = 0
    for raw_seg in segments:
        seg = _normalize_segment(raw_seg)
        if not seg:
            continue
        cue_idx += 1
        start_ts = format_vtt_timestamp(seg["start"])
        end_ts = format_vtt_timestamp(seg["end"])
        clean_text = seg["text"].replace("-->", "->").replace("\r\n", "\n").replace("\r", "\n")
        lines.append(str(cue_idx))
        lines.append(f"{start_ts} --> {end_ts}")
        lines.append(clean_text)
        lines.append("")
    return "\n".join(lines)


def save_vtt(
    task_id: str,
    segments: Sequence[Any],
    output_dir: Optional[Path] = None,
) -> Path:
    """将分段字幕写入 note_results/{task_id}.vtt。"""
    out_dir = _note_output_dir(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    vtt_path = out_dir / f"{task_id}.vtt"
    tmp_path = out_dir / f"{task_id}.vtt.tmp"
    content = segments_to_vtt(segments)
    tmp_path.write_text(content, encoding="utf-8")
    tmp_path.replace(vtt_path)
    return vtt_path


def load_segments_for_task(
    task_id: str,
    output_dir: Optional[Path] = None,
) -> tuple[list[dict[str, Any]], Optional[str]]:
    """从 {task_id}_transcript.json 或 {task_id}.json 加载字幕分段。"""
    out_dir = _note_output_dir(output_dir)
    transcript_file = out_dir / f"{task_id}_transcript.json"
    if transcript_file.exists():
        data = read_json_safe(str(transcript_file))
        if isinstance(data, dict) and isinstance(data.get("segments"), list):
            segs = [s for s in (_normalize_segment(x) for x in data["segments"]) if s]
            return segs, data.get("language")

    result_file = out_dir / f"{task_id}.json"
    if result_file.exists():
        data = read_json_safe(str(result_file))
        if isinstance(data, dict):
            tr = data.get("transcript")
            if isinstance(tr, dict) and isinstance(tr.get("segments"), list):
                segs = [s for s in (_normalize_segment(x) for x in tr["segments"]) if s]
                return segs, tr.get("language")

    return [], None


def ensure_vtt_for_task(
    task_id: str,
    output_dir: Optional[Path] = None,
) -> Optional[Path]:
    """返回 {task_id}.vtt 路径；若不存在则从已有转写 JSON 懒生成。"""
    out_dir = _note_output_dir(output_dir)
    vtt_path = out_dir / f"{task_id}.vtt"
    if vtt_path.exists() and vtt_path.is_file():
        return vtt_path
    segments, _lang = load_segments_for_task(task_id, output_dir=out_dir)
    if not segments:
        return None
    return save_vtt(task_id, segments, output_dir=out_dir)


def _extract_json_array(raw_text: str) -> Optional[list[Any]]:
    text = (raw_text or "").strip()
    if not text:
        return None
    fence_match = re.search(r"```(?:json)?\s*([\s\S]*?)```", text)
    if fence_match:
        text = fence_match.group(1).strip()
    try:
        parsed = json.loads(text)
        if isinstance(parsed, list):
            return parsed
        if isinstance(parsed, dict) and isinstance(parsed.get("segments"), list):
            return parsed["segments"]
    except Exception:
        pass
    bracket_start = text.find("[")
    bracket_end = text.rfind("]")
    if bracket_start != -1 and bracket_end > bracket_start:
        try:
            parsed = json.loads(text[bracket_start : bracket_end + 1])
            if isinstance(parsed, list):
                return parsed
        except Exception:
            pass
    return None


def _repair_batch(
    client: Any,
    model: str,
    batch: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], bool]:
    payload = [{"idx": i, "text": seg["text"]} for i, seg in enumerate(batch)]
    system_prompt = (
        "你是专业的课程字幕校对助手。请修正语音识别(ASR)产生的错别字、同音词、"
        "中英文专业技术术语和标点符号，保持口语简洁自然，禁止增删或合并条目。"
        "严格仅返回 JSON 数组，格式为 [{\"idx\": 0, \"text\": \"修正后的文本\"}, ...]，"
        "条目数量和 idx 必须与输入完全一致。"
    )
    user_prompt = json.dumps(payload, ensure_ascii=False)
    resp = client.chat.completions.create(
        model=model,
        temperature=0.1,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
    )
    content = (resp.choices[0].message.content or "") if resp and resp.choices else ""
    arr = _extract_json_array(content)
    if not arr:
        return batch, False

    by_idx: dict[int, str] = {}
    for pos, item in enumerate(arr):
        if isinstance(item, dict):
            idx_val = item.get("idx", pos)
            txt = str(item.get("text") or "").strip()
            try:
                by_idx[int(idx_val)] = txt
            except (TypeError, ValueError):
                pass
        elif isinstance(item, str) and item.strip():
            by_idx[pos] = item.strip()

    repaired: list[dict[str, Any]] = []
    changed_any = False
    for i, orig in enumerate(batch):
        new_text = by_idx.get(i) or orig["text"]
        if new_text != orig["text"]:
            changed_any = True
        repaired.append(
            {
                "start": orig["start"],
                "end": orig["end"],
                "text": new_text,
            }
        )
    return repaired, True or changed_any


def _persist_repaired_transcript(
    task_id: str,
    segments: list[dict[str, Any]],
    output_dir: Path,
    language: Optional[str] = None,
) -> None:
    full_text = " ".join(s["text"] for s in segments)
    transcript_file = output_dir / f"{task_id}_transcript.json"
    existing_lang = language
    if transcript_file.exists():
        old = read_json_safe(str(transcript_file))
        if isinstance(old, dict) and not existing_lang:
            existing_lang = old.get("language")

    payload = {
        "language": existing_lang or "zh",
        "full_text": full_text,
        "segments": segments,
        "repaired": True,
    }
    write_json_atomic(str(transcript_file), payload)

    # 若最终笔记结果 JSON 已存在，同步刷新其中的 transcript 字段
    result_file = output_dir / f"{task_id}.json"
    if result_file.exists():
        res_data = read_json_safe(str(result_file))
        if isinstance(res_data, dict):
            tr = res_data.get("transcript")
            if isinstance(tr, dict):
                tr["segments"] = segments
                tr["full_text"] = full_text
                write_json_atomic(str(result_file), res_data)


def repair_subtitles_with_ai(
    task_id: str,
    segments: Sequence[Any],
    provider_id: Optional[str] = None,
    model_name: Optional[str] = None,
    *,
    output_dir: Optional[Path] = None,
    progress_cb: Optional[Callable[[int, str], None]] = None,
) -> dict[str, Any]:
    """
    分批调用 `resolve_llm(..., role="chat")` 修复 ASR 字幕错别字/术语/标点并生成 WebVTT。

    任何 LLM 未配置或调用异常都会平滑降级为原始字幕，确保 .vtt 始终可用。
    """
    out_dir = _note_output_dir(output_dir)
    norm_segments = [s for s in (_normalize_segment(x) for x in segments) if s]

    if not norm_segments:
        vtt_path = save_vtt(task_id, [], output_dir=out_dir)
        return {
            "repaired": False,
            "fallback": True,
            "reason": "字幕分段为空",
            "segments": [],
            "vtt_path": str(vtt_path),
            "model": "",
        }

    # 通过统一的多模型角色分工解析 LLM，绝不读取独立 sidecar Key
    try:
        from app.routers.wiki_ext import resolve_llm

        client, model = resolve_llm(provider_id, model_name, role="chat")
    except Exception as exc:
        logger.warning(f"AI 字幕修复跳过（未配置或解析模型失败），回退原始字幕: {exc}")
        vtt_path = save_vtt(task_id, norm_segments, output_dir=out_dir)
        return {
            "repaired": False,
            "fallback": True,
            "reason": str(exc),
            "segments": norm_segments,
            "vtt_path": str(vtt_path),
            "model": "",
        }

    total = len(norm_segments)
    batches = [norm_segments[i : i + _BATCH_SIZE] for i in range(0, total, _BATCH_SIZE)]
    final_segments: list[dict[str, Any]] = []
    repaired_batches = 0

    for idx, batch in enumerate(batches, 1):
        if progress_cb:
            pct = 10 + int((idx - 1) / max(1, len(batches)) * 80)
            progress_cb(pct, f"正在 AI 校对字幕（第 {idx}/{len(batches)} 批）...")
        try:
            fixed_batch, ok = _repair_batch(client, model, batch)
            final_segments.extend(fixed_batch)
            if ok:
                repaired_batches += 1
        except Exception as exc:
            logger.warning(f"AI 字幕修复第 {idx} 批失败，保留原始分段: {exc}")
            final_segments.extend(batch)

    vtt_path = save_vtt(task_id, final_segments, output_dir=out_dir)
    if repaired_batches > 0:
        _persist_repaired_transcript(task_id, final_segments, output_dir=out_dir)

    if progress_cb:
        progress_cb(100, "字幕修复与 WebVTT 生成完成")

    return {
        "repaired": repaired_batches > 0,
        "fallback": repaired_batches == 0,
        "segments": final_segments,
        "vtt_path": str(vtt_path),
        "model": model,
    }

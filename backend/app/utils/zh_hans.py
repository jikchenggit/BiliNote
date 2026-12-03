"""转写结果繁→简统一出口。

Whisper 等转写器对中文音频常输出繁体字幕，平台字幕同样可能是繁体。
在笔记服务拿到 TranscriptResult 后统一过一次 opencc t2s（纯 Python 实现，
无原生依赖），保证入库、缓存与前端展示都是简体。
"""
from dataclasses import replace
from functools import lru_cache
from typing import Optional

from app.models.transcriber_model import TranscriptResult


@lru_cache(maxsize=1)
def _converter():
    # 延迟导入：opencc 词典加载约几十毫秒，只在首次转换时付出
    from opencc import OpenCC

    return OpenCC("t2s")


def to_simplified(text: str) -> str:
    """繁体转简体；空串原样返回。"""
    if not text:
        return text
    return _converter().convert(text)


def simplify_transcript(transcript: Optional[TranscriptResult]) -> Optional[TranscriptResult]:
    """整份转写结果转简体：full_text 与每段 text，时间轴与 raw 保持不动。"""
    if transcript is None:
        return None
    segments = [replace(seg, text=to_simplified(seg.text)) for seg in transcript.segments]
    return replace(transcript, full_text=to_simplified(transcript.full_text), segments=segments)
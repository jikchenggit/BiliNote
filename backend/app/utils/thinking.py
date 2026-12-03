"""模型思考块剥离（笔记入库口径：断点/缓存/结果文件都不允许混入 think 内容）。

推理模型的思考内容可能以三种形态混进正文：
1. 成对思考块 `...`（含 thinking/reasoning/thought 变体）；
2. 孤儿闭合标签：部分兼容端点把推理直接写进 content，只有 `</think>` 没有开标签，
   闭合标签之前的前缀整段都是思考；
3. 未闭合开标签：思考被 max_tokens 截断，只有开标签没有闭合，开标签到文末整段丢弃。
"""
from __future__ import annotations

import re

_THINKING_RE = re.compile(
    r"<(think|thinking|reasoning|thought)\b[^>]*>.*?</\1>",
    re.DOTALL | re.IGNORECASE,
)
_ORPHAN_CLOSE_RE = re.compile(
    r"^.*?</(?:think|thinking|reasoning|thought)\s*>",
    re.DOTALL | re.IGNORECASE,
)
_OPEN_RE = re.compile(
    r"<(?:think|thinking|reasoning|thought)\b[^>]*>",
    re.IGNORECASE,
)
_UNCLOSED_OPEN_RE = re.compile(
    r"<(?:think|thinking|reasoning|thought)\b[^>]*>.*$",
    re.DOTALL | re.IGNORECASE,
)


def strip_thinking(text: str) -> str:
    """剥离思考块，只保留正文；无思考内容时原样返回（仅去首尾空白）。"""
    if not text:
        return ""
    cleaned = _THINKING_RE.sub("", text)
    cleaned = _UNCLOSED_OPEN_RE.sub("", cleaned)
    # 孤儿闭合标签只在「全文没有任何开标签」时成立，避免误伤含开标签的截断场景
    if not _OPEN_RE.search(cleaned):
        cleaned = _ORPHAN_CLOSE_RE.sub("", cleaned, count=1)
    return cleaned.strip()
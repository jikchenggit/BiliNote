"""
Obsidian LLM Wiki 兼容的 slug / alias 规则。

对应 obsidian-llm-wiki 的 `src/core/slug.ts`：
- 文件名使用 `compute_slug`（保留大小写与否可选，默认小写）；
- 比较键 `alias_key` 使用 NFC 归一 + casefold，保证 `İ`/`i` 等跨语言写法可比较；
- `slug_keys` 把一个页面的标题与全部 aliases 折叠成一组用于去重的键。

纯函数，无 IO。
"""
from __future__ import annotations

import re
import time
import unicodedata
from typing import Iterable, Sequence

# 与插件保持一致：控制字符与文件系统不安全符号直接移除。
_CONTROL_RE = re.compile(r"[\x00-\x1f]")
_INVALID_RE = re.compile(r"[/\\:*?\"<>|,()'!?、，。；：！？（）【】《》]")
_SPACE_RE = re.compile(r"[\s.]+")
_DASH_RE = re.compile(r"-+")

_ALIAS_FOLD = {
    "İ": "i",
    "Ş": "ş",
    "Ğ": "ğ",
    "Ü": "ü",
    "Ö": "ö",
    "Ç": "ç",
}

# Linux 单个文件名分量上限 255 字节（NAME_MAX）；中文 UTF-8 每字 3 字节，
# LLM 输出的长主张/长标题直接做文件名会超上限（OSError Errno 36）。
# 留足日期后缀 / 冲突后缀 / .md 的余量，slug 本体统一截到 180 字节。
MAX_SLUG_BYTES = 180


def clamp_slug_bytes(slug: str, max_bytes: int = MAX_SLUG_BYTES) -> str:
    """按 UTF-8 字节数截断 slug（字符边界安全，去掉尾部连字符，保非空）。"""
    raw = (slug or "").encode("utf-8")
    if not raw:
        return "untitled"
    if len(raw) <= max_bytes:
        return slug
    cut = raw[:max_bytes].decode("utf-8", errors="ignore").rstrip("-")
    return cut or "untitled"


def compute_slug(text: str, preserve_case: bool = False) -> str:
    """把任意标题转换为 Obsidian 友好的文件名主干。"""
    if not text or not text.strip():
        return "untitled"
    trimmed = text.strip()
    cleaned = _INVALID_RE.sub("", _CONTROL_RE.sub("", trimmed))
    if not cleaned:
        return f"untitled-{int(time.time() * 1000)}"
    dashed = _DASH_RE.sub("-", _SPACE_RE.sub("-", cleaned)).strip("-")
    if not dashed:
        return f"untitled-{int(time.time() * 1000)}"
    return dashed if preserve_case else dashed.lower()


def alias_key(raw: str) -> str:
    """用于比较“两个名字是否指同一事物”的键。"""
    text = unicodedata.normalize("NFC", (raw or "").strip())
    text = "".join(_ALIAS_FOLD.get(ch, ch) for ch in text)
    return text.casefold()


def slug_keys(name: str, aliases: Sequence[str] | Iterable[str] = ()) -> set[str]:
    """标题 + 全部别名折叠成一组 slug 比较键。"""
    keys: set[str] = set()
    for raw in (name, *list(aliases or [])):
        if not isinstance(raw, str):
            continue
        folded = alias_key(raw)
        if not folded:
            continue
        key = compute_slug(folded)
        if key and key != "untitled":
            keys.add(key)
    return keys


def filter_redundant_aliases(
    page_filename: str,
    candidates: Sequence[str],
    used_elsewhere: Iterable[str] = (),
    min_length: int = 2,
) -> list[str]:
    """
    过滤无意义的别名：
    - 与页面自身文件名相同（Obsidian 本来就能解析，无需别名）；
    - 已被其他页面占用（避免 wikilink 歧义）；
    - 长度低于下限或批内重复。
    """
    file_key = alias_key(re.sub(r"\.md$", "", page_filename or "", flags=re.I))
    occupied = {alias_key(a) for a in used_elsewhere if isinstance(a, str) and a.strip()}
    seen: set[str] = set()
    out: list[str] = []
    for alias in candidates:
        if not isinstance(alias, str):
            continue
        trimmed = alias.strip()
        if len(trimmed) < min_length:
            continue
        key = alias_key(trimmed)
        if not key or key == file_key or key in occupied or key in seen:
            continue
        seen.add(key)
        out.append(trimmed)
    return out


def unique_slug(base: str, taken: Iterable[str]) -> str:
    """同名文件冲突时追加 `-2`、`-3`…，保持可读。"""
    taken_set = {str(t).lower() for t in taken}
    slug = clamp_slug_bytes(compute_slug(base) or "concept")
    if slug.lower() not in taken_set:
        return slug
    idx = 2
    while f"{slug}-{idx}".lower() in taken_set:
        idx += 1
    return f"{slug}-{idx}"

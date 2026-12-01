"""
YAML Frontmatter parser, serializer, and merger aligned with GD4AI/obsidian-llm-wiki.

Key invariants:
- Canonical key order: type, created, updated, sources, tags, aliases, reviewed,
  contradictions, source_file, content_hash.
- Unknown user-authored frontmatter lines are preserved (passthrough).
- `created` is immutable after birth; `updated` is stamped programmatically on write.
- Wikilinks in YAML lists are ALWAYS double-quoted (`- "[[sources/slug]]"`) so
  Obsidian's Properties panel never misparses `[[...]]` as a nested YAML flow sequence.
"""
from __future__ import annotations

import hashlib
import re
from datetime import date, datetime
from typing import Any, Optional

import yaml

CANONICAL_FRONTMATTER_KEYS: tuple[str, ...] = (
    "type",
    "created",
    "updated",
    "sources",
    "tags",
    "aliases",
    "reviewed",
    "contradictions",
    "source_file",
    "content_hash",
)

_LIST_KEYS = {"sources", "tags", "aliases", "contradictions"}
_CANONICAL_SET = set(CANONICAL_FRONTMATTER_KEYS)
_FRONTMATTER_RE = re.compile(r"\A\ufeff?---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", re.DOTALL)


def today_str() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def compute_content_hash(text: str) -> str:
    """Compute canonical short SHA-256 content hash (`sha256:<16-hex>`)."""
    digest = hashlib.sha256((text or "").encode("utf-8")).hexdigest()[:16]
    return f"sha256:{digest}"


def _coerce_date_str(val: Any) -> str:
    if isinstance(val, datetime):
        return val.strftime("%Y-%m-%d")
    if isinstance(val, date):
        return val.strftime("%Y-%m-%d")
    return str(val).strip()


def _coerce_bool(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, str):
        return val.strip().lower() in {"true", "yes", "1", "on"}
    return bool(val)


def _coerce_str_list(val: Any) -> list[str]:
    if val is None:
        return []
    if isinstance(val, str):
        s = val.strip()
        return [s] if s else []
    if isinstance(val, list):
        out: list[str] = []
        for item in val:
            # Handle unquoted [[foo]] parsed by PyYAML as nested list [['foo']]
            if isinstance(item, list):
                flat = _flatten_nested_wikilink(item)
                if flat:
                    out.append(flat)
            elif item is not None:
                s = str(item).strip()
                if s:
                    out.append(s)
        return out
    return [str(val).strip()]


def _flatten_nested_wikilink(item: list) -> str:
    if len(item) == 1 and isinstance(item[0], list) and len(item[0]) == 1:
        return f"[[{str(item[0][0]).strip()}]]"
    if len(item) == 1:
        return f"[[{str(item[0]).strip()}]]"
    return ""


def _regex_fallback_parse(raw_yaml: str) -> dict[str, Any]:
    """Best-effort line parser when user-edited YAML contains malformed syntax."""
    data: dict[str, Any] = {}
    current_key: Optional[str] = None
    for line in raw_yaml.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m_item = re.match(r"^\s+-\s+(.*)$", line)
        if m_item and current_key:
            val = m_item.group(1).strip().strip('"').strip("'")
            existing = data.get(current_key)
            if not isinstance(existing, list):
                existing = []
                data[current_key] = existing
            if val:
                existing.append(val)
            continue
        m_kv = re.match(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$", line)
        if m_kv:
            key = m_kv.group(1).strip()
            val = m_kv.group(2).strip()
            current_key = key
            if not val:
                data[key] = []
            elif val.startswith("[") and val.endswith("]"):
                inner = val[1:-1].strip()
                if inner.startswith("[") and inner.endswith("]"):
                    data[key] = [val]
                else:
                    data[key] = [x.strip().strip('"').strip("'") for x in inner.split(",") if x.strip()]
            else:
                data[key] = val.strip('"').strip("'")
    return data


def _extract_passthrough_lines(raw_yaml: str) -> list[str]:
    """Preserve raw YAML blocks for non-canonical keys verbatim."""
    passthrough: list[str] = []
    capturing = False
    for line in raw_yaml.splitlines():
        if not line.strip():
            if capturing:
                passthrough.append(line)
            continue
        if not line[0].isspace() and not line.startswith("#"):
            m_key = re.match(r"^([A-Za-z0-9_-]+)\s*:", line)
            if m_key:
                key = m_key.group(1)
                if key not in _CANONICAL_SET:
                    capturing = True
                    passthrough.append(line)
                else:
                    capturing = False
                continue
        if capturing:
            passthrough.append(line)
    # Trim trailing blank lines
    while passthrough and not passthrough[-1].strip():
        passthrough.pop()
    return passthrough


def parse_frontmatter_with_passthrough(content: str) -> tuple[dict[str, Any], str, list[str]]:
    """Parse YAML frontmatter, returning `(meta_dict, body_without_frontmatter, passthrough_lines)`."""
    if not content:
        return {}, "", []
    text = content.lstrip("\ufeff")
    match = _FRONTMATTER_RE.match(text)
    if not match:
        return {}, text, []

    raw_yaml = match.group(1)
    body = text[match.end():]
    passthrough = _extract_passthrough_lines(raw_yaml)

    try:
        parsed = yaml.safe_load(raw_yaml)
        if not isinstance(parsed, dict):
            parsed = {}
    except Exception:
        parsed = _regex_fallback_parse(raw_yaml)

    meta: dict[str, Any] = {}
    for k, v in parsed.items():
        key = str(k).strip()
        if key in _LIST_KEYS:
            meta[key] = _coerce_str_list(v)
        elif key == "reviewed":
            meta[key] = _coerce_bool(v)
        elif key in ("created", "updated"):
            meta[key] = _coerce_date_str(v)
        elif v is not None:
            meta[key] = str(v).strip() if not isinstance(v, (bool, int, float)) else v

    return meta, body, passthrough


def parse_frontmatter(content: str) -> tuple[dict[str, Any], str]:
    """Parse YAML frontmatter, returning `(meta_dict, body_without_frontmatter)`."""
    meta, body, _ = parse_frontmatter_with_passthrough(content)
    return meta, body


def _yaml_quote_str(s: str, force_quote: bool = False) -> str:
    val = str(s).replace("\r", " ").replace("\n", " ").strip()
    needs_quote = force_quote or (
        not val
        or "[[" in val
        or "]]" in val
        or any(ch in val for ch in (":", "#", "{", "}", "[", "]", ",", "&", "*", "?", "|", ">", "'", '"', "%", "@", "`"))
        or val.lower() in {"true", "false", "null", "yes", "no", "on", "off", "~"}
        or val[0] in ("-", " ", "!")
    )
    if needs_quote:
        escaped = val.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return val


def normalize_source_ref(ref: str) -> str:
    """Ensure a source reference is formatted as `[[sources/<slug>]]` (or preserved if already wikilinked)."""
    s = (ref or "").strip()
    if not s:
        return ""
    if s.startswith("[[") and s.endswith("]]"):
        return s
    if s.startswith("sources/"):
        return f"[[{s}]]"
    return f"[[sources/{s}]]"


def _dedup_preserve(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        s = str(item).strip()
        if not s:
            continue
        key = s.lower()
        if key not in seen:
            seen.add(key)
            out.append(s)
    return out


def serialize_frontmatter(
    meta: dict[str, Any],
    body: str,
    passthrough_lines: Optional[list[str]] = None,
) -> str:
    """Serialize frontmatter in canonical key order + body, quoting all `[[...]]` list items."""
    lines: list[str] = ["---"]
    emitted_keys: set[str] = set()

    for key in CANONICAL_FRONTMATTER_KEYS:
        if key not in meta or meta[key] is None:
            continue
        val = meta[key]
        if key in _LIST_KEYS:
            items = _dedup_preserve(_coerce_str_list(val))
            if not items and key in ("contradictions", "sources"):
                continue
            emitted_keys.add(key)
            if not items:
                lines.append(f"{key}: []")
            else:
                lines.append(f"{key}:")
                for item in items:
                    force_q = key in ("sources", "aliases", "contradictions") or "[[" in item
                    lines.append(f"  - {_yaml_quote_str(item, force_quote=force_q)}")
        elif key == "reviewed":
            emitted_keys.add(key)
            lines.append(f"reviewed: {'true' if _coerce_bool(val) else 'false'}")
        elif key in ("created", "updated"):
            s = _coerce_date_str(val)
            if s:
                emitted_keys.add(key)
                lines.append(f"{key}: {s}")
        elif key in ("source_file", "content_hash"):
            s = str(val).strip()
            if s:
                emitted_keys.add(key)
                lines.append(f"{key}: {_yaml_quote_str(s, force_quote=True)}")
        else:
            s = str(val).strip()
            if s:
                emitted_keys.add(key)
                lines.append(f"{key}: {_yaml_quote_str(s)}")

    # Preserve passthrough lines from original file
    passthrough_keys: set[str] = set()
    if passthrough_lines:
        for pl in passthrough_lines:
            lines.append(pl)
            m = re.match(r"^([A-Za-z0-9_-]+)\s*:", pl)
            if m:
                passthrough_keys.add(m.group(1))

    # Also emit any extra non-canonical keys explicitly passed in `meta`
    for k, v in meta.items():
        if k in _CANONICAL_SET or k in passthrough_keys or v is None:
            continue
        if isinstance(v, list):
            lines.append(f"{k}:")
            for item in v:
                lines.append(f"  - {_yaml_quote_str(str(item), force_quote=('[[' in str(item)))}")
        elif isinstance(v, bool):
            lines.append(f"{k}: {'true' if v else 'false'}")
        else:
            lines.append(f"{k}: {_yaml_quote_str(str(v))}")

    lines.append("---")
    clean_body = (body or "").lstrip("\r\n").rstrip()
    if clean_body:
        return "\n".join(lines) + "\n\n" + clean_body + "\n"
    return "\n".join(lines) + "\n"


def merge_frontmatter(
    existing_content: str,
    source_ref: str = "",
    new_tags: Optional[list[str]] = None,
    new_aliases: Optional[list[str]] = None,
    contradicted_by: Optional[str] = None,
    page_type: Optional[str] = None,
    extra_fields: Optional[dict[str, Any]] = None,
) -> tuple[dict[str, Any], str, list[str]]:
    """
    Merge new metadata into an existing page's frontmatter.

    - Preserves `created` (never overwritten) and `reviewed` lock.
    - Unions `sources`, `tags`, `aliases`, `contradictions`.
    - Updates `updated` to today's date.
    - Preserves unknown user passthrough lines.
    """
    meta, body, passthrough = parse_frontmatter_with_passthrough(existing_content)
    today = today_str()

    if page_type and not meta.get("type"):
        meta["type"] = page_type
    elif not meta.get("type"):
        meta["type"] = "concept"

    if not meta.get("created"):
        meta["created"] = today
    meta["updated"] = today

    sources = _coerce_str_list(meta.get("sources"))
    if source_ref:
        norm_ref = normalize_source_ref(source_ref)
        if norm_ref:
            sources.append(norm_ref)
    if sources:
        meta["sources"] = _dedup_preserve(sources)

    tags = _coerce_str_list(meta.get("tags"))
    if new_tags:
        tags.extend(t.strip() for t in new_tags if t and str(t).strip())
    if tags:
        meta["tags"] = _dedup_preserve(tags)

    aliases = _coerce_str_list(meta.get("aliases"))
    if new_aliases:
        aliases.extend(a.strip() for a in new_aliases if a and str(a).strip())
    meta["aliases"] = _dedup_preserve(aliases)

    meta["reviewed"] = _coerce_bool(meta.get("reviewed", False))

    contradictions = _coerce_str_list(meta.get("contradictions"))
    if contradicted_by:
        contradictions.append(contradicted_by.strip())
    if contradictions:
        meta["contradictions"] = _dedup_preserve(contradictions)

    if extra_fields:
        for k, v in extra_fields.items():
            if k in ("created", "reviewed") and k in meta:
                continue
            meta[k] = v

    return meta, body, passthrough


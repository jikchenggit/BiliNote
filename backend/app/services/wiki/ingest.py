"""
摄入算子：把不可变的原始课件编译成结构化双链 Wiki 词条。

对应 obsidian-llm-wiki 的：
- `src/wiki/source-analyzer.ts`   —— 多轮抽取（每轮都有 entities + concepts）
- `src/wiki/page-factory/*`       —— 路径解析 / 去重 / 新建 / 合并 / 审阅页追加
- `src/wiki/engine-internals/index-generator.ts` —— index.md 生成
- `src/wiki/engine-internals/log-writer.ts`      —— log.md 审计

与插件一致的五条硬约束：
1. **原始课件不可变**：抽取只读取它，从不写回；
2. **去重分两级**：先按 slug/别名键做确定性匹配，再交给 LLM 做语义消解；
3. **`reviewed: true` 的词条只追加不覆盖**：正文一字不改，新信息追加到文末；
4. **引用逐字且程序化注入**：`## 来源提及` 章节由代码写入，大模型无法伪造引用格式；
5. **frontmatter 由代码裁定**：模型写的 frontmatter 只作参考，落地时按规范重写。
"""
from __future__ import annotations

import re
import threading
from contextlib import nullcontext
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional, Sequence

from .frontmatter import (
    compute_content_hash,
    parse_frontmatter_with_passthrough,
    serialize_frontmatter,
    today_str,
)
from .llm import LlmGateway
from app.utils.thinking import strip_thinking
from .prompts import (
    SECTION_LABELS,
    ANALYZE_SOURCE_PROMPT,
    APPEND_REVIEWED_PAGE_PROMPT,
    GENERATE_CONCEPT_PAGE_PROMPT,
    GENERATE_ENTITY_PAGE_PROMPT,
    GENERATE_SOURCE_PAGE_PROMPT,
    MERGE_PAGE_PROMPT,
    RESOLVE_ENTITY_DEDUP_PROMPT,
    build_system_prompt,
    render,
)
from .slug import alias_key, compute_slug, filter_redundant_aliases, slug_keys, unique_slug
from .store import (
    CATEGORY_TO_FOLDER,
    WikiPageRecord,
    append_log_entry,
    build_contradiction_content,
    contradiction_file_name,
    inject_mentions_section,
    list_all_pages,
    load_page_record,
    regenerate_index_file,
    register_dedup_entry,
    stamp_source_page_head,
    write_page_file,
)

# 每轮抽取的最大条目数
DEFAULT_BATCH_SIZE = 6
# 每份课件的最大抽取轮数
DEFAULT_MAX_ROUNDS = 8
# 单轮送入模型的正文字符上限
CHUNK_CHARS = 14000

ProgressFn = Callable[[str, int, str], None]


@dataclass
class IngestItem:
    """从课件中抽取出的一个实体或概念。"""

    name: str
    type: str
    summary: str = ""
    aliases: list[str] = field(default_factory=list)
    mentions: list[str] = field(default_factory=list)
    related_entities: list[str] = field(default_factory=list)
    related_concepts: list[str] = field(default_factory=list)
    coverage: str = "discussed"
    kind: str = "entity"  # entity | concept


@dataclass
class IngestResult:
    """一次摄入的结果。"""

    source_page: str = ""
    created: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)
    contradictions: list[str] = field(default_factory=list)
    skipped: bool = False
    reason: str = ""
    extracted: int = 0


def _as_list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value.strip()] if value.strip() else []
    if isinstance(value, list):
        return [str(v).strip() for v in value if str(v).strip()]
    return []


def _item_from_raw(raw: dict[str, Any], kind: str) -> Optional[IngestItem]:
    name = str(raw.get("name") or "").strip()
    if not name:
        return None
    mentions = _as_list(raw.get("mentions_in_source"))
    provenance = raw.get("mentions_with_provenance")
    if isinstance(provenance, list):
        for entry in provenance:
            if isinstance(entry, dict):
                quote = str(entry.get("quote") or "").strip()
                if quote and quote not in mentions:
                    mentions.append(quote)
            elif isinstance(entry, str) and entry.strip() and entry.strip() not in mentions:
                mentions.append(entry)
    return IngestItem(
        name=name,
        type=str(raw.get("type") or ("product" if kind == "entity" else "term")).strip(),
        summary=str(raw.get("summary") or "").strip(),
        aliases=_as_list(raw.get("aliases")),
        mentions=mentions,
        related_entities=_as_list(raw.get("related_entities")),
        related_concepts=_as_list(raw.get("related_concepts")),
        coverage=str(raw.get("coverage") or "discussed").strip(),
        kind=kind,
    )


# 逐字校验前统一去掉 Markdown 装饰字符（加粗/行内代码等），避免格式差异误杀真实引用
_MD_DECOR_RE = re.compile(r"[*`_]+")


def _norm_for_verbatim(text: str) -> str:
    """空白归一 + 去 Markdown 装饰 + casefold，用于逐字子串比对。"""
    return re.sub(r"\s+", " ", _MD_DECOR_RE.sub("", text or "")).strip().casefold()


def _verbatim_mentions(mentions: Sequence[str], source_text: str) -> list[str]:
    """
    只保留在原文中逐字出现的引用（容忍空白/大小写/Markdown 装饰差异）。

    抽取模型可能把自身思考过程（thinking / CoT）或改写句子当成
    `mentions_in_source` 输出；这些文本不在原文里，必须在此丢弃，
    否则会经 `inject_mentions_section` 以「逐字引用」名义污染 Wiki。
    含省略号的引用按片段逐段校验。
    """
    haystack = _norm_for_verbatim(source_text)
    if not haystack:
        return []
    kept: list[str] = []
    seen: set[str] = set()
    for quote in mentions:
        original = (quote or "").strip()
        needle = _norm_for_verbatim(original)
        if not original or not needle or needle in seen:
            continue
        parts = [p.strip() for p in re.split(r"(?:\.{3,}|…+)", needle) if p.strip()]
        if parts and all(p in haystack for p in parts):
            seen.add(needle)
            kept.append(original)
    return kept


def _chunk_text(text: str, size: int = CHUNK_CHARS) -> list[str]:
    """按段落切块，尽量不切断句子。"""
    text = (text or "").strip()
    if not text:
        return []
    chunks: list[str] = []
    current: list[str] = []
    length = 0
    for para in re.split(r"\n{2,}", text):
        piece = para.strip()
        if not piece:
            continue
        if length + len(piece) > size and current:
            chunks.append("\n\n".join(current))
            current = []
            length = 0
        current.append(piece)
        length += len(piece) + 2
    if current:
        chunks.append("\n\n".join(current))
    return chunks


def _extract_items(
    gateway: LlmGateway,
    source_name: str,
    content: str,
    *,
    batch_size: int = DEFAULT_BATCH_SIZE,
    max_rounds: int = DEFAULT_MAX_ROUNDS,
    progress: ProgressFn | None = None,
    should_continue: Callable[[], bool] | None = None,
    focus: str = "",
) -> tuple[list[IngestItem], str, str]:
    """
    多轮抽取：每轮都要求模型同时给出 entities 与 concepts。

    `focus` 用于覆盖默认的抽取范围说明（问答沉淀时提示语料是「问答」而非「课件」）。

    返回 (条目列表, 课件标题, 整体摘要)。
    """
    chunks = _chunk_text(content)
    if not chunks:
        return [], source_name, ""

    granularity = focus or "提取值得长期沉淀的实体与概念；只在一句话中顺带出现的条目可以忽略。"

    items: list[IngestItem] = []
    seen_keys: set[str] = set()
    source_title = source_name
    summary = ""

    for round_index, chunk in enumerate(chunks[:max_rounds]):
        if should_continue is not None and not should_continue():
            break
        if progress:
            # 进度全程单调递增（compiling 40 → analyzing 45~61 → writing 62~85），
            # 不得回退，否则前端进度条与阶段步进器看似不同步
            progress("analyzing", 45 + min(round_index, 4) * 4,
                     f"正在解析课件第 {round_index + 1}/{min(len(chunks), max_rounds)} 段...")
        already = "、".join(i.name for i in items) or "（无）"
        prompt = render(
            ANALYZE_SOURCE_PROMPT,
            {
                "source_name": source_name,
                "content": chunk,
                "granularity": granularity,
                "batch_size": batch_size,
            },
        )
        prompt += f"\n\n**已经提取过的条目（不要重复）：** {already}"
        if round_index == 0:
            prompt += "\n\n这是第一轮，请在 JSON 中给出 `source_title` 与 `summary`。"
        else:
            prompt += "\n\n这是后续轮次，**不要**输出 `source_title` 与 `summary` 字段。"

        # 推理模型（MiniMax-M 等）的思考 token 计入 max_tokens，预留双倍余量；
        # 不设 default：JSON 解析失败直接报错让任务显式失败（可重试），
        # 不再静默当成「未提取到词条」。MinerU 转出的 Markdown 同样走这里。
        data = gateway.json(
            [{"role": "user", "content": prompt}],
            temperature=0.2,
            max_tokens=16000,
        )
        if not isinstance(data, dict):
            continue
        if round_index == 0:
            source_title = str(data.get("source_title") or source_name).strip() or source_name
            summary = str(data.get("summary") or "").strip()

        for kind in ("entities", "concepts"):
            raw_items = data.get(kind)
            if not isinstance(raw_items, list):
                continue
            for raw in raw_items:
                if not isinstance(raw, dict):
                    continue
                item = _item_from_raw(raw, "entity" if kind == "entities" else "concept")
                if item is None:
                    continue
                # 引用必须逐字命中原文（含未送入本轮的后续分段），防 thinking/改写混入
                item.mentions = _verbatim_mentions(item.mentions, content)
                key = alias_key(item.name)
                if not key or key in seen_keys:
                    continue
                seen_keys.add(key)
                items.append(item)

    return items, source_title, summary


def _existing_slug_keys(pages: Sequence[WikiPageRecord]) -> dict[str, WikiPageRecord]:
    """建立 slug/别名键 → 词条 的索引（确定性去重的第一级）。"""
    index: dict[str, WikiPageRecord] = {}
    for rec in pages:
        for key in slug_keys(rec.title or rec.slug, rec.aliases):
            index.setdefault(key, rec)
        index.setdefault(compute_slug(rec.slug), rec)
    return index


def _resolve_existing_page(
    item: IngestItem,
    pages: Sequence[WikiPageRecord],
    gateway: LlmGateway,
    system_prompt: str,
) -> Optional[WikiPageRecord]:
    """
    两级去重：
    1. slug / 别名键命中 → 直接认定为同一词条；
    2. 未命中时交给 LLM 做语义消解（译名、缩写、换一种说法）。
    """
    if not pages:
        return None
    index = _existing_slug_keys(pages)
    for key in slug_keys(item.name, item.aliases):
        if key in index:
            return index[key]

    listing = "\n".join(
        f"- {rec.rel_path} — {rec.title}"
        + (f" | aliases: {' / '.join(rec.aliases)}" if rec.aliases else "")
        for rec in pages[:120]
    )
    prompt = render(
        RESOLVE_ENTITY_DEDUP_PROMPT,
        {
            "existing_pages": listing,
            "entity_name": item.name,
            "entity_type": item.type,
            "entity_summary": item.summary[:600],
        },
    )
    try:
        data = gateway.json(
            [{"role": "system", "content": system_prompt}, {"role": "user", "content": prompt}],
            temperature=0.0,
            max_tokens=2000,
            default={},
        )
    except Exception:
        return None
    if not isinstance(data, dict) or not data.get("match"):
        return None
    path = str(data.get("path") or "").strip().replace("\\", "/")
    if not path:
        return None
    clean = path[:-3] if path.lower().endswith(".md") else path
    for rec in pages:
        if rec.rel_path == clean or rec.file_path.as_posix().endswith(clean):
            return rec
    return None


def _resolve_aliases(
    item: IngestItem,
    folder: str,
    slug: str,
    existing: Optional[WikiPageRecord],
    pages: Sequence[WikiPageRecord],
    llm_aliases: Sequence[str] = (),
) -> list[str]:
    """
    计算词条别名。

    插件规则：**别名不得为空**（没有自然别名时用标题本身），
    且别名不得与其它词条的标题/别名冲突（否则 `[[X]]` 解析会歧义）。
    """
    claimed: list[str] = []
    for rec in pages:
        if existing is not None and rec.rel_path == existing.rel_path:
            continue
        claimed.append(rec.title or rec.slug)
        claimed.extend(rec.aliases)

    candidates = list(dict.fromkeys([*item.aliases, *llm_aliases]))
    filtered = filter_redundant_aliases(slug, candidates, claimed, min_length=2)
    if not filtered:
        # 没有自然别名时用标题本身兜底，保证 aliases 字段非空。
        fallback = item.name.strip()
        if fallback and alias_key(fallback) != alias_key(slug):
            filtered = [fallback]
    return filtered


def _extract_llm_frontmatter(raw: str) -> tuple[dict[str, Any], str]:
    """从模型输出里分离 frontmatter 与正文（模型可能不写 frontmatter）。"""
    meta, body, _ = parse_frontmatter_with_passthrough(raw)
    return meta, body


def _strip_body_fences(body: str) -> str:
    """去掉模型偶尔加上的 ```markdown 围栏。"""
    stripped = body.strip()
    if stripped.startswith("```"):
        stripped = re.sub(r"^```[a-zA-Z]*\s*\n?", "", stripped)
        stripped = re.sub(r"\n?```\s*$", "", stripped)
    return stripped.strip()


def _build_body_with_mentions(
    body: str,
    mentions: Sequence[str],
    source_rel_path: str,
) -> str:
    """程序化注入「来源提及」章节（逐字引用由代码写入，模型无法伪造）。"""
    return inject_mentions_section(body, list(mentions), source_rel_path)


def _create_page(
    store: Path,
    item: IngestItem,
    folder: str,
    source_rel_path: str,
    gateway: LlmGateway,
    system_prompt: str,
    pages: Sequence[WikiPageRecord],
    today: str,
) -> Optional[Path]:
    """新建词条：模型只负责正文，frontmatter 由代码裁定。"""
    is_entity = item.kind == "entity"
    template = GENERATE_ENTITY_PAGE_PROMPT if is_entity else GENERATE_CONCEPT_PAGE_PROMPT
    slug = unique_slug(compute_slug(item.name) or "concept", [p.slug for p in pages])
    prompt = render(
        template,
        {
            "entity_name": item.name,
            "concept_name": item.name,
            "entity_type": item.type,
            "concept_type": item.type,
            "entity_summary": item.summary,
            "concept_summary": item.summary,
            "extraction_aliases": "、".join(item.aliases) if item.aliases else "无",
            "related_entities": "、".join(item.related_entities) or "无",
            "related_concepts": "、".join(item.related_concepts) or "无",
            "related_content": "无（这是新词条）",
            "merge_strategy": "这是新词条，不需要合并。",
            "date": today,
            "source_file": source_rel_path,
            "section_description": SECTION_LABELS["description"],
            "section_definition": SECTION_LABELS["definition"],
            "section_key_characteristics": SECTION_LABELS["key_characteristics"],
            "section_applications": SECTION_LABELS["applications"],
            "section_related_entities": SECTION_LABELS["related_entities"],
            "section_related_concepts": SECTION_LABELS["related_concepts"],
        },
    )
    raw = gateway.chat(
        [{"role": "system", "content": system_prompt}, {"role": "user", "content": prompt}],
        temperature=0.2,
        max_tokens=16000,
    )
    llm_meta, llm_body = _extract_llm_frontmatter(raw)
    body = _strip_body_fences(llm_body) or _strip_body_fences(raw)
    body = _build_body_with_mentions(body, item.mentions, source_rel_path)

    aliases = _resolve_aliases(item, folder, slug, None, pages, _as_list(llm_meta.get("aliases")))
    meta = {
        "type": item.kind,
        "created": today,
        "updated": today,
        "sources": [f"[[{source_rel_path}]]"],
        "tags": [item.type] if item.type else [],
        "aliases": aliases,
        "reviewed": False,
    }
    target_dir = store / "wiki" / folder
    target_dir.mkdir(parents=True, exist_ok=True)
    file_path = target_dir / f"{slug}.md"
    write_page_file(file_path, meta, body)
    return file_path


def _merge_page(
    store: Path,
    rec: WikiPageRecord,
    item: IngestItem,
    source_rel_path: str,
    gateway: LlmGateway,
    system_prompt: str,
) -> Optional[Path]:
    """把新信息融合进已有词条（保留 created，合并 sources/tags/aliases）。"""
    prompt = render(
        MERGE_PAGE_PROMPT,
        {
            "page_name": rec.title or rec.slug,
            "page_type": rec.category,
            "existing_body": rec.body.strip(),
            "new_source": source_rel_path,
            "item_summary": item.summary,
            "key_details": "\n".join(f"- {m}" for m in item.mentions) or "（无逐字摘录）",
            "related_entities": "、".join(item.related_entities) or "无",
            "related_concepts": "、".join(item.related_concepts) or "无",
        },
    )
    raw = gateway.chat(
        [{"role": "system", "content": system_prompt}, {"role": "user", "content": prompt}],
        temperature=0.2,
        max_tokens=16000,
    )
    _llm_meta, llm_body = _extract_llm_frontmatter(raw)
    merged_body = _strip_body_fences(llm_body) or _strip_body_fences(raw)
    if not merged_body:
        return None
    if merged_body.strip() == "NO_NEW_CONTENT":
        merged_body = rec.body.strip()
    merged_body = _build_body_with_mentions(merged_body, item.mentions, source_rel_path)

    today = today_str()
    sources = list(rec.sources)
    source_ref = f"[[{source_rel_path}]]"
    if source_ref not in sources:
        sources.append(source_ref)
    tags = list(rec.tags)
    if item.type and item.type not in tags:
        tags.append(item.type)
    aliases = list(rec.aliases)
    for alias in _resolve_aliases(item, rec.folder, rec.slug, rec, [], _as_list(rec.frontmatter.get("aliases"))):
        if alias_key(alias) not in {alias_key(a) for a in aliases}:
            aliases.append(alias)

    meta = {
        "type": rec.category if rec.category in ("entity", "concept") else rec.frontmatter.get("type") or "concept",
        "created": rec.created or today,
        "updated": today,
        "sources": sources,
        "tags": tags,
        "aliases": aliases,
        "reviewed": rec.reviewed,
    }
    if rec.contradictions:
        meta["contradictions"] = rec.contradictions
    write_page_file(rec.file_path, meta, merged_body)
    return rec.file_path


def _append_to_reviewed_page(
    rec: WikiPageRecord,
    item: IngestItem,
    source_rel_path: str,
    gateway: LlmGateway,
    system_prompt: str,
) -> Optional[Path]:
    """
    审阅过的词条**只追加**：正文一字不改，新信息追加到文末。

    与插件的差别：插件让模型复述全文再落盘，本实现只让模型产出「新增块」，
    由代码拼接，从而在机制上保证审阅内容不可能被改写。
    """
    prompt = render(
        APPEND_REVIEWED_PAGE_PROMPT,
        {
            "existing_body": rec.body.strip(),
            "new_source": source_rel_path,
            "item_summary": item.summary,
            "key_details": "\n".join(f"- {m}" for m in item.mentions) or "（无逐字摘录）",
        },
    )
    raw = gateway.chat(
        [{"role": "system", "content": system_prompt}, {"role": "user", "content": prompt}],
        temperature=0.2,
        max_tokens=8000,
    )
    _llm_meta, llm_body = _extract_llm_frontmatter(raw)
    addition = _strip_body_fences(llm_body) or _strip_body_fences(raw)
    if not addition or addition.strip() == "NO_NEW_CONTENT":
        return None

    today = today_str()
    sources = list(rec.sources)
    source_ref = f"[[{source_rel_path}]]"
    if source_ref not in sources:
        sources.append(source_ref)
    aliases = list(rec.aliases)
    for alias in _resolve_aliases(item, rec.folder, rec.slug, rec, [], ()):
        if alias_key(alias) not in {alias_key(a) for a in aliases}:
            aliases.append(alias)

    meta = {
        "type": rec.frontmatter.get("type") or rec.category or "concept",
        "created": rec.created or today,
        "updated": today,
        "sources": sources,
        "tags": list(rec.tags),
        "aliases": aliases,
        "reviewed": True,
    }
    if rec.contradictions:
        meta["contradictions"] = rec.contradictions

    body = rec.body.rstrip()
    block = f"\n\n## {SECTION_LABELS['new_information']}（{source_rel_path}）\n\n{addition.strip()}\n"
    write_page_file(rec.file_path, meta, body + block)
    return rec.file_path


def _create_source_page(
    store: Path,
    slug: str,
    source_name: str,
    source_title: str,
    source_summary: str,
    items: Sequence[IngestItem],
    created_paths: Sequence[str],
    gateway: LlmGateway,
    system_prompt: str,
    raw_rel_path: str,
    content_hash: str,
    tags: Sequence[str],
) -> Optional[Path]:
    """生成来源摘要页（`sources/`），并用代码重写头部（标题 / 原文件 / 摄入日期）。"""
    today = today_str()
    prompt = render(
        GENERATE_SOURCE_PAGE_PROMPT,
        {
            "source_title": source_title or source_name,
            "content": (source_summary or "")[:4000],
            "analysis": "、".join(f"{i.name}（{i.kind}）" for i in items),
            "created_pages_list": "\n".join(f"- [[{p}]]" for p in created_paths) or "（无）",
            "date": today,
            "source_tags": ", ".join(tags),
            "section_core_content": SECTION_LABELS["core_content"],
            "section_key_entities": SECTION_LABELS["key_entities"],
            "section_key_concepts": SECTION_LABELS["key_concepts"],
            "section_main_points": SECTION_LABELS["main_points"],
        },
    )
    raw = gateway.chat(
        [{"role": "system", "content": system_prompt}, {"role": "user", "content": prompt}],
        temperature=0.2,
        max_tokens=12000,
    )
    llm_meta, llm_body = _extract_llm_frontmatter(raw)
    body = _strip_body_fences(llm_body) or _strip_body_fences(raw)

    aliases = [a for a in _as_list(llm_meta.get("aliases")) if a.strip()]
    if not aliases:
        aliases = [source_name]

    meta = {
        "type": "source",
        "created": today,
        "updated": today,
        "tags": list(tags),
        "aliases": aliases,
        "reviewed": False,
        "source_file": raw_rel_path,
        "content_hash": content_hash,
    }
    target_dir = store / "wiki" / "sources"
    target_dir.mkdir(parents=True, exist_ok=True)
    file_path = target_dir / f"{slug}.md"
    content = serialize_frontmatter(meta, body)
    content = stamp_source_page_head(content, source_title or source_name, raw_rel_path, today)
    file_path.write_text(content, encoding="utf-8")
    return file_path


def _find_existing_source_page(store: Path, content_hash: str) -> Optional[WikiPageRecord]:
    """按内容哈希查已摄入过的同一份课件（幂等：重复上传不重复摄入）。"""
    if not content_hash:
        return None
    sources_dir = store / "wiki" / "sources"
    if not sources_dir.exists():
        return None
    for md_file in sorted(sources_dir.glob("*.md")):
        rec = load_page_record(md_file, "sources")
        if rec.content_hash and rec.content_hash == content_hash:
            return rec
    return None


def _record_contradiction(
    store: Path,
    page_rel_path: str,
    claim: str,
    existing_view: str,
    source_rel_path: str,
    today: str,
) -> Optional[str]:
    """写入矛盾记录页（幂等：同名文件已存在则跳过）。"""
    folder = CATEGORY_TO_FOLDER["contradiction"]
    target_dir = store / "wiki" / folder
    target_dir.mkdir(parents=True, exist_ok=True)
    file_name = contradiction_file_name(claim, today)
    file_path = target_dir / file_name
    if file_path.exists():
        return f"{folder}/{file_path.stem}"
    body = build_contradiction_content(
        claim=claim,
        existing_view=existing_view,
        resolution="",
        page_rel_path=page_rel_path,
        source_path=source_rel_path,
        date=today,
    )
    meta = {
        "type": "contradiction",
        "created": today,
        "updated": today,
        "tags": ["other"],
        "aliases": [claim[:40]],
        "reviewed": False,
        "sources": [f"[[{source_rel_path}]]"],
    }
    write_page_file(file_path, meta, body)
    return f"{folder}/{file_path.stem}"


def ingest_source(
    store: Path,
    source_name: str,
    content: str,
    gateway: LlmGateway,
    *,
    schema_text: str = "",
    raw_rel_path: str = "",
    source_tags: Sequence[str] = ("courseware",),
    batch_size: int = DEFAULT_BATCH_SIZE,
    max_rounds: int = DEFAULT_MAX_ROUNDS,
    progress: ProgressFn | None = None,
    should_continue: Callable[[], bool] | None = None,
    detect_contradictions: bool = True,
    force: bool = False,
    write_lock: Optional[threading.Lock] = None,
) -> IngestResult:
    """
    把一份原始课件摄入 Wiki。

    `should_continue` 返回 False 时中止（用于暂停/取消）。
    `force=True` 时跳过内容哈希去重，强制重新摄入。
    """
    result = IngestResult()
    today = today_str()
    system_prompt = build_system_prompt(schema_text)
    # 入库前剥离思考块（与笔记同口径）：防旧前端副本/兼容端点把 think 带进 Wiki；
    # 只清洗内存输入，不回写 raw 原件
    content = strip_thinking(content)
    content_hash = compute_content_hash(content)

    if not force:
        existing_source = _find_existing_source_page(store, content_hash)
        if existing_source is not None:
            result.skipped = True
            result.reason = "该课件内容已摄入（内容哈希一致）"
            result.source_page = existing_source.rel_path
            # 登记本次重复上传的原始文件名，让台账/看板能展示「已存在，已跳过」
            raw_name = Path(raw_rel_path).name if raw_rel_path else ""
            register_dedup_entry(store, content_hash, existing_source.rel_path, raw_name)
            return result

    if progress:
        progress("analyzing", 42, f"正在解析课件《{source_name}》...")
    items, source_title, source_summary = _extract_items(
        gateway,
        source_name,
        content,
        batch_size=batch_size,
        max_rounds=max_rounds,
        progress=progress,
        should_continue=should_continue,
    )
    result.extracted = len(items)
    if not items:
        result.reason = "未从课件中提取到值得沉淀的词条"
        return result

    # 写入阶段加课程写锁，避免并发摄入同一课程时写入/合并词条或重命名 slug 冲突；
    # 前面的解析与大模型抽取阶段在锁外并行执行。
    with (write_lock if write_lock is not None else nullcontext()):
        # 来源页 slug 先定下来：词条的 `sources:` 字段要在写入时就指向它，
        # 否则只能事后回填（插件也是先算 sourceSlug 再写词条）。
        # slug 用的是**去掉扩展名的文件名**（`lesson.md` → `lesson`），
        # 否则双链里会出现 `[[sources/lesson-md]]` 这种噪音。
        source_slug = unique_slug(
            compute_slug(Path(source_name).stem or source_name) or "source",
            [p.stem for p in (store / "wiki" / "sources").glob("*.md")],
        )
        source_rel = f"sources/{source_slug}"

        pages = list_all_pages(store)
        created: list[str] = []
        updated: list[str] = []

        for index, item in enumerate(items):
            if should_continue is not None and not should_continue():
                result.reason = "摄入被中止"
                break
            if progress:
                progress("writing", 62 + int(23 * index / max(len(items), 1)),
                         f"正在写入词条 {index + 1}/{len(items)}：{item.name}")
            pages = list_all_pages(store)
            existing = _resolve_existing_page(item, pages, gateway, system_prompt)

            if existing is None:
                folder = CATEGORY_TO_FOLDER.get(item.kind, "concepts")
                file_path = _create_page(
                    store,
                    item,
                    folder,
                    source_rel,
                    gateway,
                    system_prompt,
                    pages,
                    today,
                )
                if file_path is not None:
                    rec = load_page_record(file_path, folder)
                    created.append(rec.rel_path)
            else:
                if existing.reviewed:
                    file_path = _append_to_reviewed_page(existing, item, source_rel, gateway, system_prompt)
                    if file_path is not None:
                        updated.append(existing.rel_path)
                else:
                    file_path = _merge_page(store, existing, item, source_rel, gateway, system_prompt)
                    if file_path is not None:
                        updated.append(existing.rel_path)
                        if detect_contradictions:
                            conflict = _detect_contradiction(item, existing, gateway, system_prompt)
                            if conflict:
                                claim, existing_view = conflict
                                rel = _record_contradiction(
                                    store, existing.rel_path, claim, existing_view, source_rel, today
                                )
                                if rel:
                                    result.contradictions.append(rel)
                                    _stamp_contradiction_on_page(store, existing.rel_path, rel)

        # 来源页：正文里回填本次创建/更新的词条路径
        if progress:
            progress("source", 85, "正在生成来源摘要页...")
        source_file = _create_source_page(
            store,
            source_slug,
            source_name,
            source_title,
            source_summary,
            items,
            [*created, *updated],
            gateway,
            system_prompt,
            raw_rel_path or source_name,
            content_hash,
            source_tags,
        )
        if source_file is not None:
            result.source_page = source_rel
            register_dedup_entry(
                store,
                content_hash,
                source_rel,
                Path(raw_rel_path).name if raw_rel_path else "",
            )

        result.created = created
        result.updated = updated
        return result


def _stamp_contradiction_on_page(store: Path, page_rel_path: str, contradiction_rel: str) -> None:
    """在词条 frontmatter 的 `contradictions:` 列表里登记矛盾记录页。"""
    file_path = store / "wiki" / f"{page_rel_path}.md"
    if not file_path.exists():
        return
    content = file_path.read_text(encoding="utf-8", errors="replace")
    meta, body, passthrough = parse_frontmatter_with_passthrough(content)
    contradictions = list(meta.get("contradictions") or [])
    ref = f"[[{contradiction_rel}]]"
    if ref not in contradictions:
        contradictions.append(ref)
    meta["contradictions"] = contradictions
    write_page_file(file_path, meta, body, passthrough_lines=passthrough)


def _detect_contradiction(
    item: IngestItem,
    rec: WikiPageRecord,
    gateway: LlmGateway,
    system_prompt: str,
) -> Optional[tuple[str, str]]:
    """
    检测新信息与已有词条是否**结论冲突**。

    返回 (新主张, 已有说法)；不冲突返回 None。
    补充、细化、不同视角**不算**冲突——与插件的 contradiction gate 同一判据。
    """
    from .prompts import LINT_DETECT_CONTRADICTION_PROMPT

    if not rec.body.strip() or not item.summary.strip():
        return None
    prompt = render(
        LINT_DETECT_CONTRADICTION_PROMPT,
        {
            "candidates": (
                f"### 词条 A：{rec.rel_path}\n{rec.body.strip()[:2000]}\n\n"
                f"### 词条 B（本次新抽取）\n{item.name}\n{item.summary}\n"
                f"逐字摘录：{' / '.join(item.mentions) or '无'}"
            ),
        },
    )
    try:
        data = gateway.json(
            [{"role": "system", "content": system_prompt}, {"role": "user", "content": prompt}],
            temperature=0.0,
            max_tokens=2000,
            default={},
        )
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    rows = data.get("contradictions")
    if not isinstance(rows, list) or not rows:
        return None
    row = rows[0]
    if not isinstance(row, dict):
        return None
    claim = str(row.get("claim") or item.summary).strip()
    existing = str(row.get("reason") or "").strip()
    if not claim:
        return None
    return claim, existing


def should_evolve_from_qa(
    question: str,
    answer: str,
    gateway: LlmGateway,
    system_prompt: str = "",
) -> tuple[bool, str]:
    """
    问答沉淀闸门：判断这段问答是否值得写进知识库。

    对应插件的 conversation-ingest 前置判断。没有这道闸门，
    每个提问都会触发「抽取 → 去重 → 来源页」的一串大模型调用，
    而绝大多数问答其实没有可复用的新知识。

    返回 `(是否值得沉淀, 建议标题)`；判定失败时保守返回 `(False, "")`。
    """
    from .prompts import QA_EVOLVE_GATE_PROMPT

    if not question.strip() or not answer.strip():
        return False, ""
    prompt = render(
        QA_EVOLVE_GATE_PROMPT,
        {"question": question[:4000], "answer": answer[:6000]},
    )
    try:
        data = gateway.json(
            [
                {"role": "system", "content": system_prompt or "你是课程知识库的编辑。"},
                {"role": "user", "content": prompt},
            ],
            temperature=0.0,
            max_tokens=1000,
            default={},
        )
    except Exception:
        return False, ""
    if not isinstance(data, dict):
        return False, ""
    if not data.get("reusable"):
        return False, ""
    title = str(data.get("title") or "").strip()
    return True, title[:40]


def ingest_conversation(
    store: Path,
    source_label: str,
    question: str,
    answer: str,
    gateway: LlmGateway,
    *,
    schema_text: str = "",
    progress: ProgressFn | None = None,
    course: str = "",
) -> IngestResult:
    """
    问答沉淀：把高价值追问反哺成 Wiki 词条（对应插件 conversation-ingest.ts）。

    与课件摄入的区别：问答是「一问一答」，抽取出的是**知识点**而不是课件结构，
    因此来源页的标签是 `qa-synthesis`，并且只写一条问答记录。
    """
    result = IngestResult()
    today = today_str()
    system_prompt = build_system_prompt(schema_text)
    question = strip_thinking(question)
    answer = strip_thinking(answer)
    text = f"问题：{question}\n\n解答：{answer}"

    # 同一段问答重复沉淀是幂等的：按来源页内容哈希直接判重，
    # 避免用户连点「存入知识库」产生多个一模一样的 sources/ 页面。
    conversation_hash = compute_content_hash(text)
    existing_source = _find_existing_source_page(store, conversation_hash)
    if existing_source is not None:
        result.skipped = True
        result.reason = "该问答已沉淀过（内容一致）"
        result.source_page = existing_source.rel_path
        return result

    if progress:
        progress("analyzing", 42, "正在从问答中提炼知识点...")
    items, source_title, source_summary = _extract_items(
        gateway,
        source_label,
        text,
        batch_size=4,
        max_rounds=2,
        progress=progress,
        focus=(
            "这是学员提问与助教解答，请提取其中的**知识点、参数陷阱、排错步骤、版本差异**等"
            "可复用的实体与概念；寒暄、重复定义与无关内容不要提取。"
        ),
    )
    result.extracted = len(items)
    if not items:
        result.reason = "该问答未沉淀出值得入库的知识点"
        return result

    pages = list_all_pages(store)
    created: list[str] = []
    updated: list[str] = []
    source_slug = unique_slug(
        compute_slug(Path(source_label).stem or source_label) or "qa",
        [p.stem for p in (store / "wiki" / "sources").glob("*.md")],
    )
    source_rel = f"sources/{source_slug}"
    for item in items:
        existing = _resolve_existing_page(item, pages, gateway, system_prompt)
        if existing is None:
            folder = CATEGORY_TO_FOLDER.get(item.kind, "concepts")
            file_path = _create_page(store, item, folder, source_rel, gateway, system_prompt, pages, today)
            if file_path is not None:
                created.append(load_page_record(file_path, folder).rel_path)
        elif existing.reviewed:
            if _append_to_reviewed_page(existing, item, source_rel, gateway, system_prompt):
                updated.append(existing.rel_path)
        else:
            if _merge_page(store, existing, item, source_rel, gateway, system_prompt):
                updated.append(existing.rel_path)

    source_tags: tuple[str, ...] = ("qa-synthesis",)
    if course.strip():
        # 来源页课程归属标签，供全局共享库的台账与看板按课程过滤
        source_tags += (f"course:{course.strip()}",)
    source_file = _create_source_page(
        store,
        source_slug,
        source_label,
        source_title or source_label,
        source_summary or f"问答沉淀：{question}",
        items,
        [*created, *updated],
        gateway,
        system_prompt,
        source_label,
        compute_content_hash(text),
        source_tags,
    )
    if source_file is not None:
        result.source_page = source_rel

    result.created = created
    result.updated = updated
    return result


def finalize_ingest(
    store: Path,
    course: str,
    op: str,
    title: str,
    result: IngestResult,
    *,
    metrics: Optional[dict[str, Any]] = None,
) -> dict[str, int]:
    """摄入收尾：重建 index.md 并追加 log.md 审计记录。"""
    _index, counts = regenerate_index_file(store, course)
    append_log_entry(
        store,
        op=op,
        title=title,
        created=result.created,
        updated=result.updated,
        contradictions=result.contradictions,
        summary=result.reason or f"新增 {len(result.created)} 篇、更新 {len(result.updated)} 篇词条",
        metrics=metrics,
    )
    return counts

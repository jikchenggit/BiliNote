"""
Course-scoped Obsidian-compatible Wiki store, path resolution, index generator,
audit log writer (512 KB H2-aligned trim), schema manager, and mentions injector.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from .frontmatter import (
    parse_frontmatter,
    parse_frontmatter_with_passthrough,
    serialize_frontmatter,
)

WIKI_SUBDIRS: tuple[str, ...] = ("entities", "concepts", "sources", "contradictions", "pages")
BARE_SEARCH_ORDER: tuple[str, ...] = ("entities", "concepts", "sources", "pages", "contradictions")

CATEGORY_TO_FOLDER: dict[str, str] = {
    "entity": "entities",
    "concept": "concepts",
    "source": "sources",
    "contradiction": "contradictions",
    "legacy": "pages",
}
FOLDER_TO_CATEGORY: dict[str, str] = {v: k for k, v in CATEGORY_TO_FOLDER.items()}

LOG_MAX_BYTES = 512 * 1024  # 512 KB cap matching obsidian-llm-wiki


def safe_slug(name: str) -> str:
    return re.sub(r"[^\w\u4e00-\u9fa5-]", "_", (name or "").strip())[:60] or "concept"


@dataclass
class WikiStorePaths:
    store: Path
    raw_dir: Path
    wiki_dir: Path
    entities_dir: Path
    concepts_dir: Path
    sources_dir: Path
    contradictions_dir: Path
    schema_dir: Path
    pages_dir: Path
    index_file: Path
    log_file: Path
    schema_file: Path


@dataclass
class WikiPageRecord:
    rel_path: str
    file_path: Path
    folder: str
    category: str
    slug: str
    title: str
    summary: str
    aliases: list[str] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    sources: list[str] = field(default_factory=list)
    reviewed: bool = False
    contradictions: list[str] = field(default_factory=list)
    content_hash: str = ""
    source_file: str = ""
    created: str = ""
    updated: str = ""
    body: str = ""
    raw_content: str = ""
    frontmatter: dict[str, Any] = field(default_factory=dict)


def default_schema_template(course: str = "kcsm") -> str:
    course_label = (course or "KCSM").strip()
    return f"""# {course_label} 课程 Wiki 编排规范 (schema/config.md)

> 本文件为 Layer 3 Schema 规范，每次执行课件摄入（Ingest）、词条合并（Merge）、问答沉淀（File Answer）与健康巡检（Lint）时自动注入大模型系统提示词。管理员可直接编辑本文件以定制课程知识图谱提取策略。

## 1. 实体与概念分类规则 (Entity vs. Concept)
- **实体 (`entities/`)**：具体命名对象，包括工具/CLI 命令、产品/平台、组件/服务、组织机构、人物、特定版本或事件（如 `KingbaseES`、`KCSM`、`sys_ctl`、`repmgr`）。
- **概念 (`concepts/`)**：抽象原理、架构机制、协议算法、方法论、配置参数体系或专业术语（如 `WAL 日志`、`流复制`、`MVCC`、`高可用切换`）。
- **来源 (`sources/`)**：每份原始课件（PDF/PPTX/MD/TXT）或沉淀问答自动生成一篇溯源摘要页，记录 `source_file` 与 `content_hash`。
- **矛盾 (`contradictions/`)**：当新课件与已有词条存在参数/结论冲突时，绝不静默覆盖，自动建档记录双方出处。

## 2. 标签词表 (Tag Vocabulary)
- 实体标签：`product` | `tool` | `command` | `component` | `organization` | `person` | `event` | `other`
- 概念标签：`architecture` | `mechanism` | `protocol` | `method` | `technology` | `parameter` | `term` | `other`
- 来源标签：`courseware` | `video-note` | `qa-synthesis`

## 3. 提取重点 (Extraction Focus)
- 优先提取：核心架构组件、关键运维命令与参数约束、故障排查步骤、版本差异与最佳实践。
- 每个实体/概念必须包含至少 1 个 `aliases`（如中英文全称、缩写、命令行别名）以便跨语检索。
- 所有关键论断须附带课件原话摘录（`mentions_in_source`），由系统自动写入 `## 来源提及` 章节确保可溯源。

## 4. 内容与双链约定 (Content & Linking Rules)
- 使用 Obsidian 标准双链 `[[entities/词条名|显示名]]` 或 `[[concepts/词条名|显示名]]` 建立语义关联。
- 若词条 frontmatter 标记 `reviewed: true`，表示已由讲师/管理员人工审定，禁止覆盖原正文，仅允许在文末追加 `## 新信息` 小节。
"""


def ensure_default_schema(store: Path, course: str = "kcsm") -> Path:
    schema_dir = store / "wiki" / "schema"
    schema_dir.mkdir(parents=True, exist_ok=True)
    schema_file = schema_dir / "config.md"
    if not schema_file.exists():
        schema_file.write_text(default_schema_template(course), encoding="utf-8")
    return schema_file


def load_schema(store: Path, course: str = "kcsm") -> str:
    schema_file = ensure_default_schema(store, course)
    return schema_file.read_text(encoding="utf-8")


# schema/config.md 的体积上限：它是注入提示词的规范文档，不该是大文件。
SCHEMA_MAX_BYTES = 256 * 1024


def save_schema(store: Path, content: str, course: str = "kcsm") -> Path:
    """
    写回 `wiki/schema/config.md`（管理员编辑入口）。

    只做两件事：体积校验 + 原子写入。内容原样保存，不做任何"纠正"——
    这是管理员的编排规范，系统只负责注入提示词。
    """
    schema_dir = store / "wiki" / "schema"
    schema_dir.mkdir(parents=True, exist_ok=True)
    schema_file = schema_dir / "config.md"
    text = content or ""
    encoded = text.encode("utf-8")
    if len(encoded) > SCHEMA_MAX_BYTES:
        raise ValueError(
            f"编排规范过大（{len(encoded) // 1024} KB），上限 {SCHEMA_MAX_BYTES // 1024} KB"
        )
    # 先写临时文件再替换，避免写一半被读到
    tmp_file = schema_file.with_suffix(".md.tmp")
    tmp_file.write_text(text, encoding="utf-8")
    tmp_file.replace(schema_file)
    return schema_file


def reset_schema(store: Path, course: str = "kcsm") -> Path:
    """恢复为内置默认编排规范。"""
    schema_file = store / "wiki" / "schema" / "config.md"
    schema_file.unlink(missing_ok=True)
    return ensure_default_schema(store, course)


def get_wiki_store(base_dir: Path, course: str = "kcsm") -> WikiStorePaths:
    """Resolve course-scoped Wiki directory layout (default `kcsm` uses root for full backward compat)."""
    norm_course = (course or "").strip()
    if norm_course and norm_course.lower() not in {"default", "kcsm"}:
        store = base_dir / "courses" / safe_slug(norm_course)
    else:
        store = base_dir

    raw_dir = store / "raw"
    wiki_dir = store / "wiki"
    entities_dir = wiki_dir / "entities"
    concepts_dir = wiki_dir / "concepts"
    sources_dir = wiki_dir / "sources"
    contradictions_dir = wiki_dir / "contradictions"
    schema_dir = wiki_dir / "schema"
    pages_dir = wiki_dir / "pages"

    for d in (raw_dir, entities_dir, concepts_dir, sources_dir, contradictions_dir, schema_dir, pages_dir):
        d.mkdir(parents=True, exist_ok=True)

    index_file = wiki_dir / "index.md"
    log_file = wiki_dir / "log.md"
    schema_file = ensure_default_schema(store, norm_course or "KCSM")

    if not index_file.exists():
        title = norm_course or "KCSM"
        index_file.write_text(f"## {title} 课程自演进知识图谱总目录 (index.md)\n\n", encoding="utf-8")
    if not log_file.exists():
        log_file.write_text("## 知识库演进审计账本 (log.md)\n\n", encoding="utf-8")

    return WikiStorePaths(
        store=store,
        raw_dir=raw_dir,
        wiki_dir=wiki_dir,
        entities_dir=entities_dir,
        concepts_dir=concepts_dir,
        sources_dir=sources_dir,
        contradictions_dir=contradictions_dir,
        schema_dir=schema_dir,
        pages_dir=pages_dir,
        index_file=index_file,
        log_file=log_file,
        schema_file=schema_file,
    )


def _extract_title_and_summary(body: str, slug: str) -> tuple[str, str]:
    title = ""
    summary = ""
    in_code = False
    for raw_line in (body or "").splitlines():
        line = raw_line.strip()
        if line.startswith("```"):
            in_code = not in_code
            continue
        if in_code or not line:
            continue
        if not title and line.startswith("# "):
            title = line[2:].strip()
            continue
        if not summary and not line.startswith("#") and not line.startswith(">") and not line.startswith("---"):
            cleaned = re.sub(r"\[\[([^\]|]+)\|([^\]]+)\]\]", r"\2", line)
            cleaned = re.sub(r"\[\[([^\]]+)\]\]", r"\1", cleaned)
            cleaned = re.sub(r"[*_`]", "", cleaned).lstrip("-• ").strip()
            if cleaned:
                summary = cleaned[:120]
                if title:
                    break
    return title or slug, summary or "课程核心词条"


def load_page_record(file_path: Path, folder: str) -> WikiPageRecord:
    raw = file_path.read_text(encoding="utf-8", errors="replace")
    meta, body = parse_frontmatter(raw)
    slug = file_path.stem
    rel_path = f"{folder}/{slug}"
    category = FOLDER_TO_CATEGORY.get(folder, "legacy")
    # If frontmatter declares type on a typed folder, keep folder category authoritative
    title, summary = _extract_title_and_summary(body, slug)
    return WikiPageRecord(
        rel_path=rel_path,
        file_path=file_path,
        folder=folder,
        category=category,
        slug=slug,
        title=title,
        summary=summary,
        aliases=list(meta.get("aliases") or []),
        tags=list(meta.get("tags") or []),
        sources=list(meta.get("sources") or []),
        reviewed=bool(meta.get("reviewed", False)),
        contradictions=list(meta.get("contradictions") or []),
        content_hash=str(meta.get("content_hash") or ""),
        source_file=str(meta.get("source_file") or ""),
        created=str(meta.get("created") or ""),
        updated=str(meta.get("updated") or ""),
        body=body,
        raw_content=raw,
        frontmatter=meta,
    )


def list_all_pages(store: Path) -> list[WikiPageRecord]:
    """Scan entities/, concepts/, sources/, contradictions/, and legacy pages/."""
    wiki_dir = store / "wiki"
    records: list[WikiPageRecord] = []
    for folder in WIKI_SUBDIRS:
        sub = wiki_dir / folder
        if not sub.exists() or not sub.is_dir():
            continue
        for md_file in sorted(sub.glob("*.md")):
            if md_file.is_file():
                records.append(load_page_record(md_file, folder))
    return records


def _is_safe_wiki_subpath(wiki_dir: Path, candidate: Path) -> bool:
    try:
        resolved = candidate.resolve()
        wiki_resolved = wiki_dir.resolve()
        resolved.relative_to(wiki_resolved)
        return True
    except Exception:
        return False


def resolve_page_file(
    store: Path,
    ref: str,
    pages: Optional[list[WikiPageRecord]] = None,
) -> tuple[Optional[Path], Optional[str]]:
    """
    Resolve a canonical path (`entities/Foo`, `pages/old_term`) OR bare slug/alias (`Foo`, `KES`)
    strictly inside `store / "wiki"`.

    Returns `(file_path, canonical_rel_path)` or `(None, None)`.
    """
    if not ref or not isinstance(ref, str):
        return None, None
    cleaned = ref.strip()
    if cleaned.startswith("[[") and cleaned.endswith("]]"):
        cleaned = cleaned[2:-2].strip()
    if "|" in cleaned:
        cleaned = cleaned.split("|", 1)[0].strip()
    if "#" in cleaned:
        cleaned = cleaned.split("#", 1)[0].strip()
    cleaned = cleaned.replace("\\", "/").strip()
    if not cleaned or "\x00" in cleaned or ".." in cleaned.split("/") or cleaned.startswith("/") or ":" in cleaned:
        return None, None

    if cleaned.lower().startswith("wiki/"):
        cleaned = cleaned[5:]
    if cleaned.lower().endswith(".md"):
        cleaned = cleaned[:-3]

    wiki_dir = store / "wiki"

    # Case 1: explicit folder/name
    if "/" in cleaned:
        parts = cleaned.split("/")
        if len(parts) != 2 or parts[0] not in WIKI_SUBDIRS:
            return None, None
        folder, name = parts[0], parts[1]
        sub = wiki_dir / folder
        if not sub.exists():
            return None, None
        for candidate_stem in (name, safe_slug(name)):
            p = sub / f"{candidate_stem}.md"
            if p.exists() and p.is_file() and _is_safe_wiki_subpath(wiki_dir, p):
                return p, f"{folder}/{p.stem}"
        # Case-insensitive fallback within folder
        lower_name = name.lower()
        lower_safe = safe_slug(name).lower()
        for p in sub.glob("*.md"):
            if p.stem.lower() in (lower_name, lower_safe) and _is_safe_wiki_subpath(wiki_dir, p):
                return p, f"{folder}/{p.stem}"
        return None, None

    # Case 2: bare slug or alias — search in priority order
    stem_candidates = (cleaned, safe_slug(cleaned))
    for folder in BARE_SEARCH_ORDER:
        sub = wiki_dir / folder
        if not sub.exists():
            continue
        for c in stem_candidates:
            p = sub / f"{c}.md"
            if p.exists() and p.is_file() and _is_safe_wiki_subpath(wiki_dir, p):
                return p, f"{folder}/{p.stem}"

    # Case-insensitive stem match
    lower_targets = {cleaned.lower(), safe_slug(cleaned).lower()}
    all_pages = pages if pages is not None else list_all_pages(store)
    by_folder = {f: [] for f in BARE_SEARCH_ORDER}
    for rec in all_pages:
        if rec.folder in by_folder:
            by_folder[rec.folder].append(rec)

    for folder in BARE_SEARCH_ORDER:
        for rec in by_folder[folder]:
            if rec.slug.lower() in lower_targets or rec.title.lower() in lower_targets:
                if _is_safe_wiki_subpath(wiki_dir, rec.file_path):
                    return rec.file_path, rec.rel_path

    # Alias match across all pages
    for folder in BARE_SEARCH_ORDER:
        for rec in by_folder[folder]:
            for alias in rec.aliases:
                if alias.strip().lower() in lower_targets:
                    if _is_safe_wiki_subpath(wiki_dir, rec.file_path):
                        return rec.file_path, rec.rel_path

    return None, None


def _short_source_label(sources: list[str]) -> str:
    if not sources:
        return ""
    first = sources[0].strip()
    m = re.match(r"^\[\[([^\]|]+)", first)
    val = m.group(1) if m else first
    if "/" in val:
        val = val.split("/")[-1]
    return val


def _format_index_line(rec: WikiPageRecord) -> str:
    """
    生成与 obsidian-llm-wiki 完全一致的索引行：

        - [[entities/slug|标题]] `aliases: A, B` `source: slug` - 摘要

    该行必须能被 `parse_index_pages` 的正则完整解析，
    因此行内**不允许**出现其它反引号标记（如 `reviewed`）。
    """
    parts = [f"- [[{rec.rel_path}|{rec.title}]]"]
    if rec.aliases:
        alias_str = ", ".join(rec.aliases[:6])
        parts.append(f"`aliases: {alias_str}`")
    src = _short_source_label(rec.sources)
    if src:
        parts.append(f"`source: {src}`")
    summary = (rec.summary or "课程核心词条").replace("\n", " ").strip()
    return " ".join(parts) + f" - {summary}"


# 与 obsidian-llm-wiki `src/core/index-search.ts` 的 `parseIndexForPages` 完全一致：
#   1: 路径   2: 可选 aliases   3: 可选 source   4: 可选摘要
INDEX_LINE_RE = re.compile(
    r"^- \[\[([^\]|]+)(?:\|[^\]]+)?\]\]\s*(?:`aliases:\s*([^`]+)`)?\s*"
    r"(?:`source:\s*([^`]+)`)?(?:\s*-\s*(.+))?$"
)


@dataclass
class IndexPage:
    """索引行解析出的页面引用。"""

    path: str
    title: str
    aliases: list[str] = field(default_factory=list)
    summary: str = ""
    source_slug: str = ""


def parse_index_pages(index_content: str) -> list[IndexPage]:
    """
    解析 `wiki/index.md` 的词条行。

    与插件一致：逐行匹配（避免贪婪跨行），标题取路径末段，
    `source:` 缺失时留空（未知 ≠ 无来源，编造 slug 会污染覆盖规则）。
    """
    pages: list[IndexPage] = []
    for line in (index_content or "").splitlines():
        match = INDEX_LINE_RE.match(line.strip())
        if not match:
            continue
        path = match.group(1).strip()
        if not path:
            continue
        alias_str = (match.group(2) or "").strip()
        source_slug = (match.group(3) or "").strip()
        summary = (match.group(4) or "").strip()
        title = path.rsplit("/", 1)[-1] or path
        aliases = [a.strip() for a in alias_str.split(",") if a.strip()]
        pages.append(
            IndexPage(
                path=path,
                title=title,
                aliases=aliases,
                summary=summary,
                source_slug=source_slug,
            )
        )
    return pages


def record_to_lex_page(rec: WikiPageRecord):
    """把存储层页面记录转成检索层页面引用（避免循环依赖则在此处延迟导入）。"""
    from .terms import LexPage

    return LexPage(
        path=rec.rel_path,
        title=rec.title,
        aliases=list(rec.aliases),
        summary=rec.summary,
        text=rec.body,
        source_slug=_short_source_label(rec.sources),
    )


def find_page_by_name(store: Path, name: str) -> Optional[WikiPageRecord]:
    """按标题 / 别名 / 文件名在全部词条中查找（大小写不敏感）。"""
    from .slug import alias_key

    target = alias_key(name)
    if not target:
        return None
    for rec in list_all_pages(store):
        if alias_key(rec.slug) == target or alias_key(rec.title) == target:
            return rec
        for alias in rec.aliases:
            if alias_key(alias) == target:
                return rec
    return None



def regenerate_index_file(store: Path, course: str = "kcsm") -> tuple[str, dict[str, int]]:
    """Regenerate Obsidian-compatible structured `wiki/index.md`."""
    pages = list_all_pages(store)
    raw_dir = store / "raw"
    raws = sorted(p.name for p in raw_dir.iterdir() if p.is_file()) if raw_dir.exists() else []

    entities = [p for p in pages if p.folder == "entities"]
    concepts = [p for p in pages if p.folder == "concepts"]
    sources = [p for p in pages if p.folder == "sources"]
    contradictions = [p for p in pages if p.folder == "contradictions"]
    legacy = [p for p in pages if p.folder == "pages"]

    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    sections: list[str] = [
        f"# {course or 'KCSM'} 课程自演进知识图谱总目录 (index.md)\n",
        f"> 共收录 **{len(pages)}** 篇词条（实体 {len(entities)} · 概念 {len(concepts)} · 来源 {len(sources)}"
        + (f" · 矛盾 {len(contradictions)}" if contradictions else "")
        + (f" · 历史 {len(legacy)}" if legacy else "")
        + f"）· 原始课件 **{len(raws)}** 份 · 更新于 `{ts}`\n",
    ]

    sections.append("## 实体 (Entities)\n")
    sections.append("\n".join(_format_index_line(p) for p in entities) if entities else "- （暂无实体词条）")
    sections.append("")

    sections.append("## 概念 (Concepts)\n")
    sections.append("\n".join(_format_index_line(p) for p in concepts) if concepts else "- （暂无概念词条）")
    sections.append("")

    sections.append("## 来源 (Sources)\n")
    sections.append("\n".join(_format_index_line(p) for p in sources) if sources else "- （暂无来源摘要）")
    sections.append("")

    if contradictions:
        sections.append("## 矛盾记录 (Contradictions)\n")
        sections.append("\n".join(_format_index_line(p) for p in contradictions))
        sections.append("")

    if legacy:
        sections.append("## 历史词条 (pages)\n")
        sections.append("\n".join(_format_index_line(p) for p in legacy))
        sections.append("")

    sections.append("## 原始课件来源 (raw)\n")
    sections.append("\n".join(f"- `{name}`" for name in raws) if raws else "- （暂无上传课件）")
    sections.append("")

    new_index = "\n".join(sections)
    index_file = store / "wiki" / "index.md"
    index_file.parent.mkdir(parents=True, exist_ok=True)
    index_file.write_text(new_index, encoding="utf-8")

    counts = {
        "total_pages": len(pages),
        "entities": len(entities),
        "concepts": len(concepts),
        "sources": len(sources),
        "contradictions": len(contradictions),
        "legacy": len(legacy),
        "raw_files": len(raws),
    }
    return new_index, counts


def _trim_log_h2_aligned(content: str, max_bytes: int = LOG_MAX_BYTES) -> str:
    encoded = content.encode("utf-8")
    if len(encoded) <= max_bytes:
        return content

    # Split into header + H2 sections (`## [...]`)
    parts = re.split(r"(?m)(?=^## \[)", content)
    header = parts[0] if parts and not parts[0].startswith("## [") else "## 知识库演进审计账本 (log.md)\n\n"
    entries = parts[1:] if parts and not parts[0].startswith("## [") else parts

    kept: list[str] = []
    budget = max_bytes - len(header.encode("utf-8"))
    for entry in reversed(entries):
        eb = len(entry.encode("utf-8"))
        if budget - eb < 0 and kept:
            break
        kept.append(entry)
        budget -= eb
    kept.reverse()
    return header + "".join(kept)


def append_log_entry(
    store: Path,
    op: str,
    title: str,
    created: Optional[list[str]] = None,
    updated: Optional[list[str]] = None,
    summary: str = "",
    contradictions: Optional[list[str]] = None,
    metrics: Optional[dict[str, Any]] = None,
) -> None:
    """Append a structured H2 audit entry to `wiki/log.md` with 512 KB H2-aligned rolling trim."""
    log_file = store / "wiki" / "log.md"
    log_file.parent.mkdir(parents=True, exist_ok=True)
    if not log_file.exists():
        log_file.write_text("## 知识库演进审计账本 (log.md)\n\n", encoding="utf-8")

    ts = datetime.now().strftime("%Y-%m-%d %H:%M")
    metric_parts: list[str] = []
    if metrics:
        if "duration_sec" in metrics and metrics["duration_sec"] is not None:
            metric_parts.append(f"{metrics['duration_sec']:.1f}s")
        if metrics.get("model"):
            metric_parts.append(str(metrics["model"]))
    suffix = (" · " + " · ".join(metric_parts)) if metric_parts else ""

    lines = [f"\n## [{ts}] {op} | {title}{suffix}\n"]
    if summary:
        lines.append(f"{summary.strip()}\n")
    if created:
        links = ", ".join(f"[[{p}]]" for p in created)
        lines.append(f"- **新增页面**: {links}\n")
    if updated:
        links = ", ".join(f"[[{p}]]" for p in updated)
        lines.append(f"- **更新页面**: {links}\n")
    if contradictions:
        links = ", ".join(f"[[{p}]]" if "/" in p else p for p in contradictions)
        lines.append(f"- **发现矛盾**: {links}\n")

    existing = log_file.read_text(encoding="utf-8", errors="replace")
    combined = existing.rstrip() + "\n" + "".join(lines)
    trimmed = _trim_log_h2_aligned(combined, LOG_MAX_BYTES)
    log_file.write_text(trimmed, encoding="utf-8")


def inject_mentions_section(body: str, mentions: list[str], source_rel_path: str) -> str:
    """
    Programmatically inject verbatim quotes under `## 来源提及` post-LLM so the LLM
    cannot hallucinate citations. Deduplicates against existing lines.
    """
    clean_mentions = [m.strip().strip('"').strip("“”") for m in (mentions or []) if m and str(m).strip()]
    if not clean_mentions:
        return body

    src_link = f"[[{source_rel_path}]]" if not source_rel_path.startswith("[[") else source_rel_path
    new_lines: list[str] = []
    existing_lower = (body or "").lower()
    for quote in clean_mentions:
        if quote.lower() in existing_lower:
            continue
        new_lines.append(f'- "{quote}" — {src_link}')

    if not new_lines:
        return body

    text = (body or "").rstrip()
    heading_re = re.compile(r"(?m)^##\s+来源提及\s*$")
    m = heading_re.search(text)
    if m:
        # Find next H2 after ## 来源提及
        next_h2 = re.search(r"(?m)^##\s+", text[m.end():])
        if next_h2:
            insert_at = m.end() + next_h2.start()
            before = text[:insert_at].rstrip()
            after = text[insert_at:]
            return before + "\n" + "\n".join(new_lines) + "\n\n" + after
        return text + "\n" + "\n".join(new_lines) + "\n"
    return text + "\n\n## 来源提及\n\n" + "\n".join(new_lines) + "\n"


def write_page_file(
    file_path: Path,
    meta: dict[str, Any],
    body: str,
    passthrough_lines: Optional[list[str]] = None,
) -> None:
    file_path.parent.mkdir(parents=True, exist_ok=True)
    content = serialize_frontmatter(meta, body, passthrough_lines=passthrough_lines)
    file_path.write_text(content, encoding="utf-8")


def update_page_metadata_or_content(
    file_path: Path,
    *,
    content: Optional[str] = None,
    reviewed: Optional[bool] = None,
    aliases: Optional[list[str]] = None,
    tags: Optional[list[str]] = None,
) -> dict[str, Any]:
    """Direct admin update of a page's reviewed flag, aliases, tags, or full markdown body."""
    existing = file_path.read_text(encoding="utf-8", errors="replace")
    meta, body, passthrough = parse_frontmatter_with_passthrough(existing)

    if content is not None:
        # If incoming content includes frontmatter, parse it; otherwise treat as body
        c_meta, c_body, c_pass = parse_frontmatter_with_passthrough(content)
        if c_meta:
            preserved_created = meta.get("created")
            meta.update(c_meta)
            if preserved_created:
                meta["created"] = preserved_created
            passthrough = c_pass or passthrough
            body = c_body
        else:
            body = content

    if reviewed is not None:
        meta["reviewed"] = bool(reviewed)
    if aliases is not None:
        meta["aliases"] = [a.strip() for a in aliases if a and a.strip()]
    if tags is not None:
        meta["tags"] = [t.strip() for t in tags if t and t.strip()]

    meta["updated"] = datetime.now().strftime("%Y-%m-%d")
    if not meta.get("created"):
        meta["created"] = meta["updated"]
    if not meta.get("type"):
        meta["type"] = FOLDER_TO_CATEGORY.get(file_path.parent.name, "concept")

    write_page_file(file_path, meta, body, passthrough_lines=passthrough)
    return meta


# ── 来源页头部（对应 obsidian-llm-wiki src/wiki/source-page-head.ts）────────

_SOURCE_HEAD_LABELS = {
    "summary": "摘要",
    "original_file": "原始文件",
    "ingested": "已摄入",
    "source": "来源",
}


def stamp_source_page_head(
    content: str,
    title: str,
    source_path: str,
    date: str,
    labels: Optional[dict[str, str]] = None,
) -> str:
    """
    重写来源页的 H1 与「来源」小节。

    插件的核心观点：**这一段只允许写代码已知的事实**（标题、原文件、摄入日期）。
    大模型抄写模板时可能把路径当标题、把路径写成 `[[Notizen/X.md]]`（多一个后缀），
    所以这段由代码生成而不是信任模型输出。
    """
    labels = {**_SOURCE_HEAD_LABELS, **(labels or {})}
    text = content or ""
    frontmatter = ""
    body = text
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            frontmatter = text[: end + 4]
            body = text[end + 4:]
    # 去掉正文开头的 H1（若存在）
    body = re.sub(r"^\s*# [^\n]*\n?", "", body, count=1)
    # 去掉已有的「来源」小节
    pattern = re.compile(rf"(?m)^##\s+{re.escape(labels['source'])}\s*$")
    match = pattern.search(body)
    if match:
        rest = body[match.end():]
        next_h2 = re.search(r"(?m)^##\s+", rest)
        tail = rest[next_h2.start():] if next_h2 else ""
        body = body[: match.start()] + tail
    body = body.strip()

    stamped = (
        f"# {title} - {labels['summary']}\n\n"
        f"## {labels['source']}\n\n"
        f"- {labels['original_file']}: [[{source_path}]]\n"
        f"- {labels['ingested']}: {date}\n"
    )
    head = f"{frontmatter}\n\n" if frontmatter else ""
    # 注意：f-string 的表达式部分在 Python 3.10/3.11 里**不允许出现反斜杠**
    # （PEP 701 到 3.12 才放开）。这里先把带 `\n` 的尾巴算好再插值，
    # 否则部署机（3.10/3.11）会直接 SyntaxError。
    body_suffix = f"\n{body}" if body else ""
    return f"{head}{stamped}{body_suffix}"


def build_contradiction_content(
    claim: str,
    existing_view: str,
    resolution: str,
    page_rel_path: str,
    source_path: str,
    date: str,
) -> str:
    """生成矛盾记录页正文（对应插件 core/contradiction-record.ts）。"""
    lines = [
        f"# 矛盾记录：{claim[:40]}",
        "",
        "## 新主张",
        "",
        claim.strip(),
        "",
        "## 已有知识",
        "",
        existing_view.strip() or "（无对应原文）",
        "",
        "## 涉及词条",
        "",
        f"- 冲突词条：[[{page_rel_path}]]",
        f"- 来源课件：[[{source_path}]]",
        "",
        "## 解决建议",
        "",
        resolution.strip() or "（待人工判定）",
        "",
        "## 记录时间",
        "",
        f"- {date}",
        "",
    ]
    return "\n".join(lines)


def contradiction_file_name(claim: str, date: str) -> str:
    """矛盾记录文件名：主张 slug + 日期（同名已存在时不覆盖，幂等）。

    主张是 LLM 输出的整句冲突描述，可能上百字（中文 UTF-8 每字 3 字节），
    不截断会超 Linux 255 字节文件名上限（Errno 36）导致整次摄入失败。
    """
    from .slug import clamp_slug_bytes, compute_slug

    base = clamp_slug_bytes(compute_slug(claim) or "contradiction")
    return f"{base}-{date}.md"


# ── 重复摄入索引（幂等跳过的可见性证据）─────────────────────────────────────
# 重复上传的课件若换了文件名，raw/ 里会多出一份没有溯源页的原始文件；
# 仅靠 sources/ 的 source_file 回指会让台账把它误判成「未摄入」。
# 这里用 content_hash -> {source_page, raw_names[]} 索引登记「同一内容的全部
# 原始文件名」，摄入成功与命中跳过时都追加，供台账/看板给出「已存在，已跳过」。
DEDUP_INDEX_FILE = "_dedup_index.json"


def load_dedup_index(store: Path) -> dict:
    """读取重复摄入索引；文件缺失/损坏时返回空表（不影响主流程）。"""
    path = store / "wiki" / DEDUP_INDEX_FILE
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def register_dedup_entry(
    store: Path,
    content_hash: str,
    source_rel: str,
    raw_name: str,
) -> None:
    """登记「内容哈希 -> 溯源页 + 原始文件名」；只追加文件名，不覆盖已有证据。"""
    if not content_hash or not source_rel or not raw_name:
        return
    index = load_dedup_index(store)
    entry = index.get(content_hash) or {}
    names = list(entry.get("raw_names") or [])
    if raw_name not in names:
        names.append(raw_name)
    entry["source_page"] = source_rel
    entry["raw_names"] = names
    entry["updated"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    index[content_hash] = entry
    path = store / "wiki" / DEDUP_INDEX_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(DEDUP_INDEX_FILE + ".tmp")
    tmp.write_text(json.dumps(index, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def find_dedup_source_by_raw_name(store: Path, raw_name: str) -> Optional[dict]:
    """按原始文件名查重复摄入证据（命中说明该文件内容已摄入过）。"""
    if not raw_name:
        return None
    for entry in load_dedup_index(store).values():
        if isinstance(entry, dict) and raw_name in (entry.get("raw_names") or []):
            return entry
    return None



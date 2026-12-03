"""
Lint 算子：全局巡检 + 因果序的「一键修复」。

对应 obsidian-llm-wiki 的 `src/wiki/lint/*`：
- `scanners.ts`      —— 程序化扫描（死链 / 孤儿 / 空页 / 缺别名 / 标签违规 / 引文接地）
- `duplicate-detection.ts` + `llm-phases/dedup-phase.ts` —— 重复检测（程序化候选 + LLM 判定）
- `fix-runners.ts`   —— 各阶段的修复执行器
- `controller.ts`    —— 「一键修复」的**因果顺序**

因果顺序（插件的 Phase -1 ~ 5，本实现完全一致）：
    -1 清理污染页  →  0 补齐别名  →  1 合并重复  →  2 修复死链
    →  3 链接孤儿  →  4 补全空页  →  5 重打标签

顺序的理由：别名是重复检测的输入，先补别名才能让合并更准；
合并会重写链接，所以死链必须放在合并之后；孤儿是合并的副产物，
放在合并之后再补才不会白做。
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional, Sequence

from .frontmatter import parse_frontmatter_with_passthrough, today_str
from .llm import LlmGateway
from .prompts import (
    LINT_DUPLICATE_CANDIDATES_PROMPT,
    LINT_FILL_EMPTY_PAGE_PROMPT,
    LINT_FIX_DEAD_LINK_PROMPT,
    LINT_GENERATE_ALIASES_PROMPT,
    LINT_MERGE_DUPLICATES_PROMPT,
    LINT_VERIFY_DUPLICATES_PROMPT,
    SECTION_LABELS,
    build_system_prompt,
    render,
)
from .slug import alias_key, compute_slug
from .store import (
    WikiPageRecord,
    list_all_pages,
    write_page_file,
)

# ── 标签词表（与 schema/config.md、prompts.py 保持一致）────────────────────
ENTITY_TAGS = (
    "product", "tool", "command", "component",
    "organization", "person", "event", "other",
)
CONCEPT_TAGS = (
    "architecture", "mechanism", "protocol", "method",
    "technology", "parameter", "term", "other",
)
SOURCE_TAGS = ("courseware", "video-note", "qa-synthesis")

# 页面正文的最小有效字符数（低于此视为空页）
MIN_SUBSTANTIVE_CHARS = 50
# 双链字符集（与插件 build-graph.ts 一致）
WIKI_LINK_RE = re.compile(r"\[\[([^\]|#]+?)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]")
_FENCE_RE = re.compile(r"^\s*(```|~~~)")
# 「来源提及」章节里的引用行
MENTION_LINE_RE = re.compile(r'^[-*]\s+"([^"]+)"(?:\s*[—–-]\s*\[\[([^\]]+)\]\])?\s*$', re.MULTILINE)


@dataclass
class LintFinding:
    """一条巡检结论。"""

    kind: str
    detail: str
    path: str = ""
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass
class LintReport:
    """一次巡检的完整结果。"""

    findings: list[LintFinding] = field(default_factory=list)
    duplicates: list[dict[str, str]] = field(default_factory=list)
    total_pages: int = 0
    elapsed_seconds: float = 0.0
    report_text: str = ""

    def by_kind(self, kind: str) -> list[LintFinding]:
        return [f for f in self.findings if f.kind == kind]


def mask_code_regions(content: str) -> str:
    """
    把代码块与行内代码遮蔽。

    Obsidian 不把代码里的 `[[X]]` 当链接，扫描器也必须如此——
    否则一篇讲解双链语法的文档会把它自己的示例报成死链。
    """
    if not content:
        return ""
    in_fence = False
    out: list[str] = []
    for line in content.split("\n"):
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            out.append(" " * len(line))
            continue
        if in_fence:
            out.append(" " * len(line))
            continue
        out.append(re.sub(r"`[^`]*`", lambda m: " " * len(m.group(0)), line))
    return "\n".join(out)


def _normalize_quote(text: str) -> str:
    """归一化引文：去标点、折叠空白、小写。"""
    cleaned = re.sub(r"[^\w\u4e00-\u9fff]+", " ", text or "")
    return re.sub(r"\s+", " ", cleaned).strip().lower()


def _known_targets(pages: Sequence[WikiPageRecord]) -> tuple[set[str], set[str]]:
    """所有可解析的双链目标（路径 / 文件名 / 别名），含小写副本。"""
    known: set[str] = set()
    for rec in pages:
        known.add(rec.rel_path)
        known.add(rec.slug)
        known.add(f"{rec.rel_path}.md")
        known.add(f"{rec.slug}.md")
        for alias in rec.aliases:
            if alias.strip():
                known.add(alias.strip())
    lowered = {t.lower() for t in known}
    return known, lowered


def scan_dead_links(pages: Sequence[WikiPageRecord]) -> list[LintFinding]:
    """死链：指向不存在词条的双链。"""
    known, lowered = _known_targets(pages)
    findings: list[LintFinding] = []
    for rec in pages:
        scannable = mask_code_regions(rec.body)
        for match in WIKI_LINK_RE.finditer(scannable):
            target = match.group(1).strip()
            if not target:
                continue
            normalized = target[:-3] if target.lower().endswith(".md") else target
            if normalized in known or normalized.lower() in lowered:
                continue
            # slug 归一化兜底："entities/Claude Code" → "entities/Claude-Code"
            parts = normalized.split("/")
            slugged = "/".join([*parts[:-1], compute_slug(parts[-1])])
            if slugged != normalized and (slugged in known or slugged.lower() in lowered):
                continue
            findings.append(LintFinding("dead_link", target, rec.rel_path))
    return findings


def scan_orphans(pages: Sequence[WikiPageRecord]) -> list[LintFinding]:
    """孤儿页：没有任何词条指向它。"""
    incoming: set[str] = set()
    for rec in pages:
        scannable = mask_code_regions(rec.body)
        for match in WIKI_LINK_RE.finditer(scannable):
            incoming.add(match.group(1).strip().lower())
    findings: list[LintFinding] = []
    for rec in pages:
        forms = {
            rec.rel_path.lower(),
            rec.slug.lower(),
            rec.title.lower(),
            *(a.strip().lower() for a in rec.aliases if a.strip()),
        }
        if forms & incoming:
            continue
        findings.append(LintFinding("orphan", rec.title or rec.slug, rec.rel_path))
    return findings


def scan_empty_pages(pages: Sequence[WikiPageRecord]) -> list[LintFinding]:
    """空页：正文有效字符不足。"""
    findings: list[LintFinding] = []
    for rec in pages:
        substantive = re.sub(r"\s+", "", rec.body or "")
        substantive = re.sub(r"^#+.*$", "", substantive, flags=re.MULTILINE)
        if len(substantive) < MIN_SUBSTANTIVE_CHARS:
            findings.append(LintFinding("empty_page", rec.title or rec.slug, rec.rel_path))
    return findings


def scan_alias_deficiency(pages: Sequence[WikiPageRecord]) -> list[LintFinding]:
    """缺别名：实体/概念必须至少有一个别名（插件的硬约束）。"""
    findings: list[LintFinding] = []
    for rec in pages:
        if rec.category not in ("entity", "concept"):
            continue
        aliases = [a.strip() for a in rec.aliases if a.strip()]
        if not aliases:
            findings.append(LintFinding("missing_alias", rec.title or rec.slug, rec.rel_path))
    return findings


def scan_tag_violations(pages: Sequence[WikiPageRecord]) -> list[LintFinding]:
    """标签违规：`tags` 里出现词表之外的值，或干脆没有标签。"""
    findings: list[LintFinding] = []
    for rec in pages:
        if rec.category == "entity":
            valid = set(ENTITY_TAGS)
        elif rec.category == "concept":
            valid = set(CONCEPT_TAGS)
        elif rec.category == "source":
            valid = set(SOURCE_TAGS)
        else:
            continue
        invalid = [t for t in rec.tags if t and t not in valid]
        if invalid or not rec.tags:
            detail = ", ".join(invalid) if invalid else "（缺少标签）"
            findings.append(LintFinding("tag_violation", detail, rec.rel_path))
    return findings


def scan_contradiction_markers(pages: Sequence[WikiPageRecord]) -> list[LintFinding]:
    """矛盾标记：frontmatter 里登记了 `contradictions:` 的词条。"""
    findings: list[LintFinding] = []
    for rec in pages:
        if rec.contradictions:
            findings.append(
                LintFinding("contradiction", ", ".join(rec.contradictions), rec.rel_path)
            )
    return findings


def scan_quote_grounding(pages: Sequence[WikiPageRecord]) -> list[LintFinding]:
    """
    引文接地：「来源提及」里的逐字引用必须能在来源页正文中找到。

    两级容错：原样包含 → 归一化后包含。
    """
    by_path = {rec.rel_path: rec for rec in pages}
    source_bodies = [
        _normalize_quote(rec.body)
        for rec in pages
        if rec.category == "source"
    ]
    findings: list[LintFinding] = []
    for rec in pages:
        if rec.category == "source":
            continue
        block = _extract_mentions_section(rec.body)
        if not block:
            continue
        for match in MENTION_LINE_RE.finditer(block):
            quote = match.group(1).strip()
            link = (match.group(2) or "").strip()
            if not quote:
                continue
            grounded = False
            if link:
                target = link.split("|")[0].strip()
                target = target[:-3] if target.lower().endswith(".md") else target
                source = by_path.get(target)
                if source is not None:
                    grounded = _normalize_quote(quote) in _normalize_quote(source.body)
                else:
                    grounded = any(_normalize_quote(quote) in body for body in source_bodies)
            else:
                grounded = any(_normalize_quote(quote) in body for body in source_bodies)
            if not grounded:
                findings.append(LintFinding("ungrounded_quote", quote[:120], rec.rel_path))
    return findings


def _extract_mentions_section(body: str) -> Optional[str]:
    """取出「来源提及」小节的内容。"""
    pattern = re.compile(
        rf"(?m)^##\s+{re.escape(SECTION_LABELS['mentions_in_source'])}\s*$"
    )
    match = pattern.search(body or "")
    if not match:
        return None
    rest = body[match.end():]
    next_h2 = re.search(r"(?m)^##\s+", rest)
    return rest[: next_h2.start()] if next_h2 else rest


def _bigrams(text: str) -> set[str]:
    """
    字符二元组集合（用于标题/别名的相似度比较）。

    先剥掉标点与空白：`wal-log` 与 `walloc` 的差别只是分隔符，
    不该让相似度掉下去。
    """
    cleaned = re.sub(r"[^\w\u4e00-\u9fff]+", "", (text or "").casefold())
    if len(cleaned) < 2:
        return {cleaned} if cleaned else set()
    return {cleaned[i: i + 2] for i in range(len(cleaned) - 1)}


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def find_duplicate_candidates(
    pages: Sequence[WikiPageRecord],
    threshold: float = 0.4,
) -> list[tuple[WikiPageRecord, WikiPageRecord]]:
    """
    程序化重复候选：标题/别名的字符二元组 Jaccard 相似度超阈值。

    只产出**候选**，最终判定交给 LLM（插件的做法：程序化召回 + LLM 精确）。
    """
    candidates: list[tuple[WikiPageRecord, WikiPageRecord]] = []
    targets = [p for p in pages if p.category in ("entity", "concept")]
    for i in range(len(targets)):
        for j in range(i + 1, len(targets)):
            a, b = targets[i], targets[j]
            if a.folder != b.folder:
                # 目录不决定同一性（译名可能分处两个目录），仍作候选
                pass
            names_a = {a.title, a.slug, *(a.aliases or [])}
            names_b = {b.title, b.slug, *(b.aliases or [])}
            best = 0.0
            for na in names_a:
                ga = _bigrams(na)
                for nb in names_b:
                    best = max(best, _jaccard(ga, _bigrams(nb)))
            if best >= threshold:
                candidates.append((a, b))
    return candidates


def detect_duplicates(
    pages: Sequence[WikiPageRecord],
    gateway: LlmGateway,
    system_prompt: str,
    threshold: float = 0.4,
) -> list[dict[str, str]]:
    """
    重复检测：程序化候选 → LLM 标题扫描 → LLM 逐对确认。

    返回 `[{"target": rel_path, "source": rel_path, "reason": "..."}]`。
    """
    targets = [p for p in pages if p.category in ("entity", "concept")]
    if len(targets) < 2:
        return []

    candidate_pairs = find_duplicate_candidates(targets, threshold)
    pairs: list[tuple[WikiPageRecord, WikiPageRecord]] = list(candidate_pairs)

    # LLM 标题扫描：捕捉跨语言/缩写这类程序化特征抓不到的重复
    try:
        listing = "\n".join(f"- {p.rel_path} — {p.title}" for p in targets[:400])
        data = gateway.json(
            [
                {"role": "system", "content": system_prompt},
                {
                    "role": "user",
                    "content": render(
                        LINT_DUPLICATE_CANDIDATES_PROMPT,
                        {"total": len(targets), "page_list": listing},
                    ),
                },
            ],
            temperature=0.0,
            max_tokens=4000,
            default={},
        )
        if isinstance(data, dict):
            by_path = {p.rel_path: p for p in targets}
            for row in data.get("candidates") or []:
                if not isinstance(row, list) or len(row) < 2:
                    continue
                target = _clean_rel(str(row[0]))
                source = _clean_rel(str(row[1]))
                t_rec = by_path.get(target)
                s_rec = by_path.get(source)
                if t_rec and s_rec and (t_rec, s_rec) not in pairs:
                    pairs.append((t_rec, s_rec))
    except Exception:
        pass

    if not pairs:
        return []

    payload = "\n".join(
        f"- {a.rel_path}（{a.title}） ↔ {b.rel_path}（{b.title}）" for a, b in pairs[:60]
    )
    try:
        data = gateway.json(
            [
                {"role": "system", "content": system_prompt},
                {
                    "role": "user",
                    "content": render(LINT_VERIFY_DUPLICATES_PROMPT, {"candidates": payload}),
                },
            ],
            temperature=0.0,
            max_tokens=4000,
            default={},
        )
    except Exception:
        return []
    if not isinstance(data, dict):
        return []
    out: list[dict[str, str]] = []
    for row in data.get("duplicates") or []:
        if not isinstance(row, dict):
            continue
        target = _clean_rel(str(row.get("target") or ""))
        source = _clean_rel(str(row.get("source") or ""))
        if target and source and target != source:
            out.append({"target": target, "source": source, "reason": str(row.get("reason") or "")})
    return out


def _clean_rel(path: str) -> str:
    """把模型给的路径归一成 `folder/slug` 形式。"""
    cleaned = (path or "").strip().replace("\\", "/")
    if cleaned.lower().endswith(".md"):
        cleaned = cleaned[:-3]
    if cleaned.startswith("wiki/"):
        cleaned = cleaned[5:]
    return cleaned.strip("/")


# ── 报告 ────────────────────────────────────────────────────────────────────

def build_lint_report(report: LintReport) -> str:
    """生成人可读的巡检报告（写入 `wiki/lint-report.md`）。"""
    counts: dict[str, int] = {}
    for finding in report.findings:
        counts[finding.kind] = counts.get(finding.kind, 0) + 1

    titles = {
        "dead_link": "悬空双链 (Dead Links)",
        "orphan": "孤儿词条 (Orphans)",
        "empty_page": "空词条 (Empty Pages)",
        "missing_alias": "缺少别名 (Missing Aliases)",
        "tag_violation": "标签违规 (Tag Violations)",
        "ungrounded_quote": "未接地引文 (Ungrounded Quotes)",
        "contradiction": "矛盾标记 (Contradiction Markers)",
    }
    order = [
        "missing_alias", "dead_link", "orphan", "empty_page",
        "tag_violation", "ungrounded_quote", "contradiction",
    ]

    lines = [
        "# Wiki 巡检报告 (lint-report.md)",
        "",
        f"> 共扫描 **{report.total_pages}** 篇词条 · 重复词条对 **{len(report.duplicates)}** 组 · "
        f"耗时 {report.elapsed_seconds:.1f}s",
        "",
    ]
    if not report.findings and not report.duplicates:
        lines.append("未发现问题，知识库结构健康。")
        lines.append("")
        return "\n".join(lines)

    if report.duplicates:
        lines.append(f"## 重复词条 (Duplicates) — {len(report.duplicates)} 组")
        lines.append("")
        for dup in report.duplicates:
            lines.append(f"- 保留 [[{dup['target']}]] ← 合并 [[{dup['source']}]]：{dup.get('reason', '')}")
        lines.append("")

    for kind in order:
        rows = report.by_kind(kind)
        if not rows:
            continue
        lines.append(f"## {titles.get(kind, kind)} — {len(rows)} 条")
        lines.append("")
        for finding in rows:
            lines.append(f"- [[{finding.path}]] {finding.detail}")
        lines.append("")

    summary = " · ".join(f"{titles.get(k, k)} {v}" for k, v in counts.items())
    lines.insert(2, f"> {summary}")
    return "\n".join(lines)


# ── 一键修复（因果顺序）─────────────────────────────────────────────────────

def _merge_duplicates(
    store: Path,
    duplicates: Sequence[dict[str, str]],
    gateway: LlmGateway,
    system_prompt: str,
) -> list[str]:
    """Phase 1：合并重复词条（保留 target，把 source 融合进去后删除 source）。"""
    updated: list[str] = []
    by_path = {rec.rel_path: rec for rec in list_all_pages(store)}
    for dup in duplicates:
        target = by_path.get(dup["target"])
        source = by_path.get(dup["source"])
        if target is None or source is None:
            continue
        try:
            data = gateway.json(
                [
                    {"role": "system", "content": system_prompt},
                    {
                        "role": "user",
                        "content": render(
                            LINT_MERGE_DUPLICATES_PROMPT,
                            {
                                "target_content": target.body.strip(),
                                "source_content": source.body.strip(),
                            },
                        ),
                    },
                ],
                temperature=0.2,
                max_tokens=16000,
                default={},
            )
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        merged_body = str(data.get("body") or "").strip()
        if not merged_body:
            continue
        aliases = list(target.aliases)
        for alias in data.get("aliases") or []:
            if isinstance(alias, str) and alias.strip():
                alias = alias.strip()
                if alias_key(alias) not in {alias_key(a) for a in aliases}:
                    aliases.append(alias)
        sources = list(target.sources) or []
        for ref in source.sources:
            if ref not in sources:
                sources.append(ref)
        meta = {
            "type": target.frontmatter.get("type") or target.category,
            "created": target.created or today_str(),
            "updated": today_str(),
            "sources": sources,
            "tags": target.tags or source.tags,
            "aliases": aliases,
            "reviewed": target.reviewed,
        }
        if target.contradictions:
            meta["contradictions"] = target.contradictions
        write_page_file(target.file_path, meta, merged_body)
        # 重写指向 source 的链接
        _retarget_links(store, source.rel_path, target.rel_path)
        source.file_path.unlink(missing_ok=True)
        updated.append(target.rel_path)
    return updated


def _retarget_links(store: Path, old_rel: str, new_rel: str) -> None:
    """
    把正文里指向 old_rel 的双链改写为 new_rel。

    同时匹配完整路径（`concepts/wal-log`）与裸 slug（`wal-log`）两种写法，
    并保留原有的显示名（`|显示名`）。
    """
    old_stem = old_rel.rsplit("/", 1)[-1]
    pattern = re.compile(
        r"\[\[(?:" + re.escape(old_rel) + r"|" + re.escape(old_stem) + r")(\|[^\]]*)?\]\]"
    )

    def _replace(match: re.Match[str]) -> str:
        # 命名组只有一个；之前误用了 group(3)，匹配成功时会 IndexError。
        suffix = match.group(1) or ""
        return f"[[{new_rel}{suffix}]]"

    for rec in list_all_pages(store):
        content = rec.file_path.read_text(encoding="utf-8", errors="replace")
        if old_rel not in content and old_stem not in content:
            continue
        new_content = pattern.sub(_replace, content)
        if new_content != content:
            rec.file_path.write_text(new_content, encoding="utf-8")


def _complete_aliases(
    store: Path,
    findings: Sequence[LintFinding],
    gateway: LlmGateway,
    system_prompt: str,
) -> list[str]:
    """Phase 0：补齐别名（重复检测的输入，必须先做）。"""
    updated: list[str] = []
    for finding in findings:
        rec = next((r for r in list_all_pages(store) if r.rel_path == finding.path), None)
        if rec is None:
            continue
        try:
            data = gateway.json(
                [
                    {"role": "system", "content": system_prompt},
                    {
                        "role": "user",
                        "content": render(
                            LINT_GENERATE_ALIASES_PROMPT,
                            {"title": rec.title or rec.slug, "body": rec.body[:4000]},
                        ),
                    },
                ],
                temperature=0.0,
                max_tokens=2000,
                default={},
            )
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        aliases = [
            a.strip()
            for a in (data.get("aliases") or [])
            if isinstance(a, str) and a.strip()
        ]
        if not aliases:
            continue
        meta = dict(rec.frontmatter)
        meta["aliases"] = aliases
        meta["updated"] = today_str()
        write_page_file(rec.file_path, meta, rec.body)
        updated.append(rec.rel_path)
    return updated


def _fix_dead_links(
    store: Path,
    findings: Sequence[LintFinding],
    gateway: LlmGateway,
    system_prompt: str,
) -> list[str]:
    """Phase 2：修复悬空双链（改指最相近的词条，或保留原样）。"""
    pages = list_all_pages(store)
    by_path = {rec.rel_path: rec for rec in pages}
    updated: list[str] = []

    by_source: dict[str, list[LintFinding]] = {}
    for finding in findings:
        by_source.setdefault(finding.path, []).append(finding)

    for rel, rows in by_source.items():
        rec = by_path.get(rel)
        if rec is None:
            continue
        candidates = [
            p for p in pages if p.rel_path != rel and p.category != "source"
        ]
        if not candidates:
            continue
        listing = "\n".join(
            f"- {p.rel_path} — {p.title}" + (f" | aliases: {' / '.join(p.aliases)}" if p.aliases else "")
            for p in candidates[:30]
        )
        payload = "\n".join(f"- [[{row.detail}]]" for row in rows)
        try:
            data = gateway.json(
                [
                    {"role": "system", "content": system_prompt},
                    {
                        "role": "user",
                        "content": render(
                            LINT_FIX_DEAD_LINK_PROMPT,
                            {"page_path": rel, "candidates": listing + "\n\n待修复链接：\n" + payload},
                        ),
                    },
                ],
                temperature=0.0,
                max_tokens=3000,
                default={},
            )
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        fixes = data.get("fixes")
        if not isinstance(fixes, list):
            continue
        content = rec.file_path.read_text(encoding="utf-8", errors="replace")
        changed = False
        for fix in fixes:
            if not isinstance(fix, dict):
                continue
            if str(fix.get("action") or "") == "leave":
                continue
            src = str(fix.get("from") or "").strip()
            dst = _clean_rel(str(fix.get("to") or ""))
            if not src or not dst:
                continue
            pattern = re.compile(r"\[\[" + re.escape(src) + r"(\|[^\]]*)?\]\]")

            def _replace(match: re.Match[str], _dst: str = dst) -> str:
                # 保留原来的显示名，避免修复死链时把 `[[x|显示名]]` 变成裸链接
                return f"[[{_dst}{match.group(1) or ''}]]"

            new_content, count = pattern.subn(_replace, content)
            if count:
                content = new_content
                changed = True
        if changed:
            rec.file_path.write_text(content, encoding="utf-8")
            updated.append(rel)
    return updated


def _link_orphans(
    store: Path,
    findings: Sequence[LintFinding],
    gateway: LlmGateway,
    system_prompt: str,
) -> list[str]:
    """Phase 3：为孤儿词条补上相关链接（从已有词条里挑最相关的）。"""
    pages = list_all_pages(store)
    by_path = {rec.rel_path: rec for rec in pages}
    updated: list[str] = []
    for finding in findings:
        rec = by_path.get(finding.path)
        if rec is None:
            continue
        others = [p for p in pages if p.rel_path != rec.rel_path]
        if not others:
            continue
        listing = "\n".join(
            f"- {p.rel_path} — {p.title}" + (f" | aliases: {' / '.join(p.aliases)}" if p.aliases else "")
            for p in others[:30]
        )
        try:
            data = gateway.json(
                [
                    {"role": "system", "content": system_prompt},
                    {
                        "role": "user",
                        "content": (
                            f"词条 [[{rec.rel_path}]]（{rec.title}）当前没有任何词条指向它。\n"
                            f"请从下面的候选里挑出最多 3 个最相关的词条，用于在「相关实体/相关概念」小节里建立链接。\n\n"
                            f"候选词条：\n{listing}\n\n"
                            f'只输出 JSON：{{"links": ["路径1", "路径2"]}}'
                        ),
                    },
                ],
                temperature=0.0,
                max_tokens=2000,
                default={},
            )
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        links = data.get("links")
        if not isinstance(links, list) or not links:
            continue
        picked = [_clean_rel(str(x)) for x in links if isinstance(x, str)][:3]
        picked = [p for p in picked if p and p != rec.rel_path]
        if not picked:
            continue
        body = rec.body.rstrip()
        # 实体页用「相关实体」，概念页用「相关概念」，与生成模板的小节约定一致
        section = (
            SECTION_LABELS["related_entities"]
            if rec.category == "entity"
            else SECTION_LABELS["related_concepts"]
        )
        block = "\n\n## " + section + "\n\n" + "\n".join(
            f"- [[{p}]]" for p in picked
        )
        # 用 write_page_file 写回，保留 frontmatter（直接 write_text 会把
        # frontmatter 一起覆盖掉，词条的 type/sources/aliases 就没了）。
        meta = dict(rec.frontmatter)
        meta["updated"] = today_str()
        write_page_file(rec.file_path, meta, body + block, passthrough_lines=None)
        updated.append(rec.rel_path)
    return updated


def _expand_empty_pages(
    store: Path,
    findings: Sequence[LintFinding],
    gateway: LlmGateway,
    system_prompt: str,
) -> list[str]:
    """Phase 4：补全空词条。"""
    pages = list_all_pages(store)
    by_path = {rec.rel_path: rec for rec in pages}
    updated: list[str] = []
    for finding in findings:
        rec = by_path.get(finding.path)
        if rec is None:
            continue
        context = "\n\n".join(
            f"=== [[{p.rel_path}]] ===\n{p.body[:800]}"
            for p in pages
            if p.rel_path != rec.rel_path and p.category in ("entity", "concept")
        )[:6000]
        try:
            raw = gateway.chat(
                [
                    {"role": "system", "content": system_prompt},
                    {
                        "role": "user",
                        "content": render(
                            LINT_FILL_EMPTY_PAGE_PROMPT,
                            {
                                "page_path": rec.rel_path,
                                "title": rec.title or rec.slug,
                                "page_type": rec.category or "concept",
                                "existing_body": rec.body.strip(),
                                "context": context or "（暂无其它词条）",
                                "date": today_str(),
                                "tags": ", ".join(rec.tags) or "other",
                            },
                        ),
                    },
                ],
                temperature=0.2,
                max_tokens=4000,
            )
        except Exception:
            continue
        meta, body, passthrough = parse_frontmatter_with_passthrough(raw)
        body_text = (body or "").strip()
        # 拒绝明显无效的回复（空内容、纯 JSON 对象、仍然过短），
        # 否则一次模型抽风就会把整页正文覆盖成 `{}`。
        if not body_text:
            continue
        if body_text.startswith("{") and body_text.endswith("}"):
            continue
        if len(re.sub(r"\s+", "", body_text)) < MIN_SUBSTANTIVE_CHARS:
            continue
        final_meta = dict(rec.frontmatter)
        final_meta["updated"] = today_str()
        if meta.get("aliases"):
            final_meta["aliases"] = meta["aliases"]
        write_page_file(rec.file_path, final_meta, body_text, passthrough_lines=passthrough or None)
        updated.append(rec.rel_path)
    return updated


def _retag_violations(
    store: Path,
    findings: Sequence[LintFinding],
) -> list[str]:
    """Phase 5：把越界标签换成合法值（无效值直接丢弃，缺失则给默认标签）。"""
    pages = list_all_pages(store)
    by_path = {rec.rel_path: rec for rec in pages}
    updated: list[str] = []
    for finding in findings:
        rec = by_path.get(finding.path)
        if rec is None:
            continue
        if rec.category == "entity":
            valid = set(ENTITY_TAGS)
            fallback = "other"
        elif rec.category == "concept":
            valid = set(CONCEPT_TAGS)
            fallback = "other"
        elif rec.category == "source":
            valid = set(SOURCE_TAGS)
            fallback = "courseware"
        else:
            continue
        cleaned = [t for t in rec.tags if t in valid]
        if not cleaned:
            cleaned = [fallback]
        if cleaned == rec.tags:
            continue
        meta = dict(rec.frontmatter)
        meta["tags"] = cleaned
        meta["updated"] = today_str()
        write_page_file(rec.file_path, meta, rec.body)
        updated.append(rec.rel_path)
    return updated


def run_lint(
    store: Path,
    gateway: LlmGateway | None = None,
    *,
    schema_text: str = "",
    detect_duplicates_enabled: bool = True,
    progress: Callable[[str], None] | None = None,
) -> LintReport:
    """执行一次只读巡检（不写任何文件）。"""
    import time

    started = time.time()
    pages = list_all_pages(store)
    report = LintReport(total_pages=len(pages))

    if progress:
        progress(
            f"程序化扫描（{len(pages)} 篇词条）：死链 / 孤儿 / 空页 / 别名 / 标签 / 引文接地 / 矛盾标记…"
        )
    report.findings.extend(scan_alias_deficiency(pages))
    report.findings.extend(scan_dead_links(pages))
    report.findings.extend(scan_orphans(pages))
    report.findings.extend(scan_empty_pages(pages))
    report.findings.extend(scan_tag_violations(pages))
    report.findings.extend(scan_quote_grounding(pages))
    report.findings.extend(scan_contradiction_markers(pages))

    if gateway is not None and detect_duplicates_enabled:
        if progress:
            progress("LLM 重复词条判定（耗时步骤，需逐组调用大模型）…")
        report.duplicates = detect_duplicates(
            pages, gateway, build_system_prompt(schema_text)
        )

    report.elapsed_seconds = time.time() - started
    report.report_text = build_lint_report(report)
    return report


def run_smart_fix_all(
    store: Path,
    report: LintReport,
    gateway: LlmGateway,
    *,
    schema_text: str = "",
    progress: Callable[[str], None] | None = None,
) -> list[str]:
    """
    一键修复：按插件的因果顺序执行六个阶段。

    返回被修改的词条路径列表。
    """
    system_prompt = build_system_prompt(schema_text)
    updated: list[str] = []

    def _step(message: str) -> None:
        if progress:
            progress(message)

    _step("Phase 0：补齐别名…")
    updated.extend(_complete_aliases(store, report.by_kind("missing_alias"), gateway, system_prompt))

    _step("Phase 1：合并重复词条…")
    updated.extend(_merge_duplicates(store, report.duplicates, gateway, system_prompt))

    _step("Phase 2：修复悬空双链…")
    updated.extend(_fix_dead_links(store, report.by_kind("dead_link"), gateway, system_prompt))

    _step("Phase 3：链接孤儿词条…")
    updated.extend(_link_orphans(store, report.by_kind("orphan"), gateway, system_prompt))

    _step("Phase 4：补全空词条…")
    updated.extend(_expand_empty_pages(store, report.by_kind("empty_page"), gateway, system_prompt))

    _step("Phase 5：重打越界标签…")
    updated.extend(_retag_violations(store, report.by_kind("tag_violation")))

    # 去重保序
    seen: set[str] = set()
    ordered: list[str] = []
    for path in updated:
        if path not in seen:
            seen.add(path)
            ordered.append(path)
    return ordered


def write_lint_report(store: Path, report: LintReport) -> Path:
    """把巡检报告写入 `wiki/lint-report.md`。"""
    wiki_dir = store / "wiki"
    wiki_dir.mkdir(parents=True, exist_ok=True)
    path = wiki_dir / "lint-report.md"
    path.write_text(report.report_text, encoding="utf-8")
    return path

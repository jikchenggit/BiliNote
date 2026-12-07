"""
问答算子：五级种子级联 + 有据可依的作答。

对应 obsidian-llm-wiki 的：
- `src/wiki/query-engine/pipeline/select-seeds.ts`      —— 五级种子选择
- `src/wiki/query-engine/pipeline/query-keywords.ts`    —— LLM 关键词抽取
- `src/wiki/query-engine/pipeline/seed-selector.ts`     —— LLM 语义选种
- `src/wiki/query-engine/pipeline/assemble-context.ts`  —— 上下文装配
- `src/core/ppr-cascade.ts`                              —— PPR 扩展

五级级联（与插件完全一致）：
1. **Stage 1 词法**：只按 title + aliases 命中（BM25F）；
   强判定 = 覆盖率 ≥ 0.5 且命中数 ≥ 3 且分词可靠（三条**同时**成立）。
2. **Stage 1.5a LLM 关键词**：词法不足时让模型抽出 5~10 个候选关键词。
3. **Stage 1.5b 本地子串扫描**：用关键词扫描**全部**词条（毫秒级、零 token）。
4. **Stage 1.5（旧路径）LLM 选种**：关键词抽取失败时，退回「候选列表 + LLM 选种」。
5. **Stage 3 PPR**：有种子就沿 wikilink 图扩展召回。

若全都没有命中（Stage FALLBACK），返回 `LLM+KB`：明确告知这是**通用知识**回答，
不伪装成 Wiki 有依据。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence
from .graph import (
    LEX_COVERAGE_MIN,
    LEX_FALLBACK_TOP_K,
    LEX_MATCH_MIN_COUNT,
    QUERY_SEED_LLM_MAX_CANDIDATES,
    RETRIEVAL_BUDGET,
    build_graph,
    build_name_tables,
    build_tables,
    lex_match_by_title_and_aliases,
    name_tier_coverage_of,
    ppr_cascade,
    score_pages_bm25f,
)
from .llm import LlmGateway
from .prompts import (
    ANSWER_WITH_CONTEXT_PROMPT,
    GROUNDED_CLAUSES,
    LINKS_BLOCK,
    PLAIN_ANSWER_BLOCK,
    QUERY_KEYWORDS_PROMPT,
    SECTION_LABELS,
    SELECT_SEEDS_PROMPT,
    render,
)
from .store import list_all_pages, parse_index_pages, record_to_lex_page
from .terms import LexPage, lex_is_reliable, tokenize_query

# 单个词条进入上下文的最大字符数
MAX_PAGE_CONTENT_CHARS = 12800
# Wiki 目录名（双链里显示的前缀）
WIKI_FOLDER = "wiki"


@dataclass
class QueryResult:
    """一次问答的结果。"""

    answer: str = ""
    cited: list[str] = field(default_factory=list)
    arm: str = "LLM+KB"
    pure_llm: bool = True
    llm_augmented: bool = False
    pages: list[dict[str, Any]] = field(default_factory=list)
    note: str = ""


def _load_pages(store: Path) -> tuple[list[LexPage], dict[str, str]]:
    """读取全部词条（引用 + 正文），正文用于图构建与 BM25F。"""
    records = list_all_pages(store)
    pages: list[LexPage] = []
    bodies: dict[str, str] = {}
    for rec in records:
        page = record_to_lex_page(rec)
        pages.append(page)
        bodies[page.path] = rec.body
    return pages, bodies


def _pages_from_index(store: Path, index_text: str) -> list[LexPage]:
    """
    优先用 index.md 里的词条行（插件的 index-first 思路），
    再用磁盘上的实际内容补齐 title / aliases / 正文。
    """
    records = {rec.rel_path: rec for rec in list_all_pages(store)}
    pages: list[LexPage] = []
    seen: set[str] = set()

    for entry in parse_index_pages(index_text):
        rec = records.get(entry.path)
        if rec is not None:
            page = record_to_lex_page(rec)
            page.title = entry.title or page.title
            if entry.aliases:
                page.aliases = entry.aliases
            if entry.summary:
                page.summary = entry.summary
            if entry.source_slug:
                page.source_slug = entry.source_slug
            pages.append(page)
            seen.add(entry.path)
            continue
        # 索引里有但磁盘上没有（被删除/未创建）→ 仍作为已知目标参与图构建
        pages.append(
            LexPage(
                path=entry.path,
                title=entry.title,
                aliases=list(entry.aliases),
                summary=entry.summary,
                text="",
                source_slug=entry.source_slug,
            )
        )
        seen.add(entry.path)

    for rel, rec in records.items():
        if rel in seen:
            continue
        pages.append(record_to_lex_page(rec))
    return pages


def _generate_query_keywords(
    question: str,
    gateway: LlmGateway,
) -> list[str]:
    """Stage 1.5a：LLM 抽取候选关键词（best-effort，失败返回空列表）。"""
    prompt = render(QUERY_KEYWORDS_PROMPT, {}) + f"\n\n用户问题：{question}"
    try:
        data = gateway.json(
            [{"role": "user", "content": prompt}],
            temperature=0.0,
            max_tokens=2000,
            default={},
        )
    except Exception:
        return []
    if not isinstance(data, dict):
        return []
    raw = data.get("keywords")
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            continue
        keyword = item.strip()
        if not keyword or len(keyword.split()) > 5:
            continue
        key = keyword.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append(keyword)
        if len(out) >= 10:
            break
    return out


def _scan_by_keywords(pages: Sequence[LexPage], keywords: Sequence[str]) -> list[LexPage]:
    """Stage 1.5b：本地子串扫描全部词条（毫秒级、零 token）。"""
    if not keywords:
        return []
    terms, corpus = build_tables(pages)
    scored = score_pages_bm25f(pages, keywords, terms, corpus)
    return [page for page, _, _ in scored]


def _select_seeds_with_llm(
    question: str,
    pages: Sequence[LexPage],
    gateway: LlmGateway,
) -> list[str]:
    """Stage 1.5（旧路径）：把候选词条交给 LLM 语义挑选（最多 3 个）。"""
    listing = "\n".join(
        f"- {p.path} — {p.title}" + (f" | aliases: {' / '.join(p.aliases)}" if p.aliases else "")
        for p in pages[:QUERY_SEED_LLM_MAX_CANDIDATES]
    )
    prompt = render(SELECT_SEEDS_PROMPT, {}) + f"\n\n用户问题：{question}\n\n可用词条：\n{listing}"
    try:
        data = gateway.json(
            [{"role": "user", "content": prompt}],
            temperature=0.0,
            max_tokens=2000,
            default={},
        )
    except Exception:
        return []
    if not isinstance(data, dict):
        return []
    raw = data.get("seeds")
    if not isinstance(raw, list):
        return []
    known = {p.path for p in pages}
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        path = item.strip().replace("\\", "/")
        path = path[:-3] if path.lower().endswith(".md") else path
        if path in known and path not in out:
            out.append(path)
        if len(out) >= 3:
            break
    return out


def _truncate_page(body: str, limit: int = MAX_PAGE_CONTENT_CHARS) -> str:
    """按字符上限裁剪词条正文（保留开头的信息密度最高部分）。"""
    text = (body or "").strip()
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + "\n\n（正文过长，已截断）"


def assemble_context(
    pages: Sequence[LexPage],
    bodies: dict[str, str],
    arm_label: str,
    pure_llm: bool,
    note_context: str = "",
    include_citations: bool = True,
) -> tuple[str, list[str], bool]:
    """
    装配问答上下文。

    返回 (system_prompt, 引用的词条路径列表, 是否纯通用知识模式)。
    `pure_llm` 为真时**不注入任何词条正文**——插件的立场是：
    没有词条依据时，不要把通用知识伪装成词条内容。

    `include_citations=False` 时要求模型不要输出 `[[...]]` 双链与依据清单，
    用于右侧「AI 对话」这类不想看到引用块的场景。
    """
    if pure_llm:
        page_bodies: list[str] = []
        cited: list[str] = []
    else:
        page_bodies = []
        cited = []
        for page in pages:
            body = _truncate_page(bodies.get(page.path, ""))
            if not body.strip():
                # 索引里有但磁盘上没有正文（已删除/未建页）：不要送进上下文，
                # 否则模型会看到一个空标题页并据此编造内容。
                continue
            page_bodies.append(f"## {WIKI_FOLDER}/{page.path}\n\n{body}")
            cited.append(page.path)

        # 选中的词条全都没有正文 → 不能假装「有据可依」，按通用知识模式作答
        if not page_bodies:
            pure_llm = True

    retrieval_note = (
        f"（本次通过 {arm_label} 检索选中了 {len(cited)} 个词条。）"
        if cited and not pure_llm
        else "（没有检索到相关词条，请基于通用知识回答并说明这一点。）"
    )
    grounded_clauses = "" if pure_llm else render(
        GROUNDED_CLAUSES, {"mentions_label": SECTION_LABELS["mentions_in_source"]}
    )
    links_block = render(
        LINKS_BLOCK if include_citations else PLAIN_ANSWER_BLOCK,
        {"wiki_folder": WIKI_FOLDER},
    )

    system = render(
        ANSWER_WITH_CONTEXT_PROMPT,
        {
            "retrieval_note": retrieval_note,
            "page_bodies": "\n\n---\n\n".join(page_bodies) if page_bodies else "（无）",
            "grounded_clauses": grounded_clauses,
            "links_block": links_block,
        },
    )
    if note_context.strip():
        system += f"\n\n**当前视频笔记（仅作背景参考，不作为词条依据）：**\n{note_context.strip()[:6000]}"
    return system, cited, pure_llm


def _strip_citations(text: str) -> str:
    """
    去掉答案里的引用痕迹（`include_citations=False` 时使用）。

    模型即使被要求「不要引用」也偶尔会写，所以这里再兜一层：
    `[[path|显示名]]` 保留显示名，`[[path]]` 直接删除，末尾的
    「依据词条清单」小节整段去掉。
    """
    import re

    cleaned = re.sub(r"\[\[[^\]|]+\|([^\]]+)\]\]", r"\1", text or "")
    cleaned = re.sub(r"\[\[[^\]]+\]\]", "", cleaned)
    cleaned = re.sub(
        r"(?ms)^[ \t]*(?:#{1,6}[ \t]*|\*\*)?依据词条清单.*$",
        "",
        cleaned,
    )
    return cleaned.strip()


def query_wiki(
    store: Path,
    question: str,
    gateway: LlmGateway,
    *,
    note_context: str = "",
    top_n: int = RETRIEVAL_BUDGET,
    include_citations: bool = True,
    system_prompt: str = "",
    progress=None,
    on_delta=None,
) -> QueryResult:
    """
    执行一次 Wiki 问答。

    `progress(stage, message)` 用于向前端反馈当前阶段；
    `on_delta(text)` 提供时最终回答走流式生成（边生成边回调增量正文），
    否则保持一次性返回全文；
    `include_citations=False` 时不要求模型输出双链/依据清单，
    并在返回前把残留的 `[[...]]` 清理掉。
    `system_prompt` 是用户自定义补充指令，追加到内置系统提示词之后
    （空串不追加），不覆盖检索/引用等内置约束。
    """
    result = QueryResult()

    index_file = store / "wiki" / "index.md"
    index_text = index_file.read_text(encoding="utf-8") if index_file.exists() else ""
    pages = _pages_from_index(store, index_text)
    if not pages:
        result.answer = (
            "课程 Wiki 还没有任何词条。请先在「传课件」或「笔记入库」中导入资料，"
            "之后再提问即可获得基于词条的有据回答。"
        )
        result.note = "知识库为空"
        return result

    _disk_pages, bodies = _load_pages(store)
    body_map = {p.path: p.text for p in _disk_pages}
    # 索引里的页没有正文时，用磁盘内容补齐（索引可能滞后）
    for page in pages:
        if not page.text and body_map.get(page.path):
            page.text = body_map[page.path]

    graph = build_graph(pages, bodies={p.path: p.text for p in pages})

    name_terms, name_corpus = build_name_tables(pages)
    full_terms, full_corpus = build_tables(pages)

    # ── Stage 1：词法 ──────────────────────────────────────────────────────
    if progress:
        progress("searching", "正在检索词条...")
    lex_hits = lex_match_by_title_and_aliases(question, pages, name_terms, name_corpus)
    tokens = tokenize_query(question)
    reliable = lex_is_reliable(tokens)
    coverage = name_tier_coverage_of(
        question, lex_hits[0][0] if lex_hits else None, name_corpus
    )
    lex_strong = (
        coverage >= LEX_COVERAGE_MIN
        and len(lex_hits) >= LEX_MATCH_MIN_COUNT
        and reliable
    )

    seeds: list[str] = []
    arm = "LLM+KB"
    pure_llm = True
    llm_augmented = False

    if lex_strong:
        seeds = [page.path for page, _ in lex_hits[:LEX_FALLBACK_TOP_K]]
        arm = "Lex+PPR"
        pure_llm = False
    else:
        # ── Stage 1.5a：LLM 关键词 ────────────────────────────────────────
        if progress:
            progress("searching", "词法召回不足，正在用大模型抽取检索关键词...")
        keywords = _generate_query_keywords(question, gateway)
        keyword_hits = _scan_by_keywords(pages, keywords) if keywords else []
        if keyword_hits:
            seeds = [p.path for p in keyword_hits[:LEX_FALLBACK_TOP_K]]
            arm = "LLM+PPR"
            pure_llm = False
            llm_augmented = True
        else:
            # ── Stage 1.5（旧路径）：LLM 选种 ─────────────────────────────
            candidates = [page for page, _ in lex_hits[:QUERY_SEED_LLM_MAX_CANDIDATES]] or list(pages)
            llm_seeds = _select_seeds_with_llm(question, candidates, gateway)
            if llm_seeds:
                seeds = llm_seeds
                arm = "LLM+PPR"
                pure_llm = False
                llm_augmented = True
            elif lex_hits:
                seeds = [page.path for page, _ in lex_hits[:LEX_FALLBACK_TOP_K]]
                arm = "Lex++PPR"
                pure_llm = False
            else:
                seeds = []
                arm = "LLM+KB"
                pure_llm = True

    # ── Stage 3：PPR 扩展 ─────────────────────────────────────────────────
    matches = []
    if not pure_llm and seeds:
        if progress:
            progress("expanding", "正在沿知识图谱扩展召回...")
        matches = ppr_cascade(
            question,
            pages,
            graph=graph,
            seeds=seeds,
            terms_list=full_terms,
            corpus=full_corpus,
            top_n=top_n,
        )

    selected: list[LexPage] = []
    seen: set[str] = set()
    for match in matches:
        if match.page.path in seen:
            continue
        seen.add(match.page.path)
        selected.append(match.page)

    # PPR 没有结果时退回词法命中，保证至少有内容可依据
    if not selected and not pure_llm:
        for page, _ in lex_hits[:top_n]:
            if page.path not in seen:
                seen.add(page.path)
                selected.append(page)

    extra_instruction = (system_prompt or "").strip()
    system_prompt, cited, effective_pure_llm = assemble_context(
        selected, bodies, arm, pure_llm, note_context=note_context,
        include_citations=include_citations,
    )
    if extra_instruction:
        system_prompt += "\n\n**用户补充指令（在不违反上述检索与引用约束的前提下遵循）：**\n" + extra_instruction[:4000]

    if progress:
        progress("answering", "正在生成回答...")
    user_prompt = f"问题：{question}"
    answer_messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_prompt},
    ]
    if on_delta is not None:
        answer = gateway.chat_stream(
            answer_messages,
            temperature=0.2,
            # 推理模型的思考 token 计入 max_tokens，预留余量避免正文被挤空
            max_tokens=16000,
            on_delta=on_delta,
        )
    else:
        answer = gateway.chat(
            answer_messages,
            temperature=0.2,
            # 推理模型的思考 token 计入 max_tokens，预留余量避免正文被挤空
            max_tokens=16000,
        )
    if not include_citations:
        answer = _strip_citations(answer)

    result.answer = answer
    result.cited = cited
    result.arm = arm
    result.pure_llm = effective_pure_llm
    result.llm_augmented = llm_augmented
    result.pages = [
        {"path": p.path, "title": p.title, "aliases": p.aliases, "summary": p.summary}
        for p in selected
    ]
    if effective_pure_llm:
        result.note = "知识库中没有匹配该问题的词条，回答来自通用知识，请自行核验。"
    return result

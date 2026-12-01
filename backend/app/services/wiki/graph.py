"""
零嵌入图引擎：wikilink 知识图谱 + Monte Carlo PPR + Max-Fusion 组装。

对应 obsidian-llm-wiki 的：
- `src/core/build-graph.ts` —— 从正文 `[[wikilink]]` 抽取有向边；
- `src/core/monte-carlo-ppr.ts` —— Monte Carlo 个性化 PageRank（Fogaras 2005）；
- `src/core/assembly.ts` —— `maxFuse`（max fusion）与 `assembleWithCoverage`（来源覆盖贪心挑选）；
- `src/core/ppr-cascade.ts` —— 三段级联（lex / lex-seeded-ppr / graph-first-ppr）。

核心思想（与插件一致）：
1. 不使用 embedding、不使用向量库，**`[[双链]]` 本身就是知识图谱**；
2. PPR 的行走是**输入的函数**（种子化 RNG），同一问题两次检索结果一致；
3. 融合用 **max fusion**（各通道按自身最优归一化后取最大值）而非分数相加，
   避免不同量纲的手工权重；
4. 组装阶段用**分层带（tier band）**保证「本次检索付费得到的种子」一定被送达，
   再用**来源覆盖贪心**在同层内分散来源。

纯函数，无 IO。
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Sequence

from .slug import alias_key
from .terms import (
    CorpusTerms,
    LexPage,
    PageTerms,
    bm25f_score,
    build_corpus_terms,
    build_page_terms,
    name_tier_coverage,
    segment,
    tokenize_query,
)

# ── 检索超参（与插件 src/constants.ts 对齐）────────────────────────────────
RETRIEVAL_BUDGET = 20           # 交付给读者的页面数
PPR_NUM_WALKS = 3000            # 每个种子的蒙特卡洛行走次数
PPR_MAX_STEPS = 10              # 单次行走最大步数
PPR_DAMPING = 0.30              # 传回种子的概率
COVERAGE_LAMBDA = 0             # 来源覆盖权重（插件实测：>0 会显著损失召回）
PPR_MIN_PAGES = 30              # 图成熟度门槛
PPR_MIN_EDGES = 30
PPR_MIN_EDGE_DENSITY = 1.0
PPR_SEED_MIN_DEGREE = 1
LEX_MATCH_MIN_COUNT = 3         # Stage1 命中数低于此值 → 升级到 LLM 关键词阶段
LEX_COVERAGE_MIN = 0.5          # Stage1 名称层覆盖率门槛
LEX_FALLBACK_TOP_K = 5          # 兜底种子数
QUERY_SEED_LLM_MAX_CANDIDATES = 50
RRF_K = 60                      # max fusion 的 k

# `[[path]]` / `[[path|显示名]]` / `[[path#锚点|显示名]]`
WIKI_LINK_RE = re.compile(r"\[\[([^\]|#]+?)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]")


@dataclass
class Graph:
    """wikilink 有向图。`nodes` 是全部已知页面路径，`edges` 给出每个节点的出边。"""

    nodes: list[str]
    edges: dict[str, list[str]]

    def degree(self, node: str) -> int:
        return len(self.edges.get(node, ()))

    def edge_count(self) -> int:
        return sum(len(v) for v in self.edges.values())


@dataclass
class RankedCandidate:
    """某个通道里的一次命中（rank 从 1 开始）。"""

    item: LexPage
    rank: int


@dataclass
class RrfInput:
    """一个检索通道的排序结果。"""

    candidates: list[RankedCandidate]
    channel: str


@dataclass
class FusedItem:
    """融合后的候选项，携带分层带与来源标记（供组装阶段使用）。"""

    item: LexPage
    tier: int = 1
    source_slug: str | None = None

    @property
    def key(self) -> str:
        return self.item.path


@dataclass
class AssemblyResult:
    picked: list[tuple[FusedItem, float, float, str | None]] = field(default_factory=list)
    picked_sources: int = 0
    pool_sources: int = 0
    dominant_share: float = 0.0
    unattributed_picked: int = 0
    single_source_pool: bool = False
    unattributed_pool: bool = False


@dataclass
class PageMatch:
    page: LexPage
    score: float
    arm: str


# ── 图构建 ──────────────────────────────────────────────────────────────────

def _index_by_stem(all_paths: Iterable[str]) -> dict[str, str]:
    """slug（末段）→ 完整路径。同名时先出现者胜出，与插件 pathBySlug 一致。"""
    index: dict[str, str] = {}
    for path in all_paths:
        stem = path.rsplit("/", 1)[-1] or path
        index.setdefault(stem, path)
    return index


def edges_for_page(
    content: str,
    source_path: str,
    all_paths: Sequence[str],
    alias_index: dict[str, str] | None = None,
) -> list[str]:
    """
    单页正文产生的出边（按出现顺序，去重，去掉自环）。

    解析顺序（与插件一致）：
    1. 完整路径命中（`entities/Foo`）；
    2. 原始目标命中（带 `wiki/` 前缀时）；
    3. 仅 slug 命中（`[[Foo]]`）；
    4. 别名命中（插件没有这一步，BiliNote 额外支持，便于 `[[KES]]` 之类检索）。
    """
    all_set = set(all_paths)
    by_stem = _index_by_stem(all_paths)
    alias_index = alias_index or {}

    seen: set[str] = set()
    out: list[str] = []
    for match in WIKI_LINK_RE.finditer(content or ""):
        raw_target = match.group(1).strip()
        if not raw_target:
            continue
        target = raw_target.replace("\\", "/")
        if target.lower().endswith(".md"):
            target = target[:-3]

        resolved: str | None = None
        if target in all_set:
            resolved = target
        else:
            stem = target.rsplit("/", 1)[-1]
            if "/" not in target and stem in by_stem:
                resolved = by_stem[stem]
            else:
                key = alias_key(stem)
                if key in alias_index:
                    resolved = alias_index[key]
        if resolved is None or resolved == source_path or resolved in seen:
            continue
        seen.add(resolved)
        out.append(resolved)
    return out


def build_graph(
    pages: Sequence[LexPage],
    bodies: dict[str, str] | None = None,
) -> Graph:
    """
    由页面列表构建 wikilink 图。

    `pages` 为词条引用列表（path 为 `entities/Foo` 形式，不带 `.md`）；
    `bodies` 为 path → 正文 的映射，缺省时只保留节点不建边。
    """
    all_paths = [p.path for p in pages]

    alias_index: dict[str, str] = {}
    for page in pages:
        for alias in page.aliases:
            key = alias_key(alias)
            if key and key not in alias_index:
                alias_index[key] = page.path

    edges: dict[str, list[str]] = {path: [] for path in all_paths}
    for page in pages:
        body = (bodies or {}).get(page.path)
        if body is None:
            continue
        edges[page.path] = edges_for_page(body, page.path, all_paths, alias_index)
    return Graph(nodes=all_paths, edges=edges)


def build_reverse_adjacency(graph: Graph) -> dict[str, list[str]]:
    """反向邻接表：节点 → 指向它的节点。"""
    incoming: dict[str, list[str]] = {}
    for src, targets in graph.edges.items():
        for dst in targets:
            incoming.setdefault(dst, []).append(src)
    return incoming


# ── 确定性随机数 ────────────────────────────────────────────────────────────

def make_seeded_rng(seed: str) -> Callable[[], float]:
    """FNV-1a 哈希 + mulberry32：同一 seed 永远产生同一串随机数。"""
    h = 2166136261
    for ch in seed:
        h ^= ord(ch) & 0xFF
        h = (h * 16777619) & 0xFFFFFFFF
    state = (h ^ 0x9E3779B9) & 0xFFFFFFFF

    def _rng() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & 0xFFFFFFFF
        t = state
        t = (t ^ (t >> 15)) * (t | 1) & 0xFFFFFFFF
        t ^= (t + ((t ^ (t >> 7)) * (t | 61) & 0xFFFFFFFF)) & 0xFFFFFFFF
        t &= 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return _rng


def seeded_rng_from(query: str, seeds: Sequence[str]) -> Callable[[], float]:
    """一次检索一个随机源：种子只依赖问题与种子集合（排序后拼接）。"""
    joined = "\x01".join(sorted(seeds))
    return make_seeded_rng(f"{query}\x00{joined}")


# ── Monte Carlo PPR ─────────────────────────────────────────────────────────

def personalized_page_rank(
    graph: Graph,
    seed: str,
    num_walks: int = PPR_NUM_WALKS,
    max_steps: int = PPR_MAX_STEPS,
    damping: float = PPR_DAMPING,
    rng: Callable[[], float] | None = None,
) -> dict[str, float]:
    """
    蒙特卡洛个性化 PageRank。

    每次行走：从 seed 出发，每步以 `damping` 概率传回 seed，
    否则等概率随机走一条出边；走满 `max_steps` 步。
    死胡同（无出边）按标准 PPR 规则传回 seed。
    """
    if seed not in graph.edges and seed not in graph.nodes:
        return {}
    rand = rng or make_seeded_rng(seed)

    visit_counts: dict[str, int] = {seed: num_walks}
    for _ in range(num_walks):
        current = seed
        for _step in range(max_steps):
            if rand() < damping:
                current = seed
                visit_counts[current] = visit_counts.get(current, 0) + 1
                continue
            outgoing = graph.edges.get(current)
            if not outgoing:
                current = seed
                visit_counts[current] = visit_counts.get(current, 0) + 1
                continue
            current = outgoing[int(rand() * len(outgoing)) % len(outgoing)]
            visit_counts[current] = visit_counts.get(current, 0) + 1

    total = sum(visit_counts.values())
    if total <= 0:
        return {}
    return {node: count / total for node, count in visit_counts.items()}


def ppr_from_seeds(
    graph: Graph,
    seeds: Sequence[str],
    query: str,
    num_walks: int = PPR_NUM_WALKS,
    max_steps: int = PPR_MAX_STEPS,
    damping: float = PPR_DAMPING,
    rng: Callable[[], float] | None = None,
) -> dict[str, float]:
    """多种子 PPR：每个种子单独行走，按节点取最大分。"""
    walk_rng = rng or seeded_rng_from(query, list(seeds))
    merged: dict[str, float] = {}
    for seed in seeds:
        if seed not in graph.nodes:
            continue
        result = personalized_page_rank(
            graph, seed, num_walks=num_walks, max_steps=max_steps, damping=damping, rng=walk_rng
        )
        for node, score in result.items():
            if score > merged.get(node, 0.0):
                merged[node] = score
    return merged


# ── 融合与组装 ──────────────────────────────────────────────────────────────

def _candidate_key(item: Any) -> str:
    """候选项的稳定标识：`FusedItem` 用 key，裸 `LexPage` 用 path。"""
    key = getattr(item, "key", None)
    if isinstance(key, str):
        return key
    return str(getattr(item, "path", ""))


def max_fuse(lists: Sequence[RrfInput], k: int = RRF_K) -> list[tuple[FusedItem, float, int]]:
    """
    Max fusion：每个通道按**自身最优贡献**归一化，再逐页取最大值。

    相比 RRF 求和，max fusion 保证「某通道认为最好的页面」不会被另一个通道
    看不见它的事实拖低；并列时取更靠前的通道（词法通道优先）。
    """
    by_key: dict[str, list[Any]] = {}
    for li, rrf in enumerate(lists):
        if not rrf.candidates:
            continue
        best = 0.0
        for cand in rrf.candidates:
            contribution = 1.0 / (k + cand.rank)
            best = max(best, contribution)
        if best <= 0:
            continue
        for cand in rrf.candidates:
            normalised = (1.0 / (k + cand.rank)) / best
            key = _candidate_key(cand.item)
            existing = by_key.get(key)
            if existing is None:
                by_key[key] = [cand.item, normalised, 1, li]
                continue
            if normalised > existing[1]:
                existing[1] = normalised
                existing[3] = li
            elif normalised == existing[1] and li < existing[3]:
                existing[3] = li
            existing[2] += 1

    ordered = sorted(
        by_key.values(),
        key=lambda row: (-row[1], row[3], _candidate_key(row[0])),
    )
    return [(row[0], row[1], row[2]) for row in ordered]


def assemble_with_coverage(
    candidates: Sequence[tuple[FusedItem, float]],
    budget: int,
    coverage_lambda: float = COVERAGE_LAMBDA,
) -> AssemblyResult:
    """
    分层带 + 来源覆盖的贪心挑选。

    - **分层带是承诺不是权重**：tier 更小的候选永远先被选中，哪怕分数更低；
      本次检索「付费得到」的种子（LLM 语义选择或词法 top-K）落在 tier 0。
    - **来源覆盖是递减收益**：`effective = score / (1 + λ · 该来源已选数)`；
      λ 默认 0（插件实测：>0 会损失 25%~55% 的召回）。
    - 没有来源标记的页面**永不降权**（老知识库大量页面没有 sources 引用）。
    """
    pool_sources = {c[0].source_slug for c in candidates if c[0].source_slug}
    remaining = sorted(candidates, key=lambda c: (c[0].tier, -c[1]))

    taken: dict[str, int] = {}
    picked: list[tuple[FusedItem, float, float, str | None]] = []
    while len(picked) < budget and remaining:
        lowest_tier = remaining[0][0].tier
        best_index = 0
        best_effective = float("-inf")
        for i, (item, score) in enumerate(remaining):
            if item.tier != lowest_tier:
                continue
            penalty = 0.0
            if item.source_slug:
                penalty = coverage_lambda * taken.get(item.source_slug, 0)
            effective = score / (1.0 + penalty)
            if effective > best_effective:
                best_effective = effective
                best_index = i
        chosen, score = remaining.pop(best_index)
        slug = chosen.source_slug
        if slug:
            taken[slug] = taken.get(slug, 0) + 1
        picked.append((chosen, score, best_effective, slug))

    picked_sources = {slug for _, _, _, slug in picked if slug}
    per_source: dict[str, int] = {}
    unattributed = 0
    for _, _, _, slug in picked:
        if not slug:
            unattributed += 1
            continue
        per_source[slug] = per_source.get(slug, 0) + 1
    dominant = (max(per_source.values()) / len(picked)) if picked and per_source else 0.0

    return AssemblyResult(
        picked=picked,
        picked_sources=len(picked_sources),
        pool_sources=len(pool_sources),
        dominant_share=dominant,
        unattributed_picked=unattributed,
        single_source_pool=len(pool_sources) == 1,
        unattributed_pool=len(pool_sources) == 0,
    )


# ── 词法通道 ────────────────────────────────────────────────────────────────

def build_tables(pages: Sequence[LexPage]) -> tuple[list[PageTerms], CorpusTerms]:
    """构建 BM25F 词表（title / aliases / summary / body 四个字段）。"""
    terms = [
        build_page_terms(p.title, p.aliases, p.summary, p.text)
        for p in pages
    ]
    return terms, build_corpus_terms(terms)


def build_name_tables(pages: Sequence[LexPage]) -> tuple[list[PageTerms], CorpusTerms]:
    """
    构建「名称层」词表：只有 title + aliases。

    Stage 1 的词法打分与覆盖率闸门**必须共用同一张 IDF 表**：
    闸门问的是「问题词有多少落在某个页面的名字上」，
    若打分用的是正文层 IDF、闸门用的是名称层 IDF，两者就不再可比。
    """
    terms = [build_page_terms(p.title, p.aliases, "", "") for p in pages]
    return terms, build_corpus_terms(terms)


def score_pages_bm25f(
    pages: Sequence[LexPage],
    needles: Sequence[str],
    terms_list: Sequence[PageTerms],
    corpus: CorpusTerms,
) -> list[tuple[LexPage, float, int]]:
    """
    BM25F 打分：返回 (页面, 分数, 命中词数)，按分数 → 命中广度 → 路径排序。

    查询词先 `segment` 切成与索引同构的词项，否则中文整句永远匹配不上。
    """
    query_terms: list[str] = []
    for needle in needles:
        query_terms.extend(segment(needle))
    unique_terms = list(dict.fromkeys(query_terms))

    scored: list[tuple[LexPage, float, int]] = []
    for i, page in enumerate(pages):
        score = bm25f_score(unique_terms, terms_list[i], corpus)
        if score <= 0:
            continue
        found = 0
        page_terms = terms_list[i]
        for needle in needles:
            for term in segment(needle):
                if any(page_terms.fields[f].tf.get(term) for f in page_terms.fields):
                    found += 1
                    break
        scored.append((page, score, found))
    scored.sort(key=lambda row: (-row[1], -row[2], row[0].path))
    return scored


def lex_match_by_title_and_aliases(
    query: str,
    pages: Sequence[LexPage],
    name_terms: Sequence[PageTerms],
    name_corpus: CorpusTerms,
) -> list[tuple[LexPage, float]]:
    """Stage 1：只按 title + aliases 命中（不看正文），返回 (页面, 分数)。"""
    tokens = tokenize_query(query)
    if not tokens:
        return []
    scored = score_pages_bm25f(pages, tokens, name_terms, name_corpus)
    return [(page, score) for page, score, _ in scored]


def lex_match(
    query: str,
    pages: Sequence[LexPage],
    terms_list: Sequence[PageTerms] | None = None,
    corpus: CorpusTerms | None = None,
) -> list[LexPage]:
    """答案通道的词法匹配：title + aliases + summary + body。"""
    tokens = tokenize_query(query)
    if not tokens:
        return []
    if terms_list is None or corpus is None:
        terms_list, corpus = build_tables(pages)
    scored = score_pages_bm25f(pages, tokens, terms_list, corpus)
    return [page for page, _, _ in scored]


def name_tier_coverage_of(
    query: str,
    top_page: LexPage | None,
    name_corpus: CorpusTerms,
) -> float:
    """问题词 IDF 中落在 top 页 title+aliases 上的比例（0~1，无绝对分数漂移）。"""
    if top_page is None:
        return 0.0
    tokens = tokenize_query(query)
    query_terms: list[str] = []
    for token in tokens:
        query_terms.extend(segment(token))
    top_terms = build_page_terms(top_page.title, top_page.aliases, "", "")
    return name_tier_coverage(query_terms, top_terms, name_corpus)


# ── PPR 级联 ────────────────────────────────────────────────────────────────

def is_graph_mature(
    graph: Graph,
    min_pages: int = PPR_MIN_PAGES,
    min_edges: int = PPR_MIN_EDGES,
    min_edge_density: float = PPR_MIN_EDGE_DENSITY,
) -> bool:
    """图成熟度探针：节点数、边数、边密度、最大弱连通分量占比。"""
    if len(graph.nodes) < min_pages:
        return False
    edge_count = graph.edge_count()
    if edge_count < min_edges:
        return False
    if edge_count / max(len(graph.nodes), 1) < min_edge_density:
        return False
    if not graph.nodes:
        return False
    incoming = build_reverse_adjacency(graph)
    first = graph.nodes[0]
    visited = {first}
    queue = [first]
    head = 0
    while head < len(queue):
        node = queue[head]
        head += 1
        for nxt in graph.edges.get(node, ()):
            if nxt not in visited:
                visited.add(nxt)
                queue.append(nxt)
        for src in incoming.get(node, ()):
            if src not in visited:
                visited.add(src)
                queue.append(src)
    return len(visited) / len(graph.nodes) > 0.5


def _lex_score_of(page: LexPage, ranked: Sequence[LexPage]) -> float:
    for idx, candidate in enumerate(ranked):
        if candidate.path == page.path:
            return max(1, len(ranked) - idx) / len(ranked)
    return 0.0


def _merge_with_ppr(
    lex: Sequence[LexPage],
    ppr_scores: dict[str, float],
    pages: Sequence[LexPage],
    top_n: int,
    arm: str,
    seed_paths: Sequence[str] = (),
) -> list[PageMatch]:
    """词法 + PPR 两条通道 → max fusion → 分层组装。"""
    by_path = {p.path: p for p in pages}
    seed_set = set(seed_paths)

    def wrap(page: LexPage) -> FusedItem:
        return FusedItem(
            item=page,
            tier=0 if page.path in seed_set else 1,
            source_slug=page.source_slug or None,
        )

    lex_list = [
        RankedCandidate(item=wrap(page), rank=i + 1)
        for i, page in enumerate(lex)
    ]
    ppr_sorted = sorted(
        ((path, score) for path, score in ppr_scores.items() if score > 0),
        key=lambda row: (-row[1], row[0]),
    )
    ppr_list: list[RankedCandidate] = []
    for i, (path, _score) in enumerate(ppr_sorted):
        page = by_path.get(path)
        if page is None:
            continue
        ppr_list.append(RankedCandidate(item=wrap(page), rank=i + 1))

    fused = max_fuse([RrfInput(lex_list, "lex"), RrfInput(ppr_list, "ppr")])
    assembled = assemble_with_coverage([(item, score) for item, score, _ in fused], top_n)
    return [PageMatch(page=item.item, score=score, arm=arm) for item, score, _e, _s in assembled.picked]


def ppr_cascade(
    query: str,
    pages: Sequence[LexPage],
    graph: Graph | None = None,
    seeds: Sequence[str] | None = None,
    terms_list: Sequence[PageTerms] | None = None,
    corpus: CorpusTerms | None = None,
    top_n: int = RETRIEVAL_BUDGET,
) -> list[PageMatch]:
    """
    三段级联检索（与插件 ppr-cascade 一致）：

    1. 图不存在或不成熟 → 纯词法；
    2. 有种子但图稀疏 → lex-seeded-ppr；
    3. 图成熟 → graph-first-ppr（词法命中作为兜底种子）。

    关键约束：**PPR 只在有「与问题相关」的种子时才运行**。
    用任意页面（如 index 第一行）当种子会召回该页的邻居，与问题无关。
    """
    if terms_list is None or corpus is None:
        terms_list, corpus = build_tables(pages)
    lex = lex_match(query, pages, terms_list, corpus)

    explicit_seeds = [s for s in (seeds or []) if graph and s in graph.nodes]

    if graph is None:
        if explicit_seeds:
            fallback = [
                PageMatch(page=p, score=2.0, arm="lex")
                for p in pages
                if p.path in set(explicit_seeds)
            ]
            if fallback:
                return fallback
        return [PageMatch(page=p, score=_lex_score_of(p, lex), arm="lex") for p in lex[:top_n]]

    if not is_graph_mature(graph):
        for candidate_seeds in (explicit_seeds, [p.path for p in lex[:3]]):
            if not candidate_seeds:
                continue
            valid = [s for s in candidate_seeds if graph.degree(s) >= PPR_SEED_MIN_DEGREE]
            if not valid:
                continue
            scores = ppr_from_seeds(graph, valid, query)
            return _merge_with_ppr(lex, scores, pages, top_n, "lex-seeded-ppr", valid)
        return [PageMatch(page=p, score=_lex_score_of(p, lex), arm="lex") for p in lex[:top_n]]

    if explicit_seeds:
        seed_list = explicit_seeds
    elif lex:
        valid = [p.path for p in lex[:3] if graph.degree(p.path) >= PPR_SEED_MIN_DEGREE]
        if not valid:
            return [PageMatch(page=p, score=_lex_score_of(p, lex), arm="lex") for p in lex[:top_n]]
        seed_list = valid
    else:
        return []

    scores = ppr_from_seeds(graph, seed_list, query)
    return _merge_with_ppr(lex, scores, pages, top_n, "graph-first-ppr", seed_list)

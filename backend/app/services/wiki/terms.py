"""
零嵌入检索的词汇层：CJK 感知分词 + BM25F。

对应 obsidian-llm-wiki 的 `src/core/term-index.ts` / `tokenizeQuery`：
- 不使用 embedding / 向量库；
- 英文/数字按词切分，中文/日文/韩文按 2~3 字 n-gram 切分；
- BM25F 对 title / aliases / summary / body 四个字段分别饱和后加权求和；
- `name_tier_coverage` 用 IDF 质量占比判断“问题本身是否已经命中标题”，
  作为是否升级到 LLM 关键词阶段的闸门（无绝对分数、不会漂移）。

纯函数，无 IO。
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Iterable, Sequence

CJK_RANGES = "\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af"
_LATIN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_\-.]*")
_CJK_RE = re.compile(f"[{CJK_RANGES}]+")

FIELD_ORDER: tuple[str, ...] = ("title", "aliases", "summary", "text")
DEFAULT_FIELD_WEIGHTS: dict[str, float] = {
    "title": 3.0,
    "aliases": 2.5,
    "summary": 1.5,
    "text": 1.0,
}
BM25_K1 = 1.2
BM25_B = 0.75

# 单独成词没有区分度的常见中文停用词（只影响是否需要额外切分，不去掉原词）
STOPWORDS_ZH = {
    "什么", "怎么", "如何", "为什", "哪些", "是否", "可以", "我们", "你们",
    "他们", "这个", "那个", "一个", "以及", "还有", "就是", "因为", "所以",
    "但是", "如果", "已经", "进行", "通过", "使用", "支持", "包括",
}


def _segment_cjk(run: str, out: list[str]) -> None:
    n = len(run)
    if n == 1:
        return
    # 整词（短词）保留，长句不保留，避免一个完整句子成为一个巨大 token
    if 2 <= n <= 8:
        out.append(run)
    for size in (2, 3):
        if n < size:
            continue
        for i in range(n - size + 1):
            gram = run[i:i + size]
            if gram not in STOPWORDS_ZH:
                out.append(gram)


def segment(text: str) -> list[str]:
    """把一段文本切成检索词（拉丁词 + CJK n-gram），保持出现顺序并去重。"""
    if not text:
        return []
    lowered = text.casefold()
    raw: list[str] = []
    for m in _LATIN_RE.finditer(lowered):
        token = m.group(0).strip("-._")
        if len(token) >= 2 and not token.isdigit():
            raw.append(token)
        elif len(token) >= 2:
            raw.append(token)
    for m in _CJK_RE.finditer(text):
        _segment_cjk(m.group(0), raw)
    seen: set[str] = set()
    out: list[str] = []
    for token in raw:
        if token and token not in seen:
            seen.add(token)
            out.append(token)
    return out


def tokenize_query(query: str) -> list[str]:
    """查询分词：拉丁词 + CJK 连续片段（单字丢弃，避免噪音）。"""
    if not query:
        return []
    lowered = query.casefold()
    tokens: set[str] = set()
    for m in _LATIN_RE.finditer(lowered):
        token = m.group(0).strip("-._")
        if len(token) >= 2:
            tokens.add(token)
    for m in _CJK_RE.finditer(query):
        run = m.group(0)
        if len(run) >= 2:
            tokens.add(run.casefold())
    return list(tokens)


def query_terms(query: str) -> list[str]:
    """查询最终送入 BM25F 的词项。"""
    return segment(query)


@dataclass
class FieldStat:
    tf: dict[str, int] = field(default_factory=dict)
    length: int = 0


@dataclass
class PageTerms:
    fields: dict[str, FieldStat] = field(default_factory=dict)
    title: str = ""
    aliases: list[str] = field(default_factory=list)


@dataclass
class CorpusTerms:
    df: dict[str, int] = field(default_factory=dict)
    avgdl: dict[str, float] = field(default_factory=dict)
    n: int = 0


def _build_field(texts: Iterable[str]) -> FieldStat:
    tf: dict[str, int] = {}
    length = 0
    for chunk in texts:
        for term in segment(chunk or ""):
            tf[term] = tf.get(term, 0) + 1
            length += 1
    return FieldStat(tf=tf, length=length)


def build_page_terms(title: str, aliases: Sequence[str], summary: str, text: str) -> PageTerms:
    alias_text = " ".join(a for a in aliases if a)
    return PageTerms(
        fields={
            "title": _build_field([title]),
            "aliases": _build_field([alias_text]),
            "summary": _build_field([summary]),
            "text": _build_field([text]),
        },
        title=title,
        aliases=list(aliases),
    )


def build_corpus_terms(pages: Sequence[PageTerms]) -> CorpusTerms:
    df: dict[str, int] = {}
    sums: dict[str, int] = {f: 0 for f in FIELD_ORDER}
    for page in pages:
        terms_in_page: set[str] = set()
        for name in FIELD_ORDER:
            stat = page.fields.get(name) or FieldStat()
            sums[name] += stat.length
            terms_in_page.update(stat.tf.keys())
        for term in terms_in_page:
            df[term] = df.get(term, 0) + 1
    n = len(pages)
    avgdl = {
        name: (sums[name] / n if n else 0.0)
        for name in FIELD_ORDER
    }
    return CorpusTerms(df=df, avgdl=avgdl, n=n)


def idf(term: str, corpus: CorpusTerms) -> float:
    n = max(corpus.n, 1)
    df = corpus.df.get(term, 0)
    return math.log(1.0 + (n - df + 0.5) / (df + 0.5))


def bm25f_score(
    terms: Sequence[str],
    page: PageTerms,
    corpus: CorpusTerms,
    weights: dict[str, float] | None = None,
) -> float:
    """BM25F：每个字段饱和后按字段权重求和，再乘 IDF。"""
    w = weights or DEFAULT_FIELD_WEIGHTS
    unique_terms = list(dict.fromkeys(t for t in terms if t))
    if not unique_terms:
        return 0.0
    score = 0.0
    for term in unique_terms:
        if corpus.df.get(term, 0) <= 0:
            continue
        term_score = 0.0
        for name in FIELD_ORDER:
            stat = page.fields.get(name) or FieldStat()
            tf = stat.tf.get(term, 0)
            if tf <= 0:
                continue
            avgdl = corpus.avgdl.get(name) or 0.0
            norm = (1.0 - BM25_B) + BM25_B * (stat.length / avgdl if avgdl > 0 else 1.0)
            term_score += w.get(name, 1.0) * (tf / (tf + BM25_K1 * norm))
        score += idf(term, corpus) * term_score
    return score


def name_tier_coverage(
    query_term_list: Sequence[str],
    top_page: PageTerms | None,
    corpus: CorpusTerms,
) -> float:
    """
    问题词的 IDF 质量中，有多少落在 top 页面的 title+aliases 上。
    与插件一致：0~1，不受分数尺度影响。
    """
    if top_page is None:
        return 0.0
    total = 0.0
    matched = 0.0
    name_terms = set((top_page.fields.get("title") or FieldStat()).tf) | set(
        (top_page.fields.get("aliases") or FieldStat()).tf
    )
    for term in dict.fromkeys(query_term_list):
        weight = idf(term, corpus)
        if weight <= 0:
            continue
        total += weight
        if term in name_terms:
            matched += weight
    return matched / total if total > 0 else 0.0


def lex_is_reliable(tokens: Sequence[str]) -> bool:
    """至少 2 个多字符词，且多字符词占比 ≥ 50%。"""
    if not tokens:
        return False
    multi = sum(1 for t in tokens if len(t) >= 2)
    return multi >= 2 and multi / len(tokens) >= 0.5


def needle_hits(haystack: str, needle: str) -> bool:
    return bool(needle) and needle in haystack


def score_pages_by_needles(
    pages: Sequence["LexPage"],
    needles: Sequence[str],
) -> list[tuple["LexPage", float, int]]:
    """关键词子串扫描（title / aliases / summary / body），用于 LLM 关键词阶段。"""
    scored: list[tuple[LexPage, float, int]] = []
    lowered = [n.casefold() for n in needles if n]
    for page in pages:
        title = (page.title or "").casefold()
        aliases = [a.casefold() for a in page.aliases]
        summary = (page.summary or "").casefold()
        body = (page.text or "").casefold()
        score = 0.0
        found = 0
        for needle in lowered:
            if needle in title:
                score += 3.0
            elif any(needle in a for a in aliases):
                score += 2.0
            elif needle in summary:
                score += 1.5
            elif needle in body:
                score += 1.0
            else:
                continue
            found += 1
        if score > 0:
            scored.append((page, score, found))
    scored.sort(key=lambda item: (-item[1], -item[2], item[0].path))
    return scored


@dataclass
class LexPage:
    """term-index 对页面引用的最小协议，避免循环依赖。"""

    path: str
    title: str
    aliases: list[str]
    summary: str = ""
    text: str = ""
    source_slug: str = ""

"""
LLM Wiki 服务层测试。

覆盖插件核心机制在 Python 端的等价实现：
- slug / 别名去重规则
- frontmatter 规范（键序、双链加引号、created/reviewed 保护）
- CJK 分词 + BM25F + 名称层覆盖率闸门
- wikilink 图 + 确定性 Monte Carlo PPR + max fusion + 来源覆盖组装
- index.md 行格式（与插件正则严格一致）
- JSON 解析容错（代码围栏 / 思考块 / 尾随逗号）
- Lint 程序化扫描器
- 查询的种子级联与通道标签
"""
from __future__ import annotations

from pathlib import Path

import pytest

from app.services.wiki import graph as wgraph
from app.services.wiki import lint as wlint
from app.services.wiki import store as wstore
from app.services.wiki.frontmatter import (
    merge_frontmatter,
    parse_frontmatter,
    parse_frontmatter_with_passthrough,
    serialize_frontmatter,
)
from app.services.wiki.llm import LlmError, LlmGateway, LlmJsonError, parse_json_response, strip_thinking
from app.services.wiki.prompts import (
    ANALYZE_SOURCE_PROMPT,
    ANSWER_WITH_CONTEXT_PROMPT,
    GENERATE_ENTITY_PAGE_PROMPT,
    GROUNDED_CLAUSES,
    LINKS_BLOCK,
    LINT_VERIFY_DUPLICATES_PROMPT,
    PLAIN_ANSWER_BLOCK,
    render,
)
from app.services.wiki.slug import (
    alias_key,
    compute_slug,
    filter_redundant_aliases,
    slug_keys,
    unique_slug,
)
from app.services.wiki.terms import (
    LexPage,
    build_corpus_terms,
    build_page_terms,
    bm25f_score,
    lex_is_reliable,
    name_tier_coverage,
    segment,
    tokenize_query,
)


# ── slug / 别名 ─────────────────────────────────────────────────────────────

def test_compute_slug_lowercases_and_strips_unsafe():
    assert compute_slug("WAL 日志") == "wal-日志"
    assert compute_slug("a/b:c*d") == "abcd"
    assert compute_slug("  ") != ""


def test_alias_key_is_case_and_nfc_folded():
    assert alias_key("WAL") == alias_key("wal")
    assert alias_key("İ") == "i"


def test_slug_keys_include_title_and_aliases():
    keys = slug_keys("流复制", ["物理复制", "Streaming Replication"])
    assert "流复制" in keys
    assert "物理复制" in keys
    assert "streaming-replication" in keys


def test_filter_redundant_aliases_drops_self_and_occupied():
    out = filter_redundant_aliases(
        "wal",
        ["WAL", "重做日志", "重做日志", "其他页的别名", "x"],
        used_elsewhere=["其他页的别名"],
        min_length=2,
    )
    assert out == ["重做日志"]


def test_unique_slug_appends_counter():
    assert unique_slug("foo", []) == "foo"
    assert unique_slug("foo", ["foo"]) == "foo-2"
    assert unique_slug("foo", ["foo", "foo-2"]) == "foo-3"


# ── frontmatter ─────────────────────────────────────────────────────────────

def test_serialize_frontmatter_uses_canonical_order_and_quotes_wikilinks():
    meta = {
        "aliases": ["别名"],
        "type": "entity",
        "updated": "2026-01-02",
        "created": "2026-01-01",
        "sources": ["[[sources/a]]"],
        "tags": ["product"],
    }
    text = serialize_frontmatter(meta, "正文")
    assert text.startswith("---\n")
    front = text.split("---\n")[1]
    keys = [
        line.split(":")[0]
        for line in front.splitlines()
        if line and not line.startswith((" ", "-"))
    ]
    assert keys == ["type", "created", "updated", "sources", "tags", "aliases"]
    assert '  - "[[sources/a]]"' in text


def test_parse_frontmatter_handles_unquoted_nested_wikilink():
    meta, body = parse_frontmatter("---\nsources:\n  - [[sources/a]]\n---\n正文")
    assert meta["sources"] == ["[[sources/a]]"]
    assert body.strip() == "正文"


def test_merge_frontmatter_preserves_created_and_reviewed():
    existing = "---\ntype: concept\ncreated: 2020-01-01\nreviewed: true\n---\n旧正文"
    meta, body, _ = merge_frontmatter(existing, source_ref="sources/x", new_aliases=["新别名"])
    assert meta["created"] == "2020-01-01"
    assert meta["reviewed"] is True
    assert meta["sources"] == ["[[sources/x]]"]
    assert "新别名" in meta["aliases"]
    assert body.strip() == "旧正文"


def test_parse_frontmatter_keeps_unknown_keys_as_passthrough():
    content = "---\ntype: entity\ncustom_key: 保留我\n---\n正文"
    meta, body, passthrough = parse_frontmatter_with_passthrough(content)
    assert meta["custom_key"] == "保留我"
    assert any("custom_key" in line for line in passthrough)


# ── 分词与 BM25F ────────────────────────────────────────────────────────────

def test_segment_handles_cjk_ngrams_and_latin():
    tokens = segment("WAL 日志机制")
    assert "wal" in tokens
    assert any("日志" in t for t in tokens)
    assert any("机制" in t for t in tokens)


def test_tokenize_query_drops_single_char_cjk():
    tokens = tokenize_query("什么是 WAL")
    assert "wal" in tokens
    assert not any(len(t) == 1 for t in tokens)


def test_bm25f_prefers_title_matches():
    pages = [
        build_page_terms("WAL 日志", ["预写日志"], "写入 ahead 日志", ""),
        build_page_terms("主从复制", ["流复制"], "复制机制", ""),
    ]
    corpus = build_corpus_terms(pages)
    assert bm25f_score(["wal"], pages[0], corpus) > bm25f_score(["wal"], pages[1], corpus)


def test_name_tier_coverage_is_ratio_between_zero_and_one():
    pages = [build_page_terms("WAL 日志", ["预写日志"], "", "")]
    corpus = build_corpus_terms(pages)
    coverage = name_tier_coverage(["wal", "日志"], pages[0], corpus)
    assert 0.0 <= coverage <= 1.0
    assert coverage > 0.0


def test_lex_is_reliable_requires_two_multichar_tokens():
    assert lex_is_reliable(["wal", "log"])
    assert not lex_is_reliable(["wal"])
    assert not lex_is_reliable([])


# ── 图与 PPR ────────────────────────────────────────────────────────────────

def _lex(path: str, title: str, aliases=(), text="", summary="") -> LexPage:
    return LexPage(path=path, title=title, aliases=list(aliases), summary=summary, text=text)


def test_edges_for_page_resolves_paths_stems_and_aliases():
    pages = ["entities/Foo", "concepts/Bar", "concepts/Baz"]
    aliases = {"kes": "concepts/Baz"}
    out = wgraph.edges_for_page(
        "见 [[entities/Foo]]、[[Foo]]、[[Baz]] 与 [[KES]]",
        "entities/Source",
        pages,
        aliases,
    )
    assert out == ["entities/Foo", "concepts/Baz"]


def test_edges_for_page_skips_self_links_and_duplicates():
    out = wgraph.edges_for_page("[[entities/A]] [[entities/A]] [[entities/A]]", "entities/A", ["entities/A"])
    assert out == []


def test_seeded_rng_is_deterministic():
    a = wgraph.make_seeded_rng("seed")
    b = wgraph.make_seeded_rng("seed")
    assert [a() for _ in range(5)] == [b() for _ in range(5)]


def test_personalized_page_rank_keeps_mass_on_isolated_seed():
    g = wgraph.Graph(nodes=["a"], edges={"a": []})
    result = wgraph.personalized_page_rank(g, "a", num_walks=10, max_steps=3)
    assert result["a"] == pytest.approx(1.0)


def test_personalized_page_rank_returns_empty_for_unknown_seed():
    g = wgraph.Graph(nodes=["a"], edges={"a": []})
    assert wgraph.personalized_page_rank(g, "zzz") == {}


def test_max_fuse_keeps_best_of_each_channel():
    lex = wgraph.RankedCandidate(item=_lex("a", "A"), rank=1)
    ppr = wgraph.RankedCandidate(item=_lex("b", "B"), rank=1)
    fused = wgraph.max_fuse([wgraph.RrfInput([lex], "lex"), wgraph.RrfInput([ppr], "ppr")])
    scores = {item.path: score for item, score, _ in fused}
    assert scores["a"] == pytest.approx(scores["b"])
    assert len(fused) == 2


def test_assemble_with_coverage_respects_tier_band():
    seed_item = wgraph.FusedItem(item=_lex("seed", "Seed"), tier=0)
    other_item = wgraph.FusedItem(item=_lex("other", "Other"), tier=1)
    result = wgraph.assemble_with_coverage(
        [(other_item, 1.0), (seed_item, 0.01)], budget=1
    )
    assert result.picked[0][0].item.path == "seed"


def test_assemble_with_coverage_diversifies_sources_when_lambda_enabled():
    items = [
        (wgraph.FusedItem(item=_lex(f"p{i}", f"P{i}"), source_slug="s1"), 1.0)
        for i in range(3)
    ] + [(wgraph.FusedItem(item=_lex("q", "Q"), source_slug="s2"), 0.9)]
    result = wgraph.assemble_with_coverage(items, budget=2, coverage_lambda=1.0)
    assert result.picked_sources == 2


def test_ppr_cascade_falls_back_to_lex_without_graph():
    pages = [_lex("entities/Wal", "WAL 日志", ["预写日志"], "写入 ahead 日志")]
    matches = wgraph.ppr_cascade("WAL 日志", pages, graph=None)
    assert matches and matches[0].page.path == "entities/Wal"
    assert matches[0].arm == "lex"


# ── index.md 行格式（与插件正则严格一致）────────────────────────────────────

def test_parse_index_pages_matches_plugin_line_format():
    index = (
        "## 实体 (Entities)\n\n"
        "- [[entities/wal|WAL 日志]] `aliases: 预写日志, WAL` `source: lesson-1` - 写前日志机制\n"
        "- [[concepts/mvcc|MVCC]] `aliases: 多版本并发控制` - 并发控制机制\n"
    )
    pages = wstore.parse_index_pages(index)
    assert len(pages) == 2
    assert pages[0].path == "entities/wal"
    assert pages[0].title == "wal"
    assert pages[0].aliases == ["预写日志", "WAL"]
    assert pages[0].source_slug == "lesson-1"
    assert pages[0].summary == "写前日志机制"
    assert pages[1].source_slug == ""


def test_parse_index_pages_ignores_non_page_lines():
    index = "- （暂无实体词条）\n- `raw.pdf`\n"
    assert wstore.parse_index_pages(index) == []


def test_regenerated_index_lines_are_parseable(tmp_path: Path):
    store = tmp_path / "store"
    paths = wstore.get_wiki_store(store, "kcsm")
    (paths.entities_dir / "wal.md").write_text(
        "---\ntype: entity\naliases:\n  - 预写日志\nsources:\n  - \"[[sources/lesson]]\"\ntags:\n  - product\n---\n\n"
        "# WAL 日志\n\n写前日志是一种日志。\n",
        encoding="utf-8",
    )
    index_text, counts = wstore.regenerate_index_file(store, "kcsm")
    parsed = wstore.parse_index_pages(index_text)
    assert len(parsed) == 1
    assert parsed[0].path == "entities/wal"
    assert parsed[0].aliases == ["预写日志"]
    assert parsed[0].source_slug == "lesson"
    assert counts["entities"] == 1


# ── 提示词模板渲染 ──────────────────────────────────────────────────────────

def test_render_substitutes_double_brace_placeholders():
    out = render("你好 {{name}}，这是 {{n}} 个", {"name": "WAL", "n": 3})
    assert out == "你好 WAL，这是 3 个"


def test_render_leaves_single_brace_json_examples_intact():
    out = render('{"a": 1} 与 {{x}}', {"x": "v"})
    assert '{"a": 1}' in out
    assert "v" in out


def test_analyze_source_prompt_is_fully_rendered():
    out = render(
        ANALYZE_SOURCE_PROMPT,
        {"source_name": "第1章 WAL.pdf", "content": "KingbaseES 支持 WAL 日志。", "granularity": "重点", "batch_size": 6},
    )
    assert "第1章 WAL.pdf" in out
    assert "KingbaseES 支持 WAL 日志。" in out
    assert "6 个条目" in out
    # 渲染后不应残留任何占位符
    assert "{{" not in out


def test_generate_entity_prompt_is_fully_rendered():
    out = render(
        GENERATE_ENTITY_PAGE_PROMPT,
        {
            "entity_name": "KingbaseES",
            "entity_type": "product",
            "entity_summary": "国产数据库",
            "related_entities": "无",
            "related_concepts": "WAL 日志",
            "extraction_aliases": "Kingbase",
            "related_content": "无",
            "merge_strategy": "新词条",
            "date": "2026-01-01",
            "source_file": "sources/lesson",
            "section_description": "描述",
            "section_related_entities": "相关实体",
            "section_related_concepts": "相关概念",
        },
    )
    assert "KingbaseES" in out
    assert 'sources: ["[[sources/lesson]]"]' in out
    assert "{{" not in out


def test_answer_prompt_and_grounded_clauses_render():
    clauses = render(GROUNDED_CLAUSES, {"mentions_label": "来源提及"})
    assert "来源提及" in clauses
    assert "{{" not in clauses
    links = render(LINKS_BLOCK, {"wiki_folder": "wiki"})
    out = render(
        ANSWER_WITH_CONTEXT_PROMPT,
        {
            "retrieval_note": "（本次通过 Lex+PPR 检索选中了 2 个词条。）",
            "page_bodies": "## wiki/entities/foo\n\n正文",
            "grounded_clauses": clauses,
            "links_block": links,
        },
    )
    assert "Lex+PPR" in out
    assert "## wiki/entities/foo" in out
    assert "[[wiki/entities/词条名|显示名]]" in out
    assert "{{" not in out


def test_plain_answer_block_forbids_citations():
    plain = render(PLAIN_ANSWER_BLOCK, {"wiki_folder": "wiki"})
    assert "不要" in plain
    assert "依据词条清单" in plain
    assert "{{" not in plain


def test_lint_prompt_renders_candidates_without_placeholders():
    out = render(LINT_VERIFY_DUPLICATES_PROMPT, {"candidates": "- a ↔ b"})
    assert "- a ↔ b" in out
    assert "{{" not in out


# ── 存储层辅助 ─────────────────────────────────────────────────────────────

def test_inject_mentions_section_is_idempotent(tmp_path: Path):
    body = wstore.inject_mentions_section("正文", ["WAL 是写前日志"], "sources/lesson")
    assert "## 来源提及" in body
    assert "WAL 是写前日志" in body
    body2 = wstore.inject_mentions_section(body, ["WAL 是写前日志"], "sources/lesson")
    assert body2.count("WAL 是写前日志") == 1


def test_stamp_source_page_head_replaces_h1_and_source_section():
    content = (
        "---\ntype: source\n---\n\n# 模型写的标题\n\n## 来源\n\n- 错误文件: [[raw/x.md]]\n\n"
        "## 核心内容\n\n正文\n"
    )
    out = wstore.stamp_source_page_head(content, "真实标题", "raw/lesson.pdf", "2026-01-01")
    assert "# 真实标题 - 摘要" in out
    assert "模型写的标题" not in out
    assert "[[raw/lesson.pdf]]" in out
    assert "2026-01-01" in out
    assert "## 核心内容" in out


def test_resolve_page_file_finds_by_folder_path_and_alias(tmp_path: Path):
    store = tmp_path / "store"
    paths = wstore.get_wiki_store(store, "kcsm")
    (paths.entities_dir / "wal.md").write_text(
        "---\ntype: entity\naliases:\n  - 预写日志\n---\n\n# WAL\n",
        encoding="utf-8",
    )
    file_path, rel = wstore.resolve_page_file(store, "entities/wal")
    assert rel == "entities/wal"
    assert file_path is not None
    _fp, rel2 = wstore.resolve_page_file(store, "预写日志")
    assert rel2 == "entities/wal"
    assert wstore.resolve_page_file(store, "../../etc/passwd") == (None, None)


# ── 编排规范 schema/config.md ──────────────────────────────────────────────

def test_schema_default_template_exists_and_is_readable(tmp_path: Path):
    store = tmp_path / "store"
    wstore.get_wiki_store(store, "kcsm")
    text = wstore.load_schema(store, "kcsm")
    assert "编排规范" in text
    assert "实体" in text and "概念" in text


def test_save_schema_round_trips(tmp_path: Path):
    store = tmp_path / "store"
    wstore.get_wiki_store(store, "kcsm")
    custom = "# 自定义规范\n\n- 只提取命令与参数\n"
    wstore.save_schema(store, custom, "kcsm")
    assert wstore.load_schema(store, "kcsm") == custom


def test_save_schema_rejects_oversized_content(tmp_path: Path):
    store = tmp_path / "store"
    wstore.get_wiki_store(store, "kcsm")
    oversized = "x" * (wstore.SCHEMA_MAX_BYTES + 1)
    with pytest.raises(ValueError):
        wstore.save_schema(store, oversized, "kcsm")


def test_reset_schema_restores_default(tmp_path: Path):
    store = tmp_path / "store"
    wstore.get_wiki_store(store, "kcsm")
    wstore.save_schema(store, "# 临时规范\n", "kcsm")
    assert wstore.load_schema(store, "kcsm") == "# 临时规范\n"

    wstore.reset_schema(store, "kcsm")
    restored = wstore.load_schema(store, "kcsm")
    assert "编排规范" in restored
    assert restored != "# 临时规范\n"


# ── LLM 网关 ────────────────────────────────────────────────────────────────

def test_parse_json_response_handles_fences_and_thinking():
    raw = '<think>模型在思考</think>```json\n{"a": 1}\n```'
    assert parse_json_response(raw) == {"a": 1}


def test_parse_json_response_handles_prose_around_json():
    raw = '好的，结果如下：{"keywords": ["WAL"]} 希望有帮助。'
    assert parse_json_response(raw) == {"keywords": ["WAL"]}


def test_parse_json_response_handles_trailing_comma_and_fullwidth_quotes():
    raw = '{“a”: 1,}'
    assert parse_json_response(raw) == {"a": 1}


def test_parse_json_response_raises_on_garbage():
    with pytest.raises(LlmJsonError):
        parse_json_response("完全不是 JSON")


def test_strip_thinking_removes_reasoning_blocks():
    assert strip_thinking("<think>abc</think>答案") == "答案"


class _FakeCompletions:
    def __init__(self, responses):
        self._responses = list(responses)
        self.calls: list[dict] = []

    def create(self, **kwargs):
        self.calls.append(kwargs)
        item = self._responses.pop(0)
        if isinstance(item, Exception):
            raise item
        message = type("M", (), {"content": item})()
        choice = type("C", (), {"message": message})()
        return type("R", (), {"choices": [choice]})()


class _FakeClient:
    def __init__(self, responses):
        self.chat = type("Chat", (), {"completions": _FakeCompletions(responses)})()


def test_gateway_json_parses_and_sends_json_mode():
    client = _FakeClient(['{"ok": true}'])
    gateway = LlmGateway(client, "m")
    assert gateway.json([{"role": "user", "content": "x"}]) == {"ok": True}
    assert client.chat.completions.calls[0]["response_format"] == {"type": "json_object"}


def test_gateway_retries_transient_errors():
    class _RateLimit(Exception):
        status_code = 429

    client = _FakeClient([_RateLimit("slow down"), '{"ok": 1}'])
    gateway = LlmGateway(client, "m", retry_delay=0.0, sleep=lambda _s: None)
    assert gateway.json([{"role": "user", "content": "x"}]) == {"ok": 1}
    assert len(client.chat.completions.calls) == 2


def test_gateway_json_returns_default_on_parse_failure():
    client = _FakeClient(["not json at all"])
    gateway = LlmGateway(client, "m")
    assert gateway.json([{"role": "user", "content": "x"}], default={}) == {}


def test_gateway_retries_sdk_timeout_without_status_code():
    # OpenAI SDK 的 APITimeoutError：无 status_code、非内置 TimeoutError 子类，
    # 文案是 "Request timed out."——必须识别为可重试，否则首次超时即失败。
    APITimeoutError = type("APITimeoutError", (Exception,), {})
    client = _FakeClient([APITimeoutError("Request timed out."), '{"ok": 1}'])
    gateway = LlmGateway(client, "m", retry_delay=0.0, sleep=lambda _s: None)
    assert gateway.json([{"role": "user", "content": "x"}]) == {"ok": 1}
    assert len(client.chat.completions.calls) == 2


def test_gateway_does_not_retry_auth_error():
    class _AuthError(Exception):
        status_code = 401

    client = _FakeClient([_AuthError("invalid api key")])
    gateway = LlmGateway(client, "m", retry_delay=0.0, sleep=lambda _s: None)
    with pytest.raises(LlmError, match="invalid api key"):
        gateway.chat([{"role": "user", "content": "x"}])
    assert len(client.chat.completions.calls) == 1


def _resp_with(content, finish=None, reasoning=None):
    message = type("M", (), {"content": content, "reasoning_content": reasoning})()
    choice = type("C", (), {"message": message, "finish_reason": finish})()
    return type("R", (), {"choices": [choice]})()


class _FixedClient:
    def __init__(self, resp):
        comp = type("Comp", (), {"create": lambda self, **kw: resp})()
        self.chat = type("Chat", (), {"completions": comp})()


def test_gateway_raises_when_reasoning_exhausts_budget():
    # 推理模型思考吃光 max_tokens：finish_reason=length 且正文空，必须显式报错
    client = _FixedClient(_resp_with("", finish="length", reasoning="很长的思考过程..."))
    gateway = LlmGateway(client, "m")
    with pytest.raises(LlmError, match="思考耗尽"):
        gateway.chat([{"role": "user", "content": "x"}])


def test_gateway_raises_on_empty_content():
    client = _FixedClient(_resp_with(""))
    gateway = LlmGateway(client, "m")
    with pytest.raises(LlmError, match="空正文"):
        gateway.chat([{"role": "user", "content": "x"}])


def test_extract_items_propagates_json_failure():
    # 主抽取不再设 default={}：解析失败必须上报让任务显式失败，不静默当「无词条」
    from app.services.wiki import ingest as wingest

    client = _FakeClient(["完全不是 JSON"])
    gateway = LlmGateway(client, "m")
    with pytest.raises(LlmJsonError):
        wingest._extract_items(gateway, "a.pdf", "课件正文内容")


# ── Lint 扫描器 ─────────────────────────────────────────────────────────────

def _page(tmp_path: Path, folder: str, name: str, body: str, front: str = "") -> wstore.WikiPageRecord:
    store = tmp_path / "store"
    paths = wstore.get_wiki_store(store, "kcsm")
    target = paths.wiki_dir / folder
    target.mkdir(parents=True, exist_ok=True)
    path = target / f"{name}.md"
    path.write_text(f"---\n{front}---\n\n{body}", encoding="utf-8")
    return wstore.load_page_record(path, folder)


def test_scan_dead_links_ignores_code_blocks(tmp_path: Path):
    a = _page(tmp_path, "entities", "a", "见 [[entities/missing]]\n\n```\n[[entities/also-missing]]\n```\n")
    findings = wlint.scan_dead_links([a])
    assert [f.detail for f in findings] == ["entities/missing"]


def test_scan_orphans_detects_pages_without_incoming_links(tmp_path: Path):
    # a 指向 b，所以 b 有入链、a 没有 —— 孤儿是 a
    a = _page(tmp_path, "entities", "a", "指向 [[entities/b]]")
    b = _page(tmp_path, "entities", "b", "内容")
    findings = wlint.scan_orphans([a, b])
    assert [f.path for f in findings] == ["entities/a"]


def test_scan_empty_pages_uses_substantive_length(tmp_path: Path):
    a = _page(tmp_path, "entities", "a", "太短了")
    findings = wlint.scan_empty_pages([a])
    assert [f.path for f in findings] == ["entities/a"]


def test_scan_alias_deficiency_only_for_entities_and_concepts(tmp_path: Path):
    a = _page(tmp_path, "entities", "a", "内容", front="type: entity\n")
    b = _page(tmp_path, "concepts", "b", "内容", front="type: concept\n")
    c = _page(tmp_path, "sources", "c", "内容", front="type: source\n")
    findings = wlint.scan_alias_deficiency([a, b, c])
    assert {f.path for f in findings} == {"entities/a", "concepts/b"}


def test_scan_tag_violations_flags_unknown_and_missing_tags(tmp_path: Path):
    a = _page(tmp_path, "entities", "a", "内容", front="type: entity\ntags:\n  - bogus\n")
    b = _page(tmp_path, "entities", "b", "内容", front="type: entity\n")
    findings = wlint.scan_tag_violations([a, b])
    assert len(findings) == 2


def test_scan_quote_grounding_detects_ungrounded_quotes(tmp_path: Path):
    a = _page(
        tmp_path,
        "entities",
        "a",
        "正文\n\n## 来源提及\n\n- \"这句话不在来源里\" — [[sources/s]]\n",
        front="type: entity\n",
    )
    s = _page(tmp_path, "sources", "s", "来源正文，讲的是别的事情。", front="type: source\n")
    findings = wlint.scan_quote_grounding([a, s])
    assert len(findings) == 1


def test_mask_code_regions_hides_inline_and_fenced_code():
    masked = wlint.mask_code_regions("正常 `[[x]]` 文本\n```\n[[y]]\n```\n")
    assert "[[x]]" not in masked
    assert "[[y]]" not in masked
    assert "正常" in masked


def test_find_duplicate_candidates_matches_similar_titles(tmp_path: Path):
    a = _page(tmp_path, "concepts", "wal", "# WAL 日志\n\n内容", front="type: concept\n")
    b = _page(tmp_path, "concepts", "wal-ri-ji", "# WAL日志\n\n内容", front="type: concept\n")
    c = _page(tmp_path, "concepts", "replication", "# 主从复制\n\n内容", front="type: concept\n")
    assert a.title == "WAL 日志"
    pairs = wlint.find_duplicate_candidates([a, b, c], threshold=0.4)
    matched = {(x.rel_path, y.rel_path) for x, y in pairs}
    assert ("concepts/wal", "concepts/wal-ri-ji") in matched
    assert ("concepts/wal", "concepts/replication") not in matched


def test_retarget_links_rewrites_paths_and_bare_slugs(tmp_path: Path):
    """合并重复词条时的链接改写：不能抛 IndexError，且要保留显示名。"""
    _page(
        tmp_path,
        "concepts",
        "wal",
        "# WAL\n\n见 [[concepts/wal-log]] 与 [[wal-log|旧名]] 还有 [[concepts/wal-log|带显示名]]",
    )
    _page(tmp_path, "concepts", "wal-log", "# WAL 日志\n\n内容")

    wlint._retarget_links(tmp_path / "store", "concepts/wal-log", "concepts/wal")

    text = (tmp_path / "store" / "wiki" / "concepts" / "wal.md").read_text(encoding="utf-8")
    assert "[[concepts/wal]]" in text
    assert "[[concepts/wal|旧名]]" in text
    assert "[[concepts/wal|带显示名]]" in text
    assert "wal-log" not in text


def test_assemble_context_falls_back_to_pure_llm_when_bodies_missing():
    """选中的词条都没有正文时，不能假装「有据可依」。"""
    from app.services.wiki.query import assemble_context

    pages = [_lex("concepts/a", "A"), _lex("concepts/b", "B")]
    system, cited, pure = assemble_context(pages, {}, "Lex+PPR", False)
    assert pure is True
    assert cited == []
    assert "通用知识" in system


def test_assemble_context_keeps_citations_when_bodies_present():
    from app.services.wiki.query import assemble_context

    pages = [_lex("concepts/a", "A")]
    system, cited, pure = assemble_context(pages, {"concepts/a": "正文内容"}, "Lex+PPR", False)
    assert pure is False
    assert cited == ["concepts/a"]
    assert "wiki/concepts/a" in system
    assert "正文内容" in system


def test_assemble_context_without_citations_uses_plain_block():
    from app.services.wiki.query import assemble_context

    pages = [_lex("concepts/a", "A")]
    system, cited, pure = assemble_context(
        pages, {"concepts/a": "正文"}, "Lex+PPR", False, include_citations=False
    )
    assert pure is False
    assert cited == ["concepts/a"]
    # 明确禁止双链与清单，且不再出现「双链格式」段
    assert "依据词条清单" in system
    assert "双链格式" not in system


def test_strip_citations_removes_links_and_trailing_list():
    from app.services.wiki.query import _strip_citations

    text = (
        "命令见 [[wiki/entities/a|A 工具]]。\n\n"
        "**依据词条清单**\n"
        "- [[wiki/entities/a|A]]\n"
        "- [[wiki/concepts/b]]\n"
    )
    cleaned = _strip_citations(text)
    assert "A 工具" in cleaned
    assert "[[" not in cleaned
    assert "依据词条清单" not in cleaned

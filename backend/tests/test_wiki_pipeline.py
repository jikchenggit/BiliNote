"""
LLM Wiki 端到端管线测试（用假 LLM 客户端驱动完整流程）。

覆盖：
    摄入（抽取 → 去重 → 建页 → 来源页 → index/log）
    → 查询（五级种子级联 + 有据作答）
    → Lint（扫描 + 因果序一键修复）
    → 导出/页面读取

假客户端按提示词内容分流，模拟真实模型的行为边界：
JSON 任务返回 JSON、页面生成任务返回带 frontmatter 的 Markdown。
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.services.wiki import ingest as wiki_ingest
from app.services.wiki import ledger as wiki_ledger
from app.services.wiki import lint as wiki_lint
from app.services.wiki import query as wiki_query
from app.services.wiki import store as wiki_store
from app.services.wiki.llm import LlmGateway


class _FakeCompletions:
    def __init__(self, responder):
        self._responder = responder
        self.calls: list[dict] = []
        self.prompts: list[str] = []

    def create(self, **kwargs):
        self.calls.append(kwargs)
        messages = kwargs.get("messages") or []
        prompt = "\n".join(str(m.get("content", "")) for m in messages)
        self.prompts.append(prompt)
        return _Resp(self._responder(prompt))


class _Resp:
    def __init__(self, content):
        message = type("M", (), {"content": content})()
        self.choices = [type("C", (), {"message": message})()]


class _FakeClient:
    def __init__(self, responder):
        self.chat = type("Chat", (), {"completions": _FakeCompletions(responder)})()

    @property
    def prompts(self) -> list[str]:
        return self.chat.completions.prompts


ANALYSIS = {
    "source_title": "WAL 课件",
    "summary": "本课件介绍 WAL 日志机制。",
    "entities": [
        {
            "name": "KingbaseES",
            "type": "product",
            "aliases": ["Kingbase"],
            "summary": "国产数据库产品。",
            "mentions_in_source": ["KingbaseES 支持 WAL 日志。"],
            "related_entities": [],
            "related_concepts": ["WAL 日志"],
            "coverage": "discussed",
        }
    ],
    "concepts": [
        {
            "name": "WAL 日志",
            "type": "mechanism",
            "aliases": ["预写日志", "Write-Ahead Log"],
            "summary": "先写日志再写数据的机制。",
            "mentions_in_source": ["WAL 日志保证崩溃恢复。"],
            "related_entities": ["KingbaseES"],
            "related_concepts": [],
            "coverage": "defined",
        }
    ],
    "key_points": ["WAL 保证持久性"],
}


def _responder(prompt: str) -> str:
    if "值得沉淀进课程知识库" in prompt:
        if "你好" in prompt:
            return json.dumps({"reusable": False}, ensure_ascii=False)
        return json.dumps({"reusable": True, "title": "WAL 排错"}, ensure_ascii=False)
    if "输出结构化 JSON" in prompt or "source_title" in prompt:
        return json.dumps(ANALYSIS, ensure_ascii=False)
    if "创建 Wiki 词条" in prompt and "type: entity" in prompt:
        return (
            "---\ntype: entity\ncreated: 2026-01-01\nupdated: 2026-01-01\n"
            "sources: [\"[[sources/lesson]]\"]\ntags: [product]\naliases: [\"Kingbase\"]\n---\n\n"
            "# KingbaseES\n\n## 描述\n\nKingbaseES 是 [[concepts/wal-ri-zhi|WAL 日志]] 的使用者。\n"
        )
    if "创建 Wiki 词条" in prompt and "type: concept" in prompt:
        return (
            "---\ntype: concept\ncreated: 2026-01-01\nupdated: 2026-01-01\n"
            "sources: [\"[[sources/lesson]]\"]\ntags: [mechanism]\naliases: [\"预写日志\"]\n---\n\n"
            "# WAL 日志\n\n## 定义\n\nWAL 日志是一种 [[entities/kingbasees|KingbaseES]] 依赖的机制。\n"
        )
    if "来源摘要页" in prompt:
        return (
            "---\ntype: source\ncreated: 2026-01-01\nupdated: 2026-01-01\n"
            "tags: [courseware]\naliases: [\"lesson\"]\n---\n\n"
            "## 核心内容\n\n本课件介绍 [[entities/kingbasees|KingbaseES]] 的 [[concepts/wal-ri-zhi|WAL 日志]]。\n"
        )
    if "融合进已有词条" in prompt:
        return "## 描述\n\n融合后的正文，补充了新事实。\n"
    if "追加" in prompt and "已有内容是权威的" in prompt:
        return "## 新信息\n\n新增的事实。"
    if "关键词" in prompt:
        return json.dumps({"keywords": ["WAL", "预写日志"]}, ensure_ascii=False)
    if "挑选语义上最相关" in prompt:
        return json.dumps({"seeds": ["concepts/wal-ri-zhi"]}, ensure_ascii=False)
    if "搜��关键词" in prompt or "关键词抽取" in prompt:
        return json.dumps({"keywords": ["WAL"]}, ensure_ascii=False)
    if "重复" in prompt and "candidates" in prompt:
        return json.dumps({"candidates": []}, ensure_ascii=False)
    if "重复判定器" in prompt:
        return json.dumps({"duplicates": []}, ensure_ascii=False)
    if "别名" in prompt and "aliases" in prompt:
        return json.dumps({"aliases": ["WAL 日志"]}, ensure_ascii=False)
    if "矛盾" in prompt:
        return json.dumps({"contradictions": []}, ensure_ascii=False)
    if "悬空双链" in prompt:
        return json.dumps({"fixes": []}, ensure_ascii=False)
    if "孤儿" in prompt:
        return json.dumps({"links": []}, ensure_ascii=False)
    if "补全" in prompt and "内容不足" in prompt:
        return "---\ntype: entity\naliases: [\"补全别名\"]\n---\n\n# 补全\n\n补全后的正文内容。"
    return "这是基于词条的回答。引用 [[concepts/wal-ri-zhi|WAL 日志]]。"


@pytest.fixture()
def fake_client() -> _FakeClient:
    return _FakeClient(_responder)


@pytest.fixture()
def gateway(fake_client: _FakeClient) -> LlmGateway:
    return LlmGateway(fake_client, "fake-model")


@pytest.fixture()
def store(tmp_path: Path) -> Path:
    paths = wiki_store.get_wiki_store(tmp_path / "store", "kcsm")
    return paths.store


def test_ingest_creates_pages_index_and_log(store: Path, gateway: LlmGateway, fake_client: _FakeClient):
    source_text = "KingbaseES 支持 WAL 日志。WAL 日志保证崩溃恢复。"
    result = wiki_ingest.ingest_source(
        store,
        "lesson.md",
        source_text,
        gateway,
        raw_rel_path="raw/lesson.md",
    )
    assert len(result.created) == 2
    assert result.source_page == "sources/lesson"

    # 提示词必须真的带上课件正文与抽取出的名称（防止模板占位符没被替换）
    analysis_prompt = next(p for p in fake_client.prompts if "输出结构化 JSON" in p)
    assert "KingbaseES 支持 WAL 日志。" in analysis_prompt
    assert "{{" not in analysis_prompt
    entity_prompt = next(p for p in fake_client.prompts if "type: entity" in p and "创建 Wiki 词条" in p)
    assert "KingbaseES" in entity_prompt
    assert 'sources: ["[[sources/lesson]]"]' in entity_prompt
    assert "{{" not in entity_prompt

    counts = wiki_ingest.finalize_ingest(
        store, "kcsm", op="INGEST:lesson.md", title="lesson.md", result=result
    )
    assert counts["total_pages"] >= 3

    index_text = (store / "wiki" / "index.md").read_text(encoding="utf-8")
    parsed = wiki_store.parse_index_pages(index_text)
    paths = {p.path for p in parsed}
    assert "entities/kingbasees" in paths
    assert "concepts/wal-日志" in paths
    assert "sources/lesson" in paths

    log_text = (store / "wiki" / "log.md").read_text(encoding="utf-8")
    assert "INGEST:lesson.md" in log_text


def test_ingest_is_idempotent_for_same_content(store: Path, gateway: LlmGateway):
    text = "KingbaseES 支持 WAL 日志。"
    first = wiki_ingest.ingest_source(store, "lesson.md", text, gateway)
    assert not first.skipped
    second = wiki_ingest.ingest_source(store, "lesson.md", text, gateway)
    assert second.skipped


def test_ingest_merges_into_existing_page(store: Path, gateway: LlmGateway):
    wiki_ingest.ingest_source(store, "lesson.md", "KingbaseES 支持 WAL 日志。", gateway)
    second = wiki_ingest.ingest_source(store, "lesson2.md", "KingbaseES 还支持热备。", gateway)
    # 同样的词条应被识别为已存在 → 走合并路径而不是新建
    assert not second.created
    assert second.updated


def test_reviewed_page_is_append_only(store: Path, gateway: LlmGateway):
    wiki_ingest.ingest_source(store, "lesson.md", "KingbaseES 支持 WAL 日志。", gateway)
    entity_file = store / "wiki" / "entities" / "kingbasees.md"
    content = entity_file.read_text(encoding="utf-8")
    entity_file.write_text(
        content.replace("reviewed: false", "reviewed: true")
        + "\n\n人工补充的段落，必须原样保留。\n",
        encoding="utf-8",
    )
    before = entity_file.read_text(encoding="utf-8")

    wiki_ingest.ingest_source(store, "lesson3.md", "KingbaseES 支持更多特性。", gateway)
    after = entity_file.read_text(encoding="utf-8")
    assert "人工补充的段落，必须原样保留。" in after
    assert "人工补充的段落，必须原样保留。" in before


def test_query_returns_grounded_answer_with_citations(store: Path, gateway: LlmGateway):
    wiki_ingest.ingest_source(store, "lesson.md", "KingbaseES 支持 WAL 日志。", gateway)
    result = wiki_query.query_wiki(store, "WAL 日志是什么", gateway)
    assert result.answer
    assert result.cited
    assert result.arm in {"Lex+PPR", "LLM+PPR", "Lex++PPR", "LLM+KB"}
    assert any("wal" in path for path in result.cited)


def test_query_on_empty_wiki_explains_and_answers(store: Path, gateway: LlmGateway):
    result = wiki_query.query_wiki(store, "WAL 日志是什么", gateway)
    assert result.pure_llm is True
    assert "词条" in result.answer


def test_query_appends_user_system_prompt(store: Path, gateway: LlmGateway, fake_client: _FakeClient):
    """用户补充指令追加到内置系统提示词之后；空串不追加。"""
    wiki_ingest.ingest_source(store, "lesson.md", "KingbaseES 支持 WAL 日志。", gateway)
    wiki_query.query_wiki(store, "WAL 日志是什么", gateway, system_prompt="请始终用英文回答")
    answer_prompt = fake_client.prompts[-1]
    assert "用户补充指令" in answer_prompt
    assert "请始终用英文回答" in answer_prompt
    # 补充指令属于系统提示词段（在用户问题之前），不覆盖检索/引用约束
    assert answer_prompt.index("用户补充指令") < answer_prompt.index("问题：")

    fake_client.prompts.clear()
    wiki_query.query_wiki(store, "WAL 日志是什么", gateway, system_prompt="   ")
    assert "用户补充指令" not in fake_client.prompts[-1]


def test_lint_reports_and_fixes(store: Path, gateway: LlmGateway):
    wiki_ingest.ingest_source(store, "lesson.md", "KingbaseES 支持 WAL 日志。", gateway)
    # 制造一个悬空双链
    entity_file = store / "wiki" / "entities" / "kingbasees.md"
    entity_file.write_text(
        entity_file.read_text(encoding="utf-8") + "\n[[entities/does-not-exist]]\n",
        encoding="utf-8",
    )

    report = wiki_lint.run_lint(store, gateway)
    assert report.total_pages >= 3
    assert any(f.kind == "dead_link" for f in report.findings)
    assert "悬空双链" in report.report_text

    wiki_lint.write_lint_report(store, report)
    assert (store / "wiki" / "lint-report.md").exists()

    updated = wiki_lint.run_smart_fix_all(store, report, gateway)
    assert isinstance(updated, list)


def test_page_resolution_and_overview_payload(store: Path, gateway: LlmGateway):
    wiki_ingest.ingest_source(store, "lesson.md", "KingbaseES 支持 WAL 日志。", gateway)
    file_path, rel = wiki_store.resolve_page_file(store, "entities/kingbasees")
    assert file_path is not None
    assert rel == "entities/kingbasees"

    records = wiki_store.list_all_pages(store)
    assert any(r.folder == "entities" for r in records)
    assert any(r.folder == "sources" for r in records)


def test_smart_fix_preserves_frontmatter(store: Path, gateway: LlmGateway):
    wiki_ingest.ingest_source(store, "lesson.md", "KingbaseES 支持 WAL 日志。", gateway)
    entity_file = store / "wiki" / "entities" / "kingbasees.md"
    before = entity_file.read_text(encoding="utf-8")
    assert before.startswith("---")
    assert "type: entity" in before

    report = wiki_lint.run_lint(store, gateway)
    wiki_lint.run_smart_fix_all(store, report, gateway)

    after = entity_file.read_text(encoding="utf-8")
    assert after.startswith("---")
    assert "type: entity" in after
    assert "sources:" in after


# ── 问答沉淀 ────────────────────────────────────────────────────────────────

def test_qa_evolve_gate_rejects_trivial_chat(gateway: LlmGateway):
    ok, title = wiki_ingest.should_evolve_from_qa("你好", "你好！有什么可以帮你？", gateway)
    assert ok is False
    assert title == ""


def test_qa_evolve_gate_accepts_reusable_knowledge(gateway: LlmGateway):
    ok, title = wiki_ingest.should_evolve_from_qa(
        "WAL 日志太大怎么办", "调用 sys_switch_wal() 手动切换，并检查 wal_keep_size 参数。", gateway
    )
    assert ok is True
    assert title == "WAL 排错"


def test_ingest_conversation_creates_qa_source_page(store: Path, gateway: LlmGateway):
    result = wiki_ingest.ingest_conversation(
        store,
        "问答-WAL 排错",
        "WAL 日志太大怎么办",
        "调用 sys_switch_wal() 手动切换。",
        gateway,
    )
    assert result.extracted >= 1
    assert result.created or result.updated
    assert result.source_page.startswith("sources/")

    records = wiki_store.list_all_pages(store)
    source = next(r for r in records if r.rel_path == result.source_page)
    assert "qa-synthesis" in source.tags


def test_ingest_conversation_is_idempotent(store: Path, gateway: LlmGateway):
    """同一段问答重复沉淀应命中内容哈希去重，不再产生第二个来源页。"""
    first = wiki_ingest.ingest_conversation(
        store, "问答-去重", "WAL 日志太大怎么办", "调用 sys_switch_wal() 手动切换。", gateway
    )
    assert first.skipped is False

    second = wiki_ingest.ingest_conversation(
        store, "问答-去重", "WAL 日志太大怎么办", "调用 sys_switch_wal() 手动切换。", gateway
    )
    assert second.skipped is True
    assert second.source_page == first.source_page

    sources = [r for r in wiki_store.list_all_pages(store) if r.folder == "sources"]
    assert len(sources) == 1


# ── 重复合并（Lint Phase 1）────────────────────────────────────────────────

def _dup_responder(prompt: str) -> str:
    if "重复词条扫描器" in prompt:
        return json.dumps(
            {"candidates": [["concepts/wal", "concepts/wal-log"]]}, ensure_ascii=False
        )
    if "重复判定器" in prompt:
        return json.dumps(
            {
                "duplicates": [
                    {
                        "target": "concepts/wal",
                        "source": "concepts/wal-log",
                        "reason": "同一概念：都指预写日志",
                    }
                ]
            },
            ensure_ascii=False,
        )
    if "正在合并两个重复词条" in prompt:
        return json.dumps(
            {"body": "# WAL 日志\n\n合并后的正文，指向 [[concepts/wal-log|旧词条]]。", "aliases": ["预写日志"]},
            ensure_ascii=False,
        )
    if "知识整理员" in prompt:
        return json.dumps({"aliases": ["WAL"]}, ensure_ascii=False)
    return json.dumps({}, ensure_ascii=False)


def test_lint_merges_duplicates_and_retargets_links(store: Path):
    """合并重复词条：正文融合、source 页删除、指向它的双链改指 target。"""
    paths = wiki_store.get_wiki_store(store, "kcsm")
    (paths.concepts_dir / "wal.md").write_text(
        "---\ntype: concept\ntags:\n  - mechanism\naliases:\n  - 预写日志\n---\n\n"
        "# WAL 日志\n\n"
        "WAL 日志是数据库的写前日志机制，所有数据页修改在落盘之前都要先写入日志文件，"
        "从而保证崩溃恢复时的持久性与一致性，实现细节见 [[concepts/wal-log|旧词条]]。\n",
        encoding="utf-8",
    )
    (paths.concepts_dir / "wal-log.md").write_text(
        "---\ntype: concept\ntags:\n  - mechanism\naliases:\n  - Write-Ahead Log\n---\n\n"
        "# WAL日志\n\n"
        "这是一个与 WAL 日志重复的页面，内容描述同一套预写日志机制的实现与恢复流程。\n",
        encoding="utf-8",
    )

    client = _FakeClient(_dup_responder)
    gw = LlmGateway(client, "fake")

    report = wiki_lint.run_lint(store, gw)
    assert any(d["source"] == "concepts/wal-log" for d in report.duplicates)

    updated = wiki_lint.run_smart_fix_all(store, report, gw)
    assert "concepts/wal" in updated

    # source 页被删除，target 页保留并吸收了正文
    assert not (paths.concepts_dir / "wal-log.md").exists()
    merged = (paths.concepts_dir / "wal.md").read_text(encoding="utf-8")
    assert "合并后的正文" in merged
    # 指向已删除页面的双链被改写到 target，且保留显示名
    assert "[[concepts/wal|旧词条]]" in merged
    assert merged.startswith("---")
    assert "type: concept" in merged


# ── 重复上传幂等跳过：命中 / 换名可见性 / 部分重复 / force 重跑 ──────────────


def test_duplicate_upload_new_name_skipped_and_ledger_visible(store: Path, gateway: LlmGateway):
    text = "KingbaseES 支持 WAL 日志。"
    first = wiki_ingest.ingest_source(store, "lesson.md", text, gateway, raw_rel_path="raw/lesson.md")
    assert not first.skipped
    second = wiki_ingest.ingest_source(
        store, "lesson-copy.md", text, gateway, raw_rel_path="raw/lesson-copy.md"
    )
    assert second.skipped
    assert second.source_page == first.source_page

    # 重复摄入索引：换名的原始文件也能回指同一溯源页
    entry = wiki_store.find_dedup_source_by_raw_name(store, "lesson-copy.md")
    assert entry is not None
    assert entry["source_page"] == first.source_page
    assert "lesson.md" in entry["raw_names"]

    # 台账：raw/ 两份文件，重复那份判 done + skipped（不再误报未摄入）
    paths = wiki_store.get_wiki_store(store, "kcsm")
    (paths.raw_dir / "lesson.md").write_text(text, encoding="utf-8")
    (paths.raw_dir / "lesson-copy.md").write_text(text, encoding="utf-8")
    ledger = wiki_ledger.build_ingest_ledger(paths, "kcsm", queue=[], jobs=[])
    items = {i["name"]: i for i in ledger["items"] if i["kind"] == "courseware"}
    assert items["lesson.md"]["status"] == "done"
    assert items["lesson.md"]["skipped"] is False
    assert items["lesson-copy.md"]["status"] == "done"
    assert items["lesson-copy.md"]["skipped"] is True
    assert items["lesson-copy.md"]["source_page"] == first.source_page
    assert "已跳过" in items["lesson-copy.md"]["skip_reason"]


def test_partial_duplicate_batch_only_new_consumes_llm(store: Path, gateway: LlmGateway, fake_client: _FakeClient):
    text = "KingbaseES 支持 WAL 日志。"
    wiki_ingest.ingest_source(store, "lesson.md", text, gateway, raw_rel_path="raw/lesson.md")
    calls_before = len(fake_client.chat.completions.calls)

    dup = wiki_ingest.ingest_source(store, "lesson-copy.md", text, gateway, raw_rel_path="raw/lesson-copy.md")
    assert dup.skipped
    # 命中跳过不允许再消耗任何 LLM 调用
    assert len(fake_client.chat.completions.calls) == calls_before

    fresh = wiki_ingest.ingest_source(
        store, "lesson2.md", "KingbaseES 还支持热备。", gateway, raw_rel_path="raw/lesson2.md"
    )
    assert not fresh.skipped
    assert len(fake_client.chat.completions.calls) > calls_before


def test_force_reingests_duplicate_content(store: Path, gateway: LlmGateway, fake_client: _FakeClient):
    text = "KingbaseES 支持 WAL 日志。"
    first = wiki_ingest.ingest_source(store, "lesson.md", text, gateway, raw_rel_path="raw/lesson.md")
    assert not first.skipped
    calls_before = len(fake_client.chat.completions.calls)
    forced = wiki_ingest.ingest_source(
        store, "lesson.md", text, gateway, raw_rel_path="raw/lesson.md", force=True
    )
    assert not forced.skipped
    assert len(fake_client.chat.completions.calls) > calls_before

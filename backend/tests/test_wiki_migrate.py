"""
旧词条迁移测试：`wiki/pages/*.md` → `entities/` `concepts/` `sources/`。

覆盖：
- 有 frontmatter `type` 时按 type 归位；
- 没有 type 时用 LLM 分类，失败则保守归为概念；
- 迁移补齐规范 frontmatter（type/created/updated/tags/aliases/reviewed）；
- `[[pages/x]]` 双链改写到新路径并保留显示名；
- 目标已存在时跳过、不覆盖、不丢原文件；
- 迁移后 index.md 与 log.md 更新。
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.services.wiki import migrate as wmigrate
from app.services.wiki import store as wstore
from app.services.wiki.llm import LlmGateway


def _write_legacy(store: Path, slug: str, body: str, front: str = "") -> Path:
    paths = wstore.get_wiki_store(store, "kcsm")
    path = paths.pages_dir / f"{slug}.md"
    path.write_text(f"---\n{front}---\n\n{body}", encoding="utf-8")
    return path


class _FakeCompletions:
    def __init__(self, responder):
        self._responder = responder

    def create(self, **kwargs):
        prompt = "\n".join(str(m.get("content", "")) for m in kwargs.get("messages") or [])
        message = type("M", (), {"content": self._responder(prompt)})()
        return type("R", (), {"choices": [type("C", (), {"message": message})()]})()


class _FakeClient:
    def __init__(self, responder):
        self.chat = type("Chat", (), {"completions": _FakeCompletions(responder)})()


def _classifier(prompt: str) -> str:
    """按标题关键词分流：命令/工具 → entity，其余 → concept。"""
    items = []
    for line in prompt.splitlines():
        line = line.strip()
        if not line.startswith("- pages/"):
            continue
        path = line.split(" — ")[0][2:].strip()
        kind = "entity" if any(k in line for k in ("sys_ctl", "repmgr", "KingbaseES")) else "concept"
        items.append({"path": path, "type": kind, "reason": "关键词判定"})
    return json.dumps({"items": items}, ensure_ascii=False)


@pytest.fixture()
def store(tmp_path: Path) -> Path:
    paths = wstore.get_wiki_store(tmp_path / "store", "kcsm")
    return paths.store


def test_plan_uses_declared_type(store: Path):
    _write_legacy(store, "wal", "# WAL 日志\n\n内容", front="type: concept\n")
    _write_legacy(store, "kes", "# KingbaseES\n\n内容", front="type: entity\n")
    _write_legacy(store, "lesson", "# 课件\n\n内容", front="type: source\n")

    plan = wmigrate.plan_legacy_migration(store, gateway=None)
    targets = {item.rel_path: item.target_rel_path for item in plan}

    assert targets["pages/wal"] == "concepts/wal"
    assert targets["pages/kes"] == "entities/kes"
    assert targets["pages/lesson"] == "sources/lesson"


def test_plan_falls_back_to_concept_without_gateway(store: Path):
    _write_legacy(store, "mvcc", "# MVCC\n\n多版本并发控制")
    plan = wmigrate.plan_legacy_migration(store, gateway=None)
    assert len(plan) == 1
    assert plan[0].target_rel_path == "concepts/mvcc"
    assert plan[0].target_type == "concept"


def test_plan_uses_llm_classification(store: Path):
    _write_legacy(store, "sys-ctl", "# sys_ctl 命令\n\n运维命令")
    _write_legacy(store, "wal", "# WAL 日志\n\n写前日志机制")

    gateway = LlmGateway(_FakeClient(_classifier), "fake")
    plan = wmigrate.plan_legacy_migration(store, gateway)
    targets = {item.rel_path: item.target_rel_path for item in plan}

    assert targets["pages/sys-ctl"] == "entities/sys-ctl"
    assert targets["pages/wal"] == "concepts/wal"


def test_apply_moves_files_and_fills_frontmatter(store: Path):
    paths = wstore.get_wiki_store(store, "kcsm")
    _write_legacy(store, "wal", "# WAL 日志\n\n写前日志机制")
    _write_legacy(store, "sys-ctl", "# sys_ctl 命令\n\n运维命令")
    _write_legacy(store, "lesson", "# 第1章 课件\n\n课件摘要", front="type: source\n")

    plan = wmigrate.plan_legacy_migration(store, gateway=None)
    # 手工把 sys-ctl 定为实体，验证 type 目录分流
    for item in plan:
        if item.rel_path == "pages/sys-ctl":
            item.target_folder = "entities"
            item.target_type = "entity"

    result = wmigrate.apply_legacy_migration(store, plan, course="kcsm")

    assert sorted(result.moved) == ["concepts/wal", "entities/sys-ctl", "sources/lesson"]
    assert not list(paths.pages_dir.glob("*.md"))

    # 补齐了规范 frontmatter
    moved = (paths.concepts_dir / "wal.md").read_text(encoding="utf-8")
    assert moved.startswith("---")
    assert "type: concept" in moved
    assert "created:" in moved
    assert "updated:" in moved
    assert "tags:" in moved
    assert "aliases:" in moved
    assert "reviewed:" in moved

    # index.md 收录了新路径
    parsed = {p.path for p in wstore.parse_index_pages(
        (paths.wiki_dir / "index.md").read_text(encoding="utf-8")
    )}
    assert {"concepts/wal", "entities/sys-ctl", "sources/lesson"} <= parsed

    # log.md 有迁移审计记录
    log_text = (paths.wiki_dir / "log.md").read_text(encoding="utf-8")
    assert "MIGRATE" in log_text


def test_apply_skips_when_target_exists(store: Path):
    paths = wstore.get_wiki_store(store, "kcsm")
    _write_legacy(store, "wal", "# 旧 WAL\n\n旧内容")
    (paths.concepts_dir / "wal.md").write_text(
        "---\ntype: concept\naliases:\n  - 预写日志\n---\n\n# 新 WAL\n\n新内容\n",
        encoding="utf-8",
    )

    plan = wmigrate.plan_legacy_migration(store, gateway=None)
    result = wmigrate.apply_legacy_migration(store, plan, course="kcsm")

    assert result.moved == []
    assert len(result.conflicts) == 1
    # 两边都没被破坏
    assert (paths.pages_dir / "wal.md").exists()
    assert "新内容" in (paths.concepts_dir / "wal.md").read_text(encoding="utf-8")


def test_apply_rewrites_legacy_links(store: Path):
    paths = wstore.get_wiki_store(store, "kcsm")
    _write_legacy(store, "wal", "# WAL 日志\n\n写前日志机制")
    _write_legacy(
        store,
        "kes",
        "# KingbaseES\n\n依赖 [[pages/wal|WAL 日志]] 与 [[pages/wal]]。",
        front="type: entity\n",
    )

    plan = wmigrate.plan_legacy_migration(store, gateway=None)
    wmigrate.apply_legacy_migration(store, plan, course="kcsm")

    kes = (paths.entities_dir / "kes.md").read_text(encoding="utf-8")
    assert "[[concepts/wal|WAL 日志]]" in kes
    assert "[[concepts/wal]]" in kes
    assert "pages/wal" not in kes


def test_migration_is_idempotent(store: Path):
    _write_legacy(store, "wal", "# WAL 日志\n\n写前日志机制")
    plan = wmigrate.plan_legacy_migration(store, gateway=None)
    wmigrate.apply_legacy_migration(store, plan, course="kcsm")

    # 第二次没有 legacy 页面可迁移
    assert wmigrate.plan_legacy_migration(store, gateway=None) == []

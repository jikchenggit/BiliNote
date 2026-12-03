"""
全局共享 LLM Wiki（wiki_scope=global）行为测试。

覆盖：
- 漏斗与单锁：global 忽略 course 指向根库、跨课程统一单锁；course 模式回归不变；
- upload 同名冲突：同 sha256 幂等、异内容改名（再冲突追加序号）、course 模式覆盖；
- merge_course_stores：dry_run 计划、无冲突移动、同哈希跳过、异内容改名+双链改写
  （含 frontmatter 引号双链）、raw 改名+source_file/正文引用改写、课程标签补打、
  dedup 合并根库优先、队列改写/丢弃、index 重建与 MERGE-COURSES 账本、幂等重跑；
- merge-courses 路由：非 global 拒绝、在途任务拒绝、实跑走任务中心 job；
- 删课件跨课程保护：409 + 引用清单、force 覆盖、course 模式不变；
- 清理边界：global 单课程清空拒绝、clear_all 正常；
- 存储配置 wiki_scope 枚举校验；
- 课程归属：问答沉淀 course:* 标签、台账 course 字段与全局消歧、jobs 历史种子去重。
"""
from __future__ import annotations

import io
import json
import sys
import types
from pathlib import Path

import pytest
from fastapi import BackgroundTasks, HTTPException

from app.routers import wiki_ext
from app.services import backup_service
from app.services.storage_config_manager import StorageConfigManager
from app.services.wiki import ingest as wiki_ingest
from app.services.wiki import ledger as wledger
from app.services.wiki import migrate as wmigrate
from app.services.wiki import store as wstore
from app.services.wiki.llm import LlmGateway
from tests.test_wiki_pipeline import _FakeClient, _responder


def _stub_dao(monkeypatch, bindings=None, remap_sink=None):
    """替身 video_task_dao：不触真实数据库，捕获 remap 调用。"""
    module = types.ModuleType("app.db.video_task_dao")
    module.list_pdf_bindings = lambda: dict(bindings or {})

    def remap(mapping):
        if remap_sink is not None:
            remap_sink.update(mapping)
        return len(mapping)

    module.remap_pdf_filenames = remap
    monkeypatch.setitem(sys.modules, "app.db.video_task_dao", module)


@pytest.fixture()
def base(tmp_path, monkeypatch):
    """根库 + 可切换的 storage 配置（cfg["wiki_scope"] 改值即切换模式）。"""
    store = tmp_path / "store"
    wstore.get_wiki_store(store, "kcsm")
    monkeypatch.setenv("WIKI_STORE_DIR", str(store))
    cfg = {"wiki_store_dir": str(store), "wiki_scope": "course"}
    monkeypatch.setattr(wiki_ext._storage_mgr, "get_raw_config", lambda: dict(cfg))
    _stub_dao(monkeypatch)
    with wiki_ext._jobs_lock:
        wiki_ext._ingest_jobs.clear()
    yield store, cfg
    with wiki_ext._jobs_lock:
        wiki_ext._ingest_jobs.clear()


def _write_page(
    store: Path,
    folder: str,
    slug: str,
    body: str,
    *,
    tags: list[str] | None = None,
    source_file: str = "",
    content_hash: str = "",
    sources_front: str = "[]",
) -> Path:
    d = store / "wiki" / folder
    d.mkdir(parents=True, exist_ok=True)
    path = d / f"{slug}.md"
    tags_json = json.dumps(tags or [], ensure_ascii=False)
    front = (
        "---\n"
        f"type: {'source' if folder == 'sources' else 'concept'}\n"
        "created: 2026-01-01\n"
        "updated: 2026-01-01\n"
        f"sources: {sources_front}\n"
        f"tags: {tags_json}\n"
        "aliases: []\n"
    )
    if source_file:
        front += f"source_file: {source_file}\n"
    if content_hash:
        front += f"content_hash: {content_hash}\n"
    front += "---\n\n"
    path.write_text(front + body, encoding="utf-8")
    return path


# ── 漏斗与单锁 ──────────────────────────────────────────────────────────────


class TestScopeFunnel:
    def test_global_paths_ignore_course(self, base):
        store, cfg = base
        cfg["wiki_scope"] = "global"
        root = wstore.get_wiki_store(store, "kcsm").store
        assert wiki_ext._wiki_paths("Other").store == root
        assert wiki_ext._wiki_paths("").store == root

    def test_course_mode_paths_isolated(self, base):
        store, _cfg = base
        root = wstore.get_wiki_store(store, "kcsm").store
        other = wiki_ext._wiki_paths("Other").store
        assert other != root
        assert other == wstore.get_wiki_store(store, "Other").store

    def test_global_single_lock(self, base):
        _store, cfg = base
        cfg["wiki_scope"] = "global"
        assert wiki_ext._get_course_lock("A") is wiki_ext._get_course_lock("B")
        assert wiki_ext._get_course_lock("A") is wiki_ext._get_course_lock("kcsm")

    def test_course_mode_locks_isolated(self, base):
        assert wiki_ext._get_course_lock("A") is not wiki_ext._get_course_lock("B")

    def test_course_label(self, base):
        _store, cfg = base
        assert wiki_ext._course_label("数据库") == "数据库"
        cfg["wiki_scope"] = "global"
        assert wiki_ext._course_label("数据库") == "全局知识库"


# ── upload 同名冲突 ─────────────────────────────────────────────────────────


class TestSaveRawFile:
    def test_global_same_hash_idempotent(self, base):
        store, cfg = base
        cfg["wiki_scope"] = "global"
        raw = wstore.get_wiki_store(store, "kcsm").raw_dir
        (raw / "a.pdf").write_bytes(b"X")
        saved = wiki_ext._save_raw_file(raw, "a.pdf", io.BytesIO(b"X"), "Other")
        assert saved == "a.pdf"
        assert len(list(raw.iterdir())) == 1
        assert (raw / "a.pdf").read_bytes() == b"X"

    def test_global_diff_hash_renamed(self, base):
        store, cfg = base
        cfg["wiki_scope"] = "global"
        raw = wstore.get_wiki_store(store, "kcsm").raw_dir
        (raw / "a.pdf").write_bytes(b"X")
        saved = wiki_ext._save_raw_file(raw, "a.pdf", io.BytesIO(b"Y"), "数据库中级")
        expected = f"a__{wstore.safe_slug('数据库中级')}.pdf"
        assert saved == expected
        assert (raw / expected).read_bytes() == b"Y"
        assert (raw / "a.pdf").read_bytes() == b"X"

    def test_global_second_conflict_sequence(self, base):
        store, cfg = base
        cfg["wiki_scope"] = "global"
        raw = wstore.get_wiki_store(store, "kcsm").raw_dir
        slug = wstore.safe_slug("Other")
        (raw / "a.pdf").write_bytes(b"X")
        (raw / f"a__{slug}.pdf").write_bytes(b"Y")
        saved = wiki_ext._save_raw_file(raw, "a.pdf", io.BytesIO(b"Z"), "Other")
        assert saved == f"a__{slug}_2.pdf"
        assert (raw / saved).read_bytes() == b"Z"
        # 与既有序号文件同内容 → 幂等返回该序号名
        again = wiki_ext._save_raw_file(raw, "a.pdf", io.BytesIO(b"Z"), "Other")
        assert again == saved

    def test_course_mode_overwrites(self, base):
        store, _cfg = base
        raw = wstore.get_wiki_store(store, "kcsm").raw_dir
        (raw / "a.pdf").write_bytes(b"X")
        saved = wiki_ext._save_raw_file(raw, "a.pdf", io.BytesIO(b"Y"), "Other")
        assert saved == "a.pdf"
        assert (raw / "a.pdf").read_bytes() == b"Y"


# ── merge_course_stores ─────────────────────────────────────────────────────


@pytest.fixture()
def merge_base(tmp_path, monkeypatch):
    store = tmp_path / "store"
    wstore.get_wiki_store(store, "kcsm")
    _stub_dao(monkeypatch)
    return store


class TestMergeCourseStores:
    def test_dry_run_plans_without_moving(self, merge_base):
        root = merge_base
        c1 = root / "courses" / "c1"
        _write_page(root, "concepts", "wal", "# WAL\n\n根库版本")
        _write_page(c1, "concepts", "wal", "# WAL\n\n课程版本")
        _write_page(c1, "entities", "kes", "# KES\n\n实体")
        (root / "raw").mkdir(exist_ok=True)
        (root / "raw" / "x.pdf").write_bytes(b"R")
        (c1 / "raw").mkdir(parents=True)
        (c1 / "raw" / "x.pdf").write_bytes(b"C")

        report = wmigrate.merge_course_stores(root, dry_run=True)
        assert report["dry_run"] is True
        assert report["courses"] == ["c1"]
        assert "c1:entities/kes" in report["pages_moved"]
        assert any(s.startswith("c1:concepts/wal -> concepts/wal__c1") for s in report["pages_renamed"])
        assert any(s.startswith("c1:raw/x.pdf -> raw/x__c1.pdf") for s in report["raw_renamed"])
        # 计划不落盘：文件原地不动、映射不持久化
        assert (c1 / "wiki" / "entities" / "kes.md").exists()
        assert (c1 / "raw" / "x.pdf").exists()
        assert not (root / wmigrate.MERGE_RENAME_MAP_FILE).exists()

    def test_move_skip_rename_and_link_rewrite(self, merge_base):
        root = merge_base
        c1 = root / "courses" / "c1"
        _write_page(root, "concepts", "wal", "# WAL\n\n根库权威版本", content_hash="h-root")
        # 同 content_hash → 跳过（即使正文排版不同），课程副本原地保留
        _write_page(c1, "concepts", "wal", "# WAL\n\n课程副本", content_hash="h-root")
        # 异内容同名 → 改名；引用它的迁移页双链（含 frontmatter 引号双链）同步改写
        _write_page(root, "concepts", "mvcc", "# MVCC\n\n根库", content_hash="h-mvcc-root")
        _write_page(c1, "concepts", "mvcc", "# MVCC\n\n课程", content_hash="h-mvcc-c1")
        _write_page(
            c1, "entities", "kes",
            "# KES\n\n依赖 [[concepts/mvcc|MVCC 机制]]。",
            sources_front='\n  - "[[concepts/mvcc]]"',
        )

        report = wmigrate.merge_course_stores(root)
        assert "c1:concepts/wal" in report["pages_skipped"]
        assert (c1 / "wiki" / "concepts" / "wal.md").exists()
        assert "c1:concepts/mvcc -> concepts/mvcc__c1" in report["pages_renamed"]
        assert (root / "wiki" / "concepts" / "mvcc__c1.md").exists()
        assert "根库权威版本" in (root / "wiki" / "concepts" / "wal.md").read_text(encoding="utf-8")

        kes = (root / "wiki" / "entities" / "kes.md").read_text(encoding="utf-8")
        assert "[[concepts/mvcc__c1|MVCC 机制]]" in kes
        assert '"[[concepts/mvcc__c1]]"' in kes
        assert "[[concepts/mvcc]]" not in kes

    def test_raw_rename_source_file_and_course_tag(self, merge_base, monkeypatch):
        root = merge_base
        c1 = root / "courses" / "c1"
        (root / "raw" / "lesson.pdf").write_bytes(b"R")
        (c1 / "raw").mkdir(parents=True)
        (c1 / "raw" / "lesson.pdf").write_bytes(b"C")
        _write_page(
            c1, "sources", "lesson",
            "# 课件\n\n见 raw/lesson.pdf 与 raw/lesson.pdf.bak（前缀不误伤）。",
            tags=["courseware"],
            source_file="raw/lesson.pdf",
        )
        remap_sink: dict = {}
        _stub_dao(monkeypatch, remap_sink=remap_sink)

        report = wmigrate.merge_course_stores(root)
        assert (root / "raw" / "lesson__c1.pdf").read_bytes() == b"C"
        assert (root / "raw" / "lesson.pdf").read_bytes() == b"R"
        assert not (c1 / "raw" / "lesson.pdf").exists()

        text = (root / "wiki" / "sources" / "lesson.md").read_text(encoding="utf-8")
        assert 'source_file: "raw/lesson__c1.pdf"' in text
        assert "course:c1" in text
        assert "raw/lesson__c1.pdf " in text or "raw/lesson__c1.pdf 与" in text
        assert "raw/lesson.pdf.bak" in text  # 同名前缀文件引用不被误改写

        # 改名映射落盘 + 服务器主绑定改写
        saved = json.loads((root / wmigrate.MERGE_RENAME_MAP_FILE).read_text(encoding="utf-8"))
        assert saved["lesson.pdf"] == {"new": "lesson__c1.pdf", "course": "c1"}
        assert remap_sink == {"lesson.pdf": "lesson__c1.pdf"}
        assert report["rename_map"]["lesson.pdf"]["new"] == "lesson__c1.pdf"

    def test_dedup_merge_root_wins(self, merge_base):
        root = merge_base
        c1 = root / "courses" / "c1"
        (c1 / "wiki").mkdir(parents=True)
        (root / "wiki" / wstore.DEDUP_INDEX_FILE).write_text(
            json.dumps({"k": {"source_page": "sources/root"}, "r": {"source_page": "sources/r"}}),
            encoding="utf-8",
        )
        (c1 / "wiki" / wstore.DEDUP_INDEX_FILE).write_text(
            json.dumps({"k": {"source_page": "sources/c1"}, "c": {"source_page": "sources/c"}}),
            encoding="utf-8",
        )
        _write_page(c1, "concepts", "only-course", "# 触发合并")
        wmigrate.merge_course_stores(root)
        merged = json.loads((root / "wiki" / wstore.DEDUP_INDEX_FILE).read_text(encoding="utf-8"))
        assert merged["k"]["source_page"] == "sources/root"  # 键冲突保留根库值
        assert merged["c"]["source_page"] == "sources/c"
        assert merged["r"]["source_page"] == "sources/r"

    def test_queue_retarget_and_drop(self, merge_base):
        root = merge_base
        c1 = root / "courses" / "c1"
        (root / "raw" / "q.pdf").write_bytes(b"R")
        (c1 / "raw").mkdir(parents=True)
        (c1 / "raw" / "q.pdf").write_bytes(b"C")
        (root / "raw" / "keep.pdf").write_bytes(b"K")
        queue = [
            {"id": "q1", "course": "c1", "filename": "q.pdf", "raw_path": str(c1 / "raw" / "q.pdf"), "stage": "queued"},
            {"id": "q2", "course": "c1", "filename": "gone.pdf", "raw_path": str(c1 / "raw" / "gone.pdf"), "stage": "queued"},
            {"id": "q3", "course": "kcsm", "filename": "keep.pdf", "raw_path": str(root / "raw" / "keep.pdf"), "stage": "queued"},
        ]
        (root / "_ingest_queue.json").write_text(json.dumps(queue), encoding="utf-8")

        report = wmigrate.merge_course_stores(root)
        assert "q1" in report["queue_retargeted"]
        assert "q2" in report["queue_dropped"]
        kept = json.loads((root / "_ingest_queue.json").read_text(encoding="utf-8"))
        by_id = {q["id"]: q for q in kept}
        assert set(by_id) == {"q1", "q3"}
        assert by_id["q1"]["raw_path"] == str(root / "raw" / "q__c1.pdf")
        assert by_id["q1"]["course"] == "kcsm"
        assert by_id["q3"]["raw_path"] == str(root / "raw" / "keep.pdf")

    def test_index_and_log_finalized(self, merge_base):
        root = merge_base
        c1 = root / "courses" / "c1"
        _write_page(c1, "concepts", "mvcc", "# MVCC\n\n多版本并发控制")
        wmigrate.merge_course_stores(root)
        index_text = (root / "wiki" / "index.md").read_text(encoding="utf-8")
        assert "concepts/mvcc" in index_text
        log_text = (root / "wiki" / "log.md").read_text(encoding="utf-8")
        assert "MERGE-COURSES" in log_text
        # 课程目录壳原地保留（只移动不删除）
        assert (c1 / "wiki").is_dir()

    def test_idempotent_rerun(self, merge_base):
        root = merge_base
        c1 = root / "courses" / "c1"
        _write_page(root, "concepts", "wal", "# WAL\n\n根库", content_hash="h1")
        _write_page(c1, "concepts", "wal", "# WAL\n\n课程", content_hash="h2")
        _write_page(c1, "entities", "kes", "# KES\n\n实体")
        (c1 / "raw").mkdir(parents=True)
        (c1 / "raw" / "x.pdf").write_bytes(b"C")
        first = wmigrate.merge_course_stores(root)
        assert first["pages_moved"] and first["raw_moved"]
        second = wmigrate.merge_course_stores(root)
        assert second["pages_moved"] == []
        assert second["raw_moved"] == []
        assert second["pages_renamed"] == []
        # 首次改名的页面第二次不会被再次改名/覆盖
        assert (root / "wiki" / "concepts" / "wal__c1.md").exists()
        assert (root / "raw" / "x.pdf").read_bytes() == b"C"


# ── merge-courses 路由守卫 ──────────────────────────────────────────────────


class TestMergeRouteGuards:
    def test_real_run_requires_global(self, base):
        with pytest.raises(HTTPException) as ei:
            wiki_ext.merge_courses(wiki_ext.WikiMergeCoursesReq(dry_run=False), BackgroundTasks(), {})
        assert ei.value.status_code == 400

    def test_pending_queue_rejected(self, base):
        store, cfg = base
        cfg["wiki_scope"] = "global"
        (store / "_ingest_queue.json").write_text(
            json.dumps([{"id": "q1", "stage": "compiling"}]), encoding="utf-8"
        )
        with pytest.raises(HTTPException) as ei:
            wiki_ext.merge_courses(wiki_ext.WikiMergeCoursesReq(dry_run=False), BackgroundTasks(), {})
        assert ei.value.status_code == 400
        assert "未完成" in str(ei.value.detail)

    def test_dry_run_returns_plan_in_any_mode(self, base):
        store, _cfg = base
        _write_page(store / "courses" / "c1", "concepts", "wal", "# WAL\n\n课程")
        plan = wiki_ext.merge_courses(wiki_ext.WikiMergeCoursesReq(dry_run=True), BackgroundTasks(), {})
        assert plan["dry_run"] is True
        assert plan["courses"] == ["c1"]
        assert (store / "courses" / "c1" / "wiki" / "concepts" / "wal.md").exists()

    def test_real_run_reports_task_center(self, base, monkeypatch):
        store, cfg = base
        cfg["wiki_scope"] = "global"
        _write_page(store / "courses" / "c1", "concepts", "wal", "# WAL\n\n课程")
        from app.services import task_center

        updates: list[dict] = []
        monkeypatch.setattr(task_center, "create_job", lambda **kw: "job_merge_1")
        monkeypatch.setattr(task_center, "update_job", lambda job_id, **kw: updates.append(kw))
        bg = BackgroundTasks()
        res = wiki_ext.merge_courses(wiki_ext.WikiMergeCoursesReq(dry_run=False), bg, {})
        assert res == {"job_id": "job_merge_1", "status": "running"}
        for task in bg.tasks:
            task.func(*task.args, **task.kwargs)
        assert updates[-1]["stage"] == "done"
        assert updates[-1]["extra"]["report"]["pages_moved"] == ["c1:concepts/wal"]
        assert (store / "wiki" / "concepts" / "wal.md").exists()


# ── 删课件跨课程保护 ────────────────────────────────────────────────────────


class TestDeleteRawProtection:
    def test_global_409_with_references(self, base, monkeypatch):
        store, cfg = base
        cfg["wiki_scope"] = "global"
        (store / "raw" / "a.pdf").write_bytes(b"X")
        _write_page(store, "sources", "a", "# 课件", source_file="raw/a.pdf")
        _stub_dao(monkeypatch, bindings={"t1": "a.pdf", "t2": "b.pdf"})
        with pytest.raises(HTTPException) as ei:
            wiki_ext.delete_raw_file("a.pdf", course="kcsm", force=False, _admin={})
        assert ei.value.status_code == 409
        refs = ei.value.detail["references"]
        assert {"type": "source_page", "ref": "sources/a"} in refs
        assert {"type": "video_task", "ref": "t1"} in refs
        assert (store / "raw" / "a.pdf").exists()

    def test_global_force_deletes(self, base, monkeypatch):
        store, cfg = base
        cfg["wiki_scope"] = "global"
        (store / "raw" / "a.pdf").write_bytes(b"X")
        _write_page(store, "sources", "a", "# 课件", source_file="raw/a.pdf")
        _stub_dao(monkeypatch, bindings={"t1": "a.pdf"})
        res = wiki_ext.delete_raw_file("a.pdf", course="kcsm", force=True, _admin={})
        assert res == {"deleted": "a.pdf"}
        assert not (store / "raw" / "a.pdf").exists()
        assert "强制" in (store / "wiki" / "log.md").read_text(encoding="utf-8")

    def test_course_mode_unchanged(self, base, monkeypatch):
        store, _cfg = base
        (store / "raw" / "a.pdf").write_bytes(b"X")
        _write_page(store, "sources", "a", "# 课件", source_file="raw/a.pdf")
        _stub_dao(monkeypatch, bindings={"t1": "a.pdf"})
        res = wiki_ext.delete_raw_file("a.pdf", course="kcsm", force=False, _admin={})
        assert res == {"deleted": "a.pdf"}


# ── 清理边界 ────────────────────────────────────────────────────────────────


class TestClearBoundary:
    def test_global_single_course_rejected(self, base, monkeypatch):
        _store, _cfg = base
        updates: list[dict] = []
        monkeypatch.setattr(backup_service, "_wiki_scope", lambda: "global")
        monkeypatch.setattr(backup_service.task_center, "update_job", lambda job_id, **kw: updates.append(kw))
        backup_service.run_wiki_clear("j1", course="c1")
        assert updates[-1]["stage"] == "failed"
        assert "全局共享" in updates[-1]["message"]

    def test_global_clear_all_works(self, base, monkeypatch):
        store, _cfg = base
        _write_page(store, "entities", "x", "# X\n\n根库")
        _write_page(store / "courses" / "c1", "entities", "y", "# Y\n\n课程")
        (store / "raw" / "a.pdf").write_bytes(b"X")
        updates: list[dict] = []
        monkeypatch.setattr(backup_service, "_wiki_scope", lambda: "global")
        monkeypatch.setattr(backup_service.task_center, "update_job", lambda job_id, **kw: updates.append(kw))
        backup_service.run_wiki_clear("j2", clear_all_courses=True, include_raw=True)
        assert updates[-1]["stage"] == "done"
        assert not (store / "wiki" / "entities" / "x.md").exists()
        assert not (store / "courses" / "c1" / "wiki" / "entities" / "y.md").exists()
        assert not (store / "raw" / "a.pdf").exists()


# ── 存储配置枚举校验 ────────────────────────────────────────────────────────


class TestStorageScopeConfig:
    def test_default_and_update(self, tmp_path):
        mgr = StorageConfigManager(tmp_path / "storage.json")
        assert mgr.get_raw_config()["wiki_scope"] == "course"
        mgr.update_config({"wiki_scope": "global"})
        assert mgr.get_raw_config()["wiki_scope"] == "global"
        # 落盘持久化：新实例读到 global
        assert StorageConfigManager(tmp_path / "storage.json").get_raw_config()["wiki_scope"] == "global"

    def test_invalid_value_rejected(self, tmp_path):
        mgr = StorageConfigManager(tmp_path / "storage.json")
        with pytest.raises(ValueError):
            mgr.update_config({"wiki_scope": "bogus"})
        assert mgr.get_raw_config()["wiki_scope"] == "course"

    def test_corrupted_file_falls_back(self, tmp_path):
        cfg_file = tmp_path / "storage.json"
        cfg_file.write_text(json.dumps({"wiki_scope": "weird"}), encoding="utf-8")
        assert StorageConfigManager(cfg_file).get_raw_config()["wiki_scope"] == "course"


# ── 课程归属：标签 / 台账 / 种子去重 ────────────────────────────────────────


class TestCourseAttribution:
    def test_conversation_source_page_tagged(self, tmp_path):
        gateway = LlmGateway(_FakeClient(_responder), "fake-model")
        store = wstore.get_wiki_store(tmp_path / "s1", "kcsm").store
        result = wiki_ingest.ingest_conversation(
            store, "问答-WAL 排错", "WAL 日志太大怎么办", "调用 sys_switch_wal() 手动切换。",
            gateway, course="数据库中级",
        )
        source = next(r for r in wstore.list_all_pages(store) if r.rel_path == result.source_page)
        assert "qa-synthesis" in source.tags
        assert "course:数据库中级" in source.tags

    def test_conversation_without_course_untagged(self, tmp_path):
        gateway = LlmGateway(_FakeClient(_responder), "fake-model")
        store = wstore.get_wiki_store(tmp_path / "s2", "kcsm").store
        result = wiki_ingest.ingest_conversation(
            store, "问答-WAL 排错", "WAL 日志太大怎么办", "调用 sys_switch_wal() 手动切换。", gateway,
        )
        source = next(r for r in wstore.list_all_pages(store) if r.rel_path == result.source_page)
        assert not any(str(t).startswith("course:") for t in source.tags)

    def test_ledger_courseware_course_field(self, tmp_path):
        paths = wstore.get_wiki_store(tmp_path / "store", "kcsm")
        (paths.raw_dir / "a.pdf").write_bytes(b"A")
        (paths.raw_dir / "b.pdf").write_bytes(b"B")
        _write_page(paths.store, "sources", "a", "# 课件", tags=["courseware", "course:c1"], source_file="raw/a.pdf")
        result = wledger.build_ingest_ledger(paths, "kcsm", [], [])
        by_name = {i["name"]: i for i in result["items"]}
        assert by_name["a.pdf"]["course"] == "c1"
        assert by_name["b.pdf"]["course"] == ""  # 无证据回退空串

    def test_ledger_note_source_course_tag(self, tmp_path):
        paths = wstore.get_wiki_store(tmp_path / "store", "kcsm")
        _write_page(
            paths.store, "sources", "note-1", "# 笔记",
            tags=["video-note", "course:A"], source_file="视频笔记-第一章",
        )
        result = wledger.build_ingest_ledger(paths, "kcsm", [], [], all_courses=True)
        item = result["items"][0]
        assert item["course"] == "A"
        assert item["match_key"] == "视频笔记-第一章"

    def test_ledger_all_courses_note_disambiguation(self, tmp_path):
        paths = wstore.get_wiki_store(tmp_path / "store", "kcsm")
        queue = [
            {"id": "jA", "course": "A", "filename": "视频笔记-第一章", "stage": "failed", "source_tags": ["video-note"]},
            {"id": "jB", "course": "B", "filename": "视频笔记-第一章", "stage": "queued", "source_tags": ["video-note"]},
        ]
        jobs = [
            {"id": "jA", "course": "A", "stage": "failed", "error": "LLM 超时", "touched_pages": [], "updated_at": "12:00"},
            {"id": "jB", "course": "B", "stage": "queued", "error": "", "touched_pages": [], "updated_at": "12:01"},
        ]
        result = wledger.build_ingest_ledger(paths, "kcsm", queue, jobs, all_courses=True)
        notes = [i for i in result["items"] if i["kind"] == "video-note"]
        assert len(notes) == 2  # 跨课程同名章节各自成行
        by_course = {i["course"]: i for i in notes}
        assert by_course["A"]["status"] == "failed"
        assert by_course["A"]["error"] == "LLM 超时"
        assert by_course["B"]["status"] == "queued"
        # course 模式回归：只看本课程
        scoped = wledger.build_ingest_ledger(paths, "A", queue, jobs)
        scoped_notes = [i for i in scoped["items"] if i["kind"] == "video-note"]
        assert len(scoped_notes) == 1
        assert scoped_notes[0]["course"] == "A"

    def test_jobs_seed_dedupes_skipped_copies(self, base):
        store, _cfg = base
        _write_page(store, "sources", "s1", "# 课件", source_file="raw/a.pdf", content_hash="h1")
        # 全局合并跳过的课程副本仍在原地：同 content_hash 不重复种子
        _write_page(store / "courses" / "c1", "sources", "s1", "# 课件", source_file="raw/a.pdf", content_hash="h1")
        assert wiki_ext.restore_terminal_wiki_jobs() == 1
        # 异内容课程页正常独立成行
        _write_page(store / "courses" / "c2", "sources", "s2", "# 课件 2", source_file="raw/b.pdf", content_hash="h2")
        (store / "_ingest_jobs_history.json").unlink()
        with wiki_ext._jobs_lock:
            wiki_ext._ingest_jobs.clear()
        assert wiki_ext.restore_terminal_wiki_jobs() == 2
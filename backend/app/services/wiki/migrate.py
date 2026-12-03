"""
旧词条迁移：把历史 `wiki/pages/*.md` 按类型归位到 `entities/` / `concepts/` / `sources/`。

为什么需要它：
- 旧版实现把所有词条平铺写成 `wiki/pages/<slug>.md`，没有 frontmatter、没有类型；
- 新版（对齐 obsidian-llm-wiki）按类型分目录存放，但**不会自动迁移**旧词条——
  同名词条在摄入时走「合并」分支，写回的还是 `pages/xxx.md`；
- 结果就是侧边栏永远只有一个「历史词条 pages」分组，看不到分层目录。

迁移策略：
1. **只移动、不删除**：内容原样搬运，仅补齐规范 frontmatter；
2. **类型判定**：有 `type` 就用；否则交给 LLM 批量分类（实体 / 概念 / 来源），
   没有可用模型时保守归为「概念」；
3. **链接改写**：`[[pages/foo]]` → `[[entities/foo]]`，保留显示名；
4. **冲突不覆盖**：目标路径已存在时跳过并在报告里列出，由人工决定；
5. 迁移完重建 `index.md` 并写 `log.md` 审计记录，全程幂等。
"""
from __future__ import annotations

import hashlib
import json
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional, Sequence

from .frontmatter import parse_frontmatter_with_passthrough, today_str
from .llm import LlmGateway
from .prompts import build_system_prompt
from .store import (
    CATEGORY_TO_FOLDER,
    DEDUP_INDEX_FILE,
    WikiPageRecord,
    append_log_entry,
    list_all_pages,
    load_dedup_index,
    load_page_record,
    regenerate_index_file,
    safe_slug,
    write_page_file,
)

LEGACY_FOLDER = "pages"
VALID_TYPES = ("entity", "concept", "source")

# 每个类型在缺失 tags 时的兜底标签（与 schema 词表一致）
DEFAULT_TAGS = {
    "entity": "other",
    "concept": "other",
    "source": "courseware",
}

CLASSIFY_PROMPT = """你是课程知识库整理员。下面是一批从旧版知识库迁移来的词条（路径 + 标题 + 摘要节选）。
请为每个词条判断它应该归入哪一类：

- `entity`：具体命名对象——产品、工具、命令行、组件、组织、人物、特定版本或事件；
- `concept`：抽象原理——架构机制、协议算法、方法论、参数体系、专业术语；
- `source`：原始课件或问答的摘要页（标题通常是文件名/课件名）。

判定顺序：先看是否属于「具体命名对象」，否则归为 `concept`；拿不准时**优先 concept**。

**待分类词条：**
{{page_list}}

只输出 JSON，不要解释：
{"items": [{"path": "pages/xxx", "type": "entity|concept|source", "reason": "一句话理由"}]}

要求：
- 必须覆盖上面列出的每一个路径；
- `type` 只能是 `entity` / `concept` / `source` 三者之一。"""


@dataclass
class MigrationItem:
    """一条迁移计划。"""

    rel_path: str
    title: str
    target_folder: str
    target_type: str
    reason: str = ""

    @property
    def target_rel_path(self) -> str:
        slug = self.rel_path.split("/", 1)[-1]
        return f"{self.target_folder}/{slug}"


@dataclass
class MigrationResult:
    planned: list[MigrationItem] = field(default_factory=list)
    moved: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    conflicts: list[str] = field(default_factory=list)


def _legacy_pages(store: Path) -> list[WikiPageRecord]:
    return [rec for rec in list_all_pages(store) if rec.folder == LEGACY_FOLDER]


def _existing_type(rec: WikiPageRecord) -> Optional[str]:
    """frontmatter 里已声明且合法的类型。"""
    raw = str(rec.frontmatter.get("type") or "").strip().lower()
    return raw if raw in VALID_TYPES else None


def _summarize_for_prompt(rec: WikiPageRecord, limit: int = 160) -> str:
    body = " ".join((rec.body or "").split())
    # 去掉标题行，取正文前 160 字
    body = body.lstrip("# ").strip()
    return body[:limit]


def _classify_with_llm(
    pages: Sequence[WikiPageRecord],
    gateway: LlmGateway,
    schema_text: str = "",
    batch_size: int = 20,
) -> dict[str, tuple[str, str]]:
    """批量让模型分类，返回 `{rel_path: (type, reason)}`。"""
    from .prompts import render

    result: dict[str, tuple[str, str]] = {}
    for start in range(0, len(pages), batch_size):
        batch = pages[start: start + batch_size]
        listing = "\n".join(
            f"- {rec.rel_path} — {rec.title or rec.slug}｜{_summarize_for_prompt(rec)}"
            for rec in batch
        )
        try:
            data = gateway.json(
                [
                    {"role": "system", "content": build_system_prompt(schema_text)},
                    {"role": "user", "content": render(CLASSIFY_PROMPT, {"page_list": listing})},
                ],
                temperature=0.0,
                max_tokens=4000,
                default={},
            )
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        for row in data.get("items") or []:
            if not isinstance(row, dict):
                continue
            path = str(row.get("path") or "").strip().replace("\\", "/")
            kind = str(row.get("type") or "").strip().lower()
            if path and kind in VALID_TYPES:
                result[path] = (kind, str(row.get("reason") or "").strip())
    return result


def plan_legacy_migration(
    store: Path,
    gateway: LlmGateway | None = None,
    *,
    schema_text: str = "",
) -> list[MigrationItem]:
    """
    生成迁移计划（只读，不改动任何文件）。

    类型判定优先级：frontmatter `type` → LLM 批量分类 → 保守归为 `concept`。
    """
    pages = _legacy_pages(store)
    if not pages:
        return []

    plan: list[MigrationItem] = []
    unresolved: list[WikiPageRecord] = []

    for rec in pages:
        kind = _existing_type(rec)
        if kind is None:
            unresolved.append(rec)
            continue
        plan.append(
            MigrationItem(
                rel_path=rec.rel_path,
                title=rec.title or rec.slug,
                target_folder=CATEGORY_TO_FOLDER[kind],
                target_type=kind,
                reason="frontmatter 已声明 type",
            )
        )

    if unresolved:
        classified: dict[str, tuple[str, str]] = {}
        if gateway is not None:
            classified = _classify_with_llm(unresolved, gateway, schema_text)
        for rec in unresolved:
            kind, reason = classified.get(rec.rel_path, ("concept", "未判定，保守归为概念"))
            plan.append(
                MigrationItem(
                    rel_path=rec.rel_path,
                    title=rec.title or rec.slug,
                    target_folder=CATEGORY_TO_FOLDER[kind],
                    target_type=kind,
                    reason=reason or "LLM 分类",
                )
            )

    plan.sort(key=lambda item: item.rel_path)
    return plan


def _retarget_legacy_links(store: Path, mapping: dict[str, str]) -> None:
    """
    把 `[[pages/foo]]` / `[[pages/foo|显示]]` 改写成新路径。

    只改「带 pages/ 前缀」的写法；裸名 `[[foo]]` 由 `resolve_page_file`
    的别名/文件名回退继续解析，无需改写。
    """
    import re

    if not mapping:
        return
    for rec in list_all_pages(store):
        content = rec.file_path.read_text(encoding="utf-8", errors="replace")
        updated = content
        for old_rel, new_rel in mapping.items():
            pattern = re.compile(
                r"\[\[" + re.escape(old_rel) + r"(\|[^\]]*)?\]\]"
            )
            updated = pattern.sub(lambda m, _n=new_rel: f"[[{_n}{m.group(1) or ''}]]", updated)
        if updated != content:
            rec.file_path.write_text(updated, encoding="utf-8")


def apply_legacy_migration(
    store: Path,
    items: Sequence[MigrationItem],
    *,
    course: str = "kcsm",
) -> MigrationResult:
    """
    执行迁移计划：移动文件、补齐 frontmatter、改写链接、重建索引、写审计日志。

    安全约束：
    - 目标文件已存在 → 跳过（记入 conflicts），绝不覆盖；
    - 只移动、不删除；源文件移动失败时保持原样；
    - 全程幂等：重复执行不会产生副作用。
    """
    result = MigrationResult(planned=list(items))
    if not items:
        return result

    today = today_str()
    link_mapping: dict[str, str] = {}

    for item in items:
        source_path = store / "wiki" / f"{item.rel_path}.md"
        target_dir = store / "wiki" / item.target_folder
        target_dir.mkdir(parents=True, exist_ok=True)
        target_path = target_dir / f"{item.rel_path.split('/', 1)[-1]}.md"

        if not source_path.exists():
            result.skipped.append(item.rel_path)
            continue
        if target_path.exists():
            result.conflicts.append(f"{item.rel_path} → {item.target_rel_path}（目标已存在）")
            continue

        raw = source_path.read_text(encoding="utf-8", errors="replace")
        meta, body, passthrough = parse_frontmatter_with_passthrough(raw)

        # 补齐规范 frontmatter；保留原有未知字段
        meta["type"] = item.target_type
        meta.setdefault("created", today)
        meta["updated"] = today
        if not meta.get("tags"):
            meta["tags"] = [DEFAULT_TAGS.get(item.target_type, "other")]
        aliases = [a for a in (meta.get("aliases") or []) if str(a).strip()]
        if not aliases:
            # 插件规则：aliases 不得为空；没有自然别名时用标题本身兜底
            fallback = (item.title or item.rel_path.split("/", 1)[-1]).strip()
            if fallback:
                aliases = [fallback]
        if aliases:
            meta["aliases"] = aliases
        if "reviewed" not in meta:
            meta["reviewed"] = False

        write_page_file(target_path, meta, body, passthrough_lines=passthrough or None)
        source_path.unlink(missing_ok=True)
        link_mapping[item.rel_path] = item.target_rel_path
        result.moved.append(item.target_rel_path)

    _retarget_legacy_links(store, link_mapping)

    regenerate_index_file(store, course)
    append_log_entry(
        store,
        op="MIGRATE",
        title="旧词条归位",
        created=result.moved,
        summary=(
            f"把 {len(result.moved)} 篇历史词条从 pages/ 迁入类型目录"
            + (f"，{len(result.conflicts)} 处冲突已跳过" if result.conflicts else "")
        ),
    )
    return result


# ── 全局共享库：courses/* 存量课程库合并 ─────────────────────────────────────

MERGE_RENAME_MAP_FILE = "_merge_rename_map.json"
_MERGE_FOLDERS = ("entities", "concepts", "sources", "contradictions", "pages")


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _merge_unique_stem(target_dir: Path, stem: str) -> str:
    candidate = stem
    seq = 2
    while (target_dir / f"{candidate}.md").exists():
        candidate = f"{stem}_{seq}"
        seq += 1
    return candidate


def _rewrite_wiki_links(text: str, mapping: dict[str, str]) -> str:
    """改写 `[[folder/slug]]` / `[[folder/slug|显示名]]` 双链（含 frontmatter 引号列表项）。"""
    for old_rel, new_rel in mapping.items():
        pattern = re.compile(r"\[\[" + re.escape(old_rel) + r"(\|[^\]]*)?\]\]")
        text = pattern.sub(lambda m, _n=new_rel: f"[[{_n}{m.group(1) or ''}]]", text)
    return text


def _write_json_atomic(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def merge_course_stores(
    base_dir: Path,
    *,
    dry_run: bool = False,
    progress: Optional[Callable[[str, int, str], None]] = None,
) -> dict:
    """把 courses/* 存量课程库合并进根库（全局共享模式的移动单向门）。

    严格只移动不删除，幂等可重复执行：
    - 词条：无冲突 move；同 content_hash 跳过（课程副本原地保留）；异内容改名
      `{slug}__{课程slug}` 后 move，并在该课程被迁移页面内改写双链；
    - raw：同名同内容跳过；同名异内容改名，改写迁移页 source_file 与 raw/ 引用，
      改名映射持久化 `_merge_rename_map.json` 并同步改写 video_tasks.pdf_filename；
    - 合并各课程重复摄入索引（键冲突保留根库值）；队列 raw_path 改写/失效丢弃；
    - 收尾重建根 index 并写 MERGE-COURSES 审计账本；课程目录壳原地保留。

    改名冲突页不自动 LLM 合并（避免一次性 token 峰值），收敛交给既有 lint 流程。
    """
    base_dir = Path(base_dir)
    courses_dir = base_dir / "courses"
    report: dict = {
        "dry_run": dry_run,
        "courses": [],
        "pages_moved": [],
        "pages_skipped": [],
        "pages_renamed": [],
        "raw_moved": [],
        "raw_skipped": [],
        "raw_renamed": [],
        "queue_retargeted": [],
        "queue_dropped": [],
        "rename_map": {},
    }

    def _report(stage: str, pct: int, msg: str) -> None:
        if progress:
            progress(stage, pct, msg)

    course_dirs = (
        sorted(sub for sub in courses_dir.iterdir() if sub.is_dir())
        if courses_dir.is_dir()
        else []
    )
    report["courses"] = [sub.name for sub in course_dirs]
    if not course_dirs:
        return report

    raw_rename_map: dict[str, dict] = {}
    per_course_raw_renames: dict[str, dict[str, str]] = {}
    total = len(course_dirs)
    for idx, cdir in enumerate(course_dirs, 1):
        cname = cdir.name
        _report("merging", 10 + int((idx - 1) / total * 70), f"正在合并课程「{cname}」（{idx}/{total}）...")
        link_mapping: dict[str, str] = {}
        raw_renames: dict[str, str] = {}
        migrated_files: list[Path] = []

        # ── 词条：同 folder/slug 目标无冲突 move / 同哈希跳过 / 异内容改名 ──
        for folder in _MERGE_FOLDERS:
            src_dir = cdir / "wiki" / folder
            if not src_dir.is_dir():
                continue
            dst_dir = base_dir / "wiki" / folder
            for md in sorted(src_dir.glob("*.md")):
                rel = f"{folder}/{md.stem}"
                dst = dst_dir / md.name
                if not dst.exists():
                    report["pages_moved"].append(f"{cname}:{rel}")
                    if not dry_run:
                        dst_dir.mkdir(parents=True, exist_ok=True)
                        shutil.move(str(md), str(dst))
                        migrated_files.append(dst)
                    continue
                src_rec = load_page_record(md, folder)
                dst_rec = load_page_record(dst, folder)
                same_hash = bool(src_rec.content_hash) and src_rec.content_hash == dst_rec.content_hash
                if same_hash or md.read_bytes() == dst.read_bytes():
                    report["pages_skipped"].append(f"{cname}:{rel}")
                    continue
                new_stem = _merge_unique_stem(dst_dir, f"{md.stem}__{safe_slug(cname)}")
                new_rel = f"{folder}/{new_stem}"
                link_mapping[rel] = new_rel
                report["pages_renamed"].append(f"{cname}:{rel} -> {new_rel}")
                if not dry_run:
                    dst_dir.mkdir(parents=True, exist_ok=True)
                    shutil.move(str(md), str(dst_dir / f"{new_stem}.md"))
                    migrated_files.append(dst_dir / f"{new_stem}.md")

        # ── raw 课件：同名同内容跳过 / 异内容改名 ──
        src_raw = cdir / "raw"
        if src_raw.is_dir():
            dst_raw = base_dir / "raw"
            for f in sorted(p for p in src_raw.iterdir() if p.is_file()):
                dst = dst_raw / f.name
                if not dst.exists():
                    report["raw_moved"].append(f"{cname}:raw/{f.name}")
                    if not dry_run:
                        dst_raw.mkdir(parents=True, exist_ok=True)
                        shutil.move(str(f), str(dst))
                    continue
                if _sha256_file(f) == _sha256_file(dst):
                    report["raw_skipped"].append(f"{cname}:raw/{f.name}")
                    continue
                stem, suffix = f.stem, f.suffix
                new_name = f"{stem}__{safe_slug(cname)}{suffix}"
                seq = 2
                while (dst_raw / new_name).exists() and _sha256_file(dst_raw / new_name) != _sha256_file(f):
                    new_name = f"{stem}__{safe_slug(cname)}_{seq}{suffix}"
                    seq += 1
                raw_renames[f.name] = new_name
                raw_rename_map[f.name] = {"new": new_name, "course": cname}
                report["raw_renamed"].append(f"{cname}:raw/{f.name} -> raw/{new_name}")
                if not dry_run and not (dst_raw / new_name).exists():
                    shutil.move(str(f), str(dst_raw / new_name))
        if raw_renames:
            per_course_raw_renames[cname] = raw_renames

        if dry_run:
            continue

        # ── 被迁移页面：双链改写 + sources 课程标签补打 + source_file/raw 引用改写 ──
        for path in migrated_files:
            text = path.read_text(encoding="utf-8", errors="replace")
            updated = _rewrite_wiki_links(text, link_mapping)
            if path.parent.name == "sources":
                meta, body, passthrough = parse_frontmatter_with_passthrough(updated)
                tags = [str(t) for t in (meta.get("tags") or [])]
                course_tag = f"course:{cname}"
                changed = False
                if course_tag not in tags:
                    tags.append(course_tag)
                    meta["tags"] = tags
                    changed = True
                sf = str(meta.get("source_file") or "")
                if sf.startswith("raw/") and Path(sf).name in raw_renames:
                    meta["source_file"] = f"raw/{raw_renames[Path(sf).name]}"
                    changed = True
                if changed:
                    write_page_file(path, meta, body, passthrough_lines=passthrough or None)
                    updated = path.read_text(encoding="utf-8", errors="replace")
            for old_name, new_name in raw_renames.items():
                # 只替换完整的 raw/<旧名> 引用，不误伤同名前缀的其它文件
                pattern = re.compile(r"raw/" + re.escape(old_name) + r"(?=[\s)\]\"'|,;：:]|$)", re.M)
                updated = pattern.sub(f"raw/{new_name}", updated)
            if updated != text:
                path.write_text(updated, encoding="utf-8")

        # ── 重复摄入索引合并（键冲突保留根库值）──
        c_dedup = load_dedup_index(cdir)
        if c_dedup:
            merged = dict(c_dedup)
            merged.update(load_dedup_index(base_dir))
            _write_json_atomic(base_dir / "wiki" / DEDUP_INDEX_FILE, merged)

    report["rename_map"] = raw_rename_map
    if dry_run:
        return report

    # ── 队列非终态条目：raw_path 指向已迁移文件的改写为新路径，失效条目丢弃 ──
    queue_path = base_dir / "_ingest_queue.json"
    try:
        queue = json.loads(queue_path.read_text(encoding="utf-8")) if queue_path.exists() else []
    except (OSError, ValueError):
        queue = []
    if isinstance(queue, list) and queue:
        kept: list[dict] = []
        for q in queue:
            if not isinstance(q, dict):
                continue
            raw_path = str(q.get("raw_path") or "")
            if raw_path:
                rp = Path(raw_path)
                if rp.is_relative_to(courses_dir) and len(rp.relative_to(courses_dir).parts) >= 3:
                    cslug = rp.relative_to(courses_dir).parts[0]
                    new_name = per_course_raw_renames.get(cslug, {}).get(rp.name, rp.name)
                    q["raw_path"] = str(base_dir / "raw" / new_name)
                    q["course"] = "kcsm"
                    report["queue_retargeted"].append(str(q.get("id") or q.get("filename") or ""))
                if not Path(str(q.get("raw_path") or "")).exists():
                    report["queue_dropped"].append(str(q.get("id") or q.get("filename") or ""))
                    continue
            kept.append(q)
        _write_json_atomic(queue_path, kept)

    # ── 改名映射持久化 + 服务器主绑定（video_tasks.pdf_filename）同步改写 ──
    if raw_rename_map:
        map_path = base_dir / MERGE_RENAME_MAP_FILE
        existing: dict = {}
        if map_path.exists():
            try:
                loaded = json.loads(map_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    existing = loaded
            except (OSError, ValueError):
                existing = {}
        existing.update(raw_rename_map)
        _write_json_atomic(map_path, existing)
        from app.db.video_task_dao import remap_pdf_filenames
        remap_pdf_filenames({old: rec["new"] for old, rec in raw_rename_map.items()})

    # ── 收尾：重建根 index + 审计账本；课程目录壳（log/schema/空 index）原地保留 ──
    _report("organizing", 90, "正在重建全局索引与审计账本...")
    regenerate_index_file(base_dir, "全局知识库")
    append_log_entry(
        base_dir,
        op="MERGE-COURSES",
        title="存量课程库合并进全局根库",
        summary=(
            f"合并 {len(course_dirs)} 个课程：词条移动 {len(report['pages_moved'])}、"
            f"改名 {len(report['pages_renamed'])}、跳过 {len(report['pages_skipped'])}；"
            f"课件移动 {len(report['raw_moved'])}、改名 {len(report['raw_renamed'])}、"
            f"跳过 {len(report['raw_skipped'])}"
        ),
    )
    return report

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

from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional, Sequence

from .frontmatter import parse_frontmatter_with_passthrough, today_str
from .llm import LlmGateway
from .prompts import build_system_prompt
from .store import (
    CATEGORY_TO_FOLDER,
    WikiPageRecord,
    append_log_entry,
    list_all_pages,
    regenerate_index_file,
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

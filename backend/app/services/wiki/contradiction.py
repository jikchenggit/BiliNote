"""
矛盾记录的人工裁定（管理员）。

摄入时 LLM 发现冲突只会建档（`contradictions/*.md` + 相关词条 frontmatter
`contradictions:` 登记），Lint 仅扫描报告、不自动消解。本模块提供界面裁定的
落盘语义，两种动作：

- record  ：把裁定结论写进矛盾页「## 解决建议」小节并标 `reviewed: true`，
            保留矛盾页与词条引用（留档，Lint 仍会提示存在历史矛盾记录）；
- resolve ：在 record 基础上删除矛盾页，并从所有词条 frontmatter 的
            `contradictions:` 列表移除对应双链引用；其它正文里指向该页的
            双链降级为纯文本，避免 Lint 报死链。

可选 `page_edits` 同步修正涉及词条正文（一律标 `reviewed: true`，
后续摄入 LLM 只追加不覆盖）。frontmatter 键序 / 双链引号 / updated 日期
全部由 `write_page_file` / `update_page_metadata_or_content` 代码裁定。
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Optional, Sequence

from .frontmatter import parse_frontmatter_with_passthrough, today_str
from .store import (
    append_log_entry,
    list_all_pages,
    regenerate_index_file,
    update_page_metadata_or_content,
    write_page_file,
)

RESOLUTION_HEADING = "解决建议"
# 允许人工修正正文的词条目录（矛盾页自身走裁定分支，不在此列）
EDITABLE_FOLDERS = ("entities", "concepts", "sources", "pages")


def _normalize_page_rel(page_rel: str, folder: str) -> str:
    """归一化词条相对路径：去掉可选的 wiki/ 前缀与 .md 后缀，校验目录归属。"""
    rel = (page_rel or "").strip().replace("\\", "/")
    if rel.startswith("wiki/"):
        rel = rel[len("wiki/"):]
    if rel.endswith(".md"):
        rel = rel[:-len(".md")]
    rel = rel.strip("/")
    if not rel or ".." in rel.split("/"):
        raise ValueError(f"非法词条路径: {page_rel}")
    if rel.count("/") != 1:
        raise ValueError(f"非法词条路径: {page_rel}")
    if folder and not rel.startswith(f"{folder}/"):
        raise ValueError(f"路径必须位于 {folder}/ 目录下: {page_rel}")
    return rel


def _replace_resolution_section(body: str, resolution: str) -> str:
    """重写「## 解决建议」小节内容（替换「（待人工判定）」或旧结论）。"""
    text = (body or "").strip("\n")
    pattern = re.compile(rf"(?m)^##\s+{re.escape(RESOLUTION_HEADING)}\s*$")
    section = f"## {RESOLUTION_HEADING}\n\n{resolution.strip()}\n"
    match = pattern.search(text)
    if not match:
        return f"{text}\n\n{section}"
    rest = text[match.end():]
    next_h2 = re.search(r"(?m)^##\s+", rest)
    tail = rest[next_h2.start():] if next_h2 else ""
    return f"{text[: match.start()]}{section}\n{tail}".rstrip() + "\n"


def _strip_contradiction_refs(
    store: Path,
    page_rel: str,
) -> list[str]:
    """从全库词条清理指向被删矛盾页的引用，返回被修改的词条路径列表。

    - frontmatter `contradictions:` 列表：移除目标为该页的双链（空列表删键，
      序列化器本身也会跳过空 contradictions）；
    - 正文双链：`[[contradictions/x|别名]]` 降级为别名、`[[contradictions/x]]`
      降级为纯文本 slug，避免 Lint 死链。
    """
    slug = page_rel.split("/", 1)[1]
    link_re = re.compile(
        rf"\[\[{re.escape(page_rel)}(?:\|([^\]]+))?\]\]"
    )
    cleaned: list[str] = []
    for rec in list_all_pages(store):
        if rec.rel_path == page_rel:
            continue
        meta, body, passthrough = parse_frontmatter_with_passthrough(rec.raw_content)
        changed = False

        refs = list(meta.get("contradictions") or [])
        kept = [
            r for r in refs
            if re.sub(r"^\[\[|\]\]$", "", str(r).split("|", 1)[0]).strip() != page_rel
        ]
        if len(kept) != len(refs):
            if kept:
                meta["contradictions"] = kept
            else:
                meta.pop("contradictions", None)
            changed = True

        new_body = link_re.sub(lambda m: (m.group(1) or slug).strip(), body)
        if new_body != body:
            body = new_body
            changed = True

        if changed:
            meta["updated"] = today_str()
            write_page_file(rec.file_path, meta, body, passthrough_lines=passthrough)
            cleaned.append(rec.rel_path)
    return cleaned


def resolve_contradiction(
    store: Path,
    page_rel: str,
    resolution: str,
    *,
    action: str = "record",
    page_edits: Optional[Sequence[dict[str, Any]]] = None,
    course_label: str = "kcsm",
) -> dict[str, Any]:
    """人工裁定一条矛盾记录（调用方须持课程/全局写锁）。

    page_rel 形如 `contradictions/xxx`（兼容 wiki/ 前缀与 .md 后缀）。
    页面不存在抛 FileNotFoundError，路径/参数非法抛 ValueError。
    """
    if action not in ("record", "resolve"):
        raise ValueError(f"未知裁定动作: {action}")
    if not (resolution or "").strip():
        raise ValueError("裁定结论不能为空")

    rel = _normalize_page_rel(page_rel, "contradictions")
    file_path = store / "wiki" / f"{rel}.md"
    if not file_path.exists():
        raise FileNotFoundError(f"矛盾记录不存在: {rel}")

    # 1) 可选：先修正涉及词条正文（标 reviewed 防 LLM 覆盖）
    edited: list[str] = []
    for edit in page_edits or []:
        edit_rel = _normalize_page_rel(str(edit.get("path") or ""), "")
        folder = edit_rel.split("/", 1)[0]
        if folder not in EDITABLE_FOLDERS:
            raise ValueError(f"该目录不允许在此修正正文: {edit_rel}")
        edit_path = store / "wiki" / f"{edit_rel}.md"
        if not edit_path.exists():
            raise FileNotFoundError(f"词条不存在: {edit_rel}")
        new_body = str(edit.get("body") or "")
        if not new_body.strip():
            raise ValueError(f"词条正文不能为空: {edit_rel}")
        update_page_metadata_or_content(edit_path, content=new_body, reviewed=True)
        edited.append(edit_rel)

    # 2) 矛盾页写入裁定结论 + reviewed
    meta, body, passthrough = parse_frontmatter_with_passthrough(
        file_path.read_text(encoding="utf-8", errors="replace")
    )
    body = _replace_resolution_section(body, resolution)
    meta["reviewed"] = True
    meta["updated"] = today_str()
    write_page_file(file_path, meta, body, passthrough_lines=passthrough)

    # 3) resolve：删页 + 全库清引用
    cleaned: list[str] = []
    if action == "resolve":
        file_path.unlink()
        cleaned = _strip_contradiction_refs(store, rel)

    # 4) 收尾：重建索引 + 审计账本
    regenerate_index_file(store, course_label)
    touched = list(dict.fromkeys([rel, *edited, *cleaned]))
    verb = "裁定并消解" if action == "resolve" else "裁定留档"
    append_log_entry(
        store,
        op="CONTRADICTION-RESOLVE",
        title=f"矛盾人工裁定：{rel.split('/', 1)[1]}",
        updated=touched,
        summary=(
            f"{verb}；修正词条 {len(edited)} 篇"
            + (f"，清理引用 {len(cleaned)} 篇" if action == "resolve" else "")
            + f"。裁定结论：{resolution.strip()[:120]}"
        ),
    )
    return {
        "action": action,
        "page": rel,
        "edited": edited,
        "cleaned": cleaned,
        "removed": action == "resolve",
    }
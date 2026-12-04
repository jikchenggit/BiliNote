"""课件替换 / 章节重命名的资产处置：引用盘点、superseded 标记、安全清理、引用改写。

chapter_manage 的 replace-pdf / rename 端点与 wiki_ext 摄入完成收尾共用本模块。
约定（与已批准计划一致）：
- 旧来源词条只标 `superseded` + `superseded_by` 双链，不物理删除、不动正文；
- 旧 raw 文件必须复查「DB 绑定 + 非 superseded 来源页 + 摄入队列」全部无引用才删；
- 绝不触碰笔记（note_results）与实体/概念词条正文。
"""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any, Optional

from app.db.video_task_dao import list_pdf_bindings
from app.utils.logger import get_logger

from .frontmatter import parse_frontmatter_with_passthrough, serialize_frontmatter
from .store import WikiStorePaths, list_all_pages, safe_slug

logger = get_logger(__name__)


def _source_pages_for_raw(paths: WikiStorePaths, raw_name: str) -> list:
    """找出 source_file 指向某个 raw 的全部来源页（含已标 superseded 的）。"""
    if not raw_name:
        return []
    target = f"raw/{raw_name}"
    out = []
    for rec in list_all_pages(paths.store):
        if rec.folder != "sources":
            continue
        src = rec.source_file or ""
        if src == target or src == raw_name or Path(src).name == raw_name:
            out.append(rec)
    return out


def raw_reference_report(
    paths: WikiStorePaths,
    raw_name: str,
    queue_items: Optional[list[dict]] = None,
    exclude_task_id: Optional[str] = None,
) -> dict[str, list[str]]:
    """盘点旧 raw 的全部引用：DB 课件绑定 / 非 superseded 来源页 / 摄入队列记录。

    exclude_task_id：正在被替换的章节自身（其绑定已改指新 raw，不算旧引用）。
    """
    db_refs = [
        tid
        for tid, pdf in (list_pdf_bindings() or {}).items()
        if pdf == raw_name and tid != exclude_task_id
    ]
    page_refs = [
        rec.rel_path
        for rec in _source_pages_for_raw(paths, raw_name)
        if "superseded" not in (rec.tags or [])
    ]
    queue_refs = [
        str(x.get("id") or "")
        for x in (queue_items or [])
        if Path(str(x.get("raw_path") or "")).name == raw_name
        or x.get("filename") == raw_name
    ]
    return {"db_bindings": db_refs, "source_pages": page_refs, "queue_jobs": queue_refs}


def predict_raw_name(
    raw_dir: Path, name: str, course: str, data: bytes, is_global: bool
) -> str:
    """不落盘预测 wiki_ext._save_raw_file 的实际保存名（replace-pdf dry_run 预览用）。

    口径必须与 _save_raw_file 完全一致：global 同名先比 sha256，相同幂等返回原名，
    不同改 `{stem}__{课程slug}{suffix}` 并递增序号；课程模式同名覆盖返回原名。
    """
    dest = raw_dir / name
    if is_global and dest.exists():
        new_hash = hashlib.sha256(data).hexdigest()
        if hashlib.sha256(dest.read_bytes()).hexdigest() == new_hash:
            return name
        stem, suffix = Path(name).stem, Path(name).suffix
        slug = safe_slug(course or "kcsm")
        cand = raw_dir / f"{stem}__{slug}{suffix}"
        seq = 2
        while cand.exists():
            if hashlib.sha256(cand.read_bytes()).hexdigest() == new_hash:
                return cand.name
            cand = raw_dir / f"{stem}__{slug}_{seq}{suffix}"
            seq += 1
        return cand.name
    return name


def mark_sources_superseded(
    paths: WikiStorePaths, old_raw: str, new_raw: str
) -> list[str]:
    """旧来源页 frontmatter 追加 superseded 标签 + superseded_by 双链；正文不动。

    返回被标记的来源页 rel_path 列表。新来源页尚未生成（摄入跳过）时
    superseded_by 退化为 raw 文件名，保证链路可追溯。
    """
    if not old_raw:
        return []
    new_pages = _source_pages_for_raw(paths, new_raw)
    if new_pages:
        superseded_by = f"[[{new_pages[0].rel_path}|{new_raw}]]"
    else:
        superseded_by = f"raw/{new_raw}"
    marked: list[str] = []
    for rec in _source_pages_for_raw(paths, old_raw):
        if "superseded" in (rec.tags or []):
            continue
        meta, body, passthrough = parse_frontmatter_with_passthrough(rec.raw_content)
        tags = [str(t) for t in (meta.get("tags") or [])]
        if "superseded" not in tags:
            tags.append("superseded")
        meta["tags"] = tags
        meta["superseded_by"] = superseded_by
        rec.file_path.write_text(
            serialize_frontmatter(meta, body, passthrough), encoding="utf-8"
        )
        marked.append(rec.rel_path)
    return marked


def perform_replace_cleanup(
    paths: WikiStorePaths, cleanup: dict[str, Any], queue_items: Optional[list[dict]] = None
) -> dict[str, Any]:
    """替换摄入完成后的收尾：标旧来源页 superseded → 复查引用 → 无引用才删旧 raw。

    由 wiki_ext 摄入 done 分支调用；cleanup 随队列落盘，重启续跑不丢。
    有引用时保留文件并在报告里列明原因，绝不强删。
    """
    old_raw = str(cleanup.get("old_raw") or "")
    new_raw = str(cleanup.get("new_raw") or "")
    task_id = cleanup.get("task_id")
    report: dict[str, Any] = {
        "old_raw": old_raw,
        "new_raw": new_raw,
        "superseded_pages": [],
        "deleted": False,
        "remaining_refs": {},
    }
    if not old_raw or old_raw == new_raw:
        return report
    report["superseded_pages"] = mark_sources_superseded(paths, old_raw, new_raw)
    refs = raw_reference_report(paths, old_raw, queue_items, exclude_task_id=task_id)
    report["remaining_refs"] = refs
    if any(refs.values()):
        report["kept_reason"] = "旧课件仍被其他绑定/来源页/队列任务引用，文件已保留"
        logger.info(f"replace cleanup 保留旧 raw《{old_raw}》: {refs}")
        return report
    p = (paths.raw_dir / old_raw).resolve()
    if p.parent == paths.raw_dir.resolve() and p.exists() and p.is_file():
        p.unlink()
        report["deleted"] = True
        logger.info(f"replace cleanup 已删除无引用旧 raw《{old_raw}》")
    return report


def rewrite_raw_references(paths: WikiStorePaths, old_name: str, new_name: str) -> list[str]:
    """重命名后改写全部词条的 source_file 与正文 `raw/<文件名>` 引用，返回改动页列表。

    只替换完整的 `raw/<旧名>` token，不做裸文件名的全文替换（防止误伤正文摘录）。
    """
    if not old_name or old_name == new_name:
        return []
    old_token, new_token = f"raw/{old_name}", f"raw/{new_name}"
    changed: list[str] = []
    for rec in list_all_pages(paths.store):
        content = rec.raw_content or ""
        new_content = content.replace(old_token, new_token)
        if new_content == content:
            # 兼容个别来源页 source_file 写成裸文件名的历史数据
            src = rec.source_file or ""
            if src and Path(src).name == old_name:
                meta, body, passthrough = parse_frontmatter_with_passthrough(content)
                meta["source_file"] = new_token
                new_content = serialize_frontmatter(meta, body, passthrough)
        if new_content != content:
            rec.file_path.write_text(new_content, encoding="utf-8")
            changed.append(rec.rel_path)
    return changed


def rewrite_queue_raw_paths(
    queue_items: list[dict], old_name: str, new_name: str, raw_dir: Path
) -> int:
    """就地改写摄入队列记录的 raw_path / filename（重命名用），返回改动条数。

    调用方负责在队列锁内落盘；失败/暂停任务重启续跑时才能找到改名后的课件。
    """
    if not old_name or old_name == new_name:
        return 0
    changed = 0
    for x in queue_items:
        touched = False
        rp = str(x.get("raw_path") or "")
        if rp and Path(rp).name == old_name:
            x["raw_path"] = str(Path(raw_dir) / new_name)
            touched = True
        if x.get("filename") == old_name:
            x["filename"] = new_name
            touched = True
        if touched:
            changed += 1
    return changed
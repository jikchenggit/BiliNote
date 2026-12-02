"""
章节管理：视频 ↔ 课件（PDF）的批量配对、替换视频、重命名显示名与实际文件。

持久化：video_tasks 表的 display_name / pdf_filename 字段。
文件存储：视频在 uploads_dir，课件（PDF）在 Wiki raw 目录。
"""
import os
import re
import shutil
from pathlib import Path
from typing import List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, field_validator

from app.db.video_task_dao import (
    clear_pdf_filename,
    get_task_by_task_id,
    list_known_task_ids,
    list_pdf_bindings,
    update_display_name,
    update_pdf_filename,
)
from app.services.storage_config_manager import StorageConfigManager
from app.services.wiki.store import get_wiki_store
from app.utils.auth_deps import require_admin_dep
from app.utils.logger import get_logger
from app.utils.response import ResponseWrapper as R
from app.validators.task_id_validator import ensure_task_id, validate_task_id_field

logger = get_logger(__name__)

router = APIRouter(prefix="/api/chapter", tags=["Chapter-Manage"])

_storage_mgr = StorageConfigManager()


# ── 工具函数 ──────────────────────────────────────────────────────────────


def _uploads_dir() -> Path:
    return Path(_storage_mgr.get_raw_config()["uploads_dir"])


def _wiki_raw_dir(course: str = "kcsm") -> Path:
    base = Path(_storage_mgr.get_raw_config()["wiki_store_dir"])
    return get_wiki_store(base, course).raw_dir


def _safe_filename(name: str) -> str:
    """去掉路径分隔符与危险字符，保留中文/字母/数字/.-_()空格。"""
    name = Path(name).name.strip()
    name = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", name)
    return name or "unnamed"


def _strip_version(name: str) -> str:
    """去掉文件名里的版本号（如 -V0.18、-v0.26、V0.18），用于视频/课件前缀匹配。"""
    s = name
    s = re.sub(r"[-_ ]?[vV]\d+(\.\d+)*$", "", s)
    return s.strip(" -_")


def _stem(name: str) -> str:
    """取文件名主干（去扩展名）。"""
    return Path(name).stem


def _normalize(name: str) -> str:
    """归一化：去扩展名、去版本号、把空格/连字符/下划线/中文标点统一，供鲁棒匹配。"""
    s = _stem(name)
    s = _strip_version(s)
    # 统一所有分隔符为单个空串，忽略大小写
    s = re.sub(r"[\s\-_—–·]+", "", s)
    return s.lower()


def match_pdf_for_video(video_name: str, pdf_names: List[str]) -> Optional[str]:
    """按文件名匹配，给一个视频找对应的 PDF。

    匹配策略（从严格到宽松）：
    1. 主干完全相同（去扩展名）
    2. 主干去版本号后相同
    3. 归一化（去分隔符/版本号/大小写）后完全相同
    4. 归一化后互相包含（视频名是课件名子串，或反之）
    """
    video_stem = _stem(video_name)
    video_stem_nv = _strip_version(video_stem)
    video_norm = _normalize(video_name)

    for pdf in pdf_names:
        pdf_stem = _stem(pdf)
        if pdf_stem == video_stem:
            return pdf
    for pdf in pdf_names:
        if _strip_version(_stem(pdf)) == video_stem_nv:
            return pdf
    for pdf in pdf_names:
        if _normalize(pdf) == video_norm and video_norm:
            return pdf
    for pdf in pdf_names:
        pn = _normalize(pdf)
        if pn and video_norm and (pn in video_norm or video_norm in pn):
            return pdf
    return None


# ── 请求模型 ──────────────────────────────────────────────────────────────


class BindRequest(BaseModel):
    task_id: str
    pdf_filename: str

    @field_validator("task_id")
    @classmethod
    def validate_task_id(cls, v):
        return validate_task_id_field(v)


class UnbindRequest(BaseModel):
    task_id: str

    @field_validator("task_id")
    @classmethod
    def validate_task_id(cls, v):
        return validate_task_id_field(v)


class BatchBindRequest(BaseModel):
    """批量绑定：task_id 列表 + 已上传到 raw 的 pdf 文件名列表，自动按前缀配对。

    video_names 可选，与 task_ids 一一对应（前端直接传视频文件名，
    避免依赖后端反查 video_id，因为刚生成的任务可能尚未入库）。
    """
    task_ids: List[str]
    pdf_filenames: List[str]
    course: str = "kcsm"
    video_names: Optional[List[str]] = None

    @field_validator("task_ids")
    @classmethod
    def validate_task_ids(cls, v):
        for tid in v:
            validate_task_id_field(tid)
        return v


class RenameRequest(BaseModel):
    task_id: str
    new_name: str  # 新的显示名（不含扩展名）

    @field_validator("task_id")
    @classmethod
    def validate_task_id(cls, v):
        return validate_task_id_field(v)


# ── 接口 1：批量绑定视频 ↔ 课件 ───────────────────────────────────────────


@router.post("/batch-bind")
def batch_bind(req: BatchBindRequest, _user: dict = Depends(require_admin_dep)):
    """按文件名前缀，把 task_id 与 pdf 文件名自动一一配对。"""
    try:
        raw_dir = _wiki_raw_dir(req.course)
        available = set(req.pdf_filenames)
        # 额外把 raw 目录里真实存在的文件纳入候选（防止前端漏传）
        available.update(p.name for p in raw_dir.glob("*") if p.is_file())

        pdf_list = sorted(available)
        matched = []
        unmatched_tasks = []

        for idx, task_id in enumerate(req.task_ids):
            rec = get_task_by_task_id(task_id)
            video_name = ""
            # 视频名优先级：前端显式传入 > display_name > video_id
            if req.video_names and idx < len(req.video_names) and req.video_names[idx]:
                video_name = req.video_names[idx]
            elif rec and rec.get("display_name"):
                video_name = rec["display_name"]
            elif rec and rec.get("video_id"):
                video_name = rec["video_id"]

            if not video_name:
                unmatched_tasks.append(task_id)
                continue

            pdf = match_pdf_for_video(video_name, pdf_list)
            if pdf:
                update_pdf_filename(task_id, pdf)
                matched.append({"task_id": task_id, "pdf_filename": pdf})
            else:
                unmatched_tasks.append(task_id)

        return R.success({
            "matched": matched,
            "unmatched_tasks": unmatched_tasks,
            "total_matched": len(matched),
        })
    except Exception as e:
        logger.error(f"batch-bind 失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/bind")
def bind(req: BindRequest, _user: dict = Depends(require_admin_dep)):
    """单个章节绑定某个课件文件。"""
    try:
        ok = update_pdf_filename(req.task_id, req.pdf_filename)
        if not ok:
            return R.error(msg="任务不存在")
        return R.success(msg="绑定成功")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ── 接口 2：替换视频文件 ──────────────────────────────────────────────────


@router.post("/replace-video")
def replace_video(
    task_id: str = Form(...),
    file: UploadFile = File(...),
    _user: dict = Depends(require_admin_dep),
):
    """上传新视频文件替换旧视频（只替换文件，不重新生成笔记）。

    新文件以「原文件名」存到 uploads 目录，返回新的 video_url。
    """
    ensure_task_id(task_id)
    try:
        rec = get_task_by_task_id(task_id)
        if not rec:
            raise HTTPException(status_code=404, detail="任务不存在")

        safe_name = _safe_filename(file.filename or "")
        uploads_dir = _uploads_dir()
        uploads_dir.mkdir(parents=True, exist_ok=True)

        dest = uploads_dir / safe_name
        with open(dest, "wb") as f:
            shutil.copyfileobj(file.file, f, length=1024 * 1024)

        video_url = f"/uploads/{safe_name}"
        logger.info(f"替换视频: task_id={task_id} -> {video_url}")
        return R.success({"task_id": task_id, "video_url": video_url, "filename": safe_name})
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"replace-video 失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ── 接口 3：重命名显示名 + 实际文件 ───────────────────────────────────────


@router.post("/rename")
def rename(req: RenameRequest, _user: dict = Depends(require_admin_dep)):
    """重命名章节显示名，并同步重命名磁盘上的视频与课件文件。"""
    try:
        rec = get_task_by_task_id(req.task_id)
        if not rec:
            raise HTTPException(status_code=404, detail="任务不存在")

        new_name = _safe_filename(req.new_name)
        if not new_name:
            raise HTTPException(status_code=400, detail="新名称不能为空")

        renamed_files = []

        # 1. 更新显示名
        update_display_name(req.task_id, new_name)

        # 2. 重命名课件 PDF 文件（raw 目录）
        old_pdf = rec.get("pdf_filename")
        if old_pdf:
            raw_dir = _wiki_raw_dir()
            old_pdf_path = raw_dir / old_pdf
            if old_pdf_path.exists():
                ext = old_pdf_path.suffix
                new_pdf_name = f"{new_name}{ext}"
                new_pdf_path = raw_dir / new_pdf_name
                if new_pdf_path != old_pdf_path:
                    old_pdf_path.rename(new_pdf_path)
                    update_pdf_filename(req.task_id, new_pdf_name)
                    renamed_files.append({"from": old_pdf, "to": new_pdf_name})

        # 3. 重命名视频文件（uploads 目录）
        # 视频名无法直接从 task 反推，但 display_name 通常来自视频文件名。
        # 这里尝试用旧 display_name 匹配 uploads 里同名的视频文件。
        old_display = rec.get("display_name") or ""
        if old_display and old_display != new_name:
            uploads_dir = _uploads_dir()
            for ext in (".mp4", ".webm", ".ogg", ".mov", ".mkv"):
                old_video_path = uploads_dir / f"{old_display}{ext}"
                if old_video_path.exists():
                    new_video_path = uploads_dir / f"{new_name}{ext}"
                    old_video_path.rename(new_video_path)
                    renamed_files.append({"from": old_video_path.name, "to": new_video_path.name})
                    break

        return R.success({
            "task_id": req.task_id,
            "display_name": new_name,
            "renamed_files": renamed_files,
        })
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"rename 失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ── 接口 4：查询 / 解除全部绑定 ──────────────────────────────────────────


@router.get("/bindings")
def get_bindings():
    """一次性返回所有「task_id → 课件文件名」绑定，供前端启动时水合。

    `known_task_ids` 里包含**没有**绑定课件的章节，前端据此区分
    「这条绑定只是本地残留」和「在这台设备上解绑过」。
    """
    return R.success({
        "bindings": list_pdf_bindings(),
        "known_task_ids": list_known_task_ids(),
    })


@router.post("/unbind")
def unbind(req: UnbindRequest, _user: dict = Depends(require_admin_dep)):
    """解除某个章节的课件绑定（不动任务本身）。"""
    try:
        ok = clear_pdf_filename(req.task_id)
        if not ok:
            return R.error(msg="任务不存在")
        return R.success(msg="已解绑")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ── 查询章节元信息 ────────────────────────────────────────────────────────


@router.get("/{task_id}")
def get_chapter(task_id: str):
    """查询章节的显示名与 PDF 绑定。"""
    ensure_task_id(task_id)
    rec = get_task_by_task_id(task_id)
    if not rec:
        raise HTTPException(status_code=404, detail="任务不存在")
    return R.success(rec)

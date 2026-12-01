"""
管理员专用：知识库清理/导入导出 + 全量应用备份/恢复/出厂初始化路由。

所有接口均通过 `Depends(require_admin_dep)` 强制校验管理员权限，
长耗时操作在后台执行并通过 `task_center` 实时上报进度。
"""
from __future__ import annotations

import shutil
import uuid
from typing import Any, Optional
from urllib.parse import quote

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app.routers.wiki_ext import require_admin_dep
from app.services import backup_service, task_center

router = APIRouter(prefix="/api/admin", tags=["Admin-KB-And-Backup"])


class WikiClearReq(BaseModel):
    course: Optional[str] = None
    clear_all_courses: bool = False
    include_raw: bool = False


class KbClearReq(BaseModel):
    confirm: str


class KbExportReq(BaseModel):
    course: Optional[str] = None


class BackupCreateReq(BaseModel):
    scope: str = "all"
    client_state: Optional[dict[str, Any]] = None


class SystemInitReq(BaseModel):
    scope: str = "all"
    confirm: str


def _validate_scope(scope: str) -> str:
    norm = (scope or "").strip().lower()
    if norm not in backup_service.VALID_SCOPES:
        raise HTTPException(status_code=400, detail=f"不支持的作用域: {scope}，仅支持 config / courses / all")
    return norm


# ==================== Wiki & 知识库管理 ====================


@router.post("/wiki/clear")
def clear_wiki(
    req: WikiClearReq,
    bg: BackgroundTasks,
    _admin: dict = Depends(require_admin_dep),
):
    """清理指定课程或全部课程的 Wiki 词条（可选同时清理 raw/ 原始课件）。"""
    label = "全部课程 Wiki" if req.clear_all_courses else f"课程「{req.course or 'kcsm'}」Wiki"
    job_id = task_center.create_job(
        kind="kb",
        title=f"清理 {label}",
        course="" if req.clear_all_courses else (req.course or "kcsm"),
        stage="queued",
        status="running",
        progress=0,
        message="已提交 Wiki 清理任务...",
    )
    bg.add_task(
        backup_service.run_wiki_clear,
        job_id,
        req.course,
        req.clear_all_courses,
        req.include_raw,
    )
    return {"job_id": job_id, "status": "running"}


@router.post("/kb/clear")
def clear_all_kb(
    req: KbClearReq,
    bg: BackgroundTasks,
    _admin: dict = Depends(require_admin_dep),
):
    """清空全部知识库磁盘产物（wiki_store / uploads / note_results / screenshots）与 video_tasks 表。"""
    if req.confirm != "CLEAR_ALL_KB":
        raise HTTPException(status_code=400, detail="确认口令错误，请输入 CLEAR_ALL_KB")
    job_id = task_center.create_job(
        kind="kb",
        title="清空全部知识库",
        stage="queued",
        status="running",
        progress=0,
        message="已提交知识库全量清理任务...",
    )
    bg.add_task(backup_service.run_kb_clear, job_id)
    return {"job_id": job_id, "status": "running"}


@router.post("/kb/export")
def export_kb(
    bg: BackgroundTasks,
    req: Optional[KbExportReq] = None,
    _admin: dict = Depends(require_admin_dep),
):
    """后台打包导出知识库（全量或单课程），完成后可经 /api/admin/kb/download/{job_id} 下载。"""
    course = req.course if req else None
    title = f"导出课程「{course}」知识库" if course else "导出全部知识库"
    job_id = task_center.create_job(
        kind="kb",
        title=title,
        course=course or "",
        stage="queued",
        status="running",
        progress=0,
        message="已提交知识库导出任务...",
    )
    bg.add_task(backup_service.run_kb_export, job_id, course)
    return {"job_id": job_id, "status": "running"}


@router.get("/kb/download/{job_id}")
def download_kb_export(
    job_id: str,
    _admin: dict = Depends(require_admin_dep),
):
    """下载已完成导出的知识库 ZIP 文件（RFC 5987 中文文件名编码）。"""
    p = backup_service.find_download_file(job_id, prefix="bilinote_kb_")
    if p is None or not p.exists():
        raise HTTPException(status_code=404, detail="导出文件不存在或尚未生成完成")
    disposition = f"attachment; filename*=UTF-8''{quote(p.name)}"
    return FileResponse(
        path=str(p),
        media_type="application/zip",
        headers={"Content-Disposition": disposition},
    )


@router.post("/kb/import")
def import_kb(
    bg: BackgroundTasks,
    file: UploadFile = File(...),
    course: Optional[str] = Form(default=None),
    _admin: dict = Depends(require_admin_dep),
):
    """上传 ZIP 压缩包并安全导入知识库（含 Zip-Slip 路径穿越防护）。"""
    incoming_dir = backup_service._backups_dir() / "_incoming"
    incoming_dir.mkdir(parents=True, exist_ok=True)
    tmp_zip = incoming_dir / f"kb_import_{uuid.uuid4().hex[:10]}.zip"
    with open(tmp_zip, "wb") as out:
        shutil.copyfileobj(file.file, out, length=1024 * 1024)

    job_id = task_center.create_job(
        kind="kb",
        title=f"导入知识库（{file.filename or 'archive.zip'}）",
        course=course or "",
        stage="queued",
        status="running",
        progress=0,
        message="已接收压缩包，准备校验并导入...",
    )
    bg.add_task(backup_service.run_kb_import, job_id, tmp_zip, course)
    return {"job_id": job_id, "status": "running"}


# ==================== 全量应用备份 / 恢复 / 初始化 ====================


@router.post("/backup/create")
def create_backup(
    req: BackupCreateReq,
    bg: BackgroundTasks,
    _admin: dict = Depends(require_admin_dep),
):
    """创建应用备份（作用域：config | courses | all），支持打包前端状态快照 client_state。"""
    scope = _validate_scope(req.scope)
    job_id = task_center.create_job(
        kind="backup",
        title=f"创建系统备份（{scope}）",
        stage="queued",
        status="running",
        progress=0,
        message="已提交备份任务...",
        extra={"scope": scope},
    )
    bg.add_task(backup_service.run_backup_create, job_id, scope, req.client_state)
    return {"job_id": job_id, "scope": scope, "status": "running"}


@router.get("/backup/download/{job_id}")
def download_backup(
    job_id: str,
    _admin: dict = Depends(require_admin_dep),
):
    """下载指定的系统备份 ZIP 文件（RFC 5987 中文文件名编码）。"""
    p = backup_service.find_download_file(job_id, prefix="bilinote_backup_")
    if p is None or not p.exists():
        raise HTTPException(status_code=404, detail="备份文件不存在或尚未生成完成")
    disposition = f"attachment; filename*=UTF-8''{quote(p.name)}"
    return FileResponse(
        path=str(p),
        media_type="application/zip",
        headers={"Content-Disposition": disposition},
    )


@router.get("/backup/list")
def list_backups(_admin: dict = Depends(require_admin_dep)):
    """列出 data/backups/ 中已保存的全部系统备份。"""
    return {"backups": backup_service.list_saved_backups()}


@router.post("/backup/restore")
def restore_backup(
    bg: BackgroundTasks,
    file: UploadFile = File(...),
    scope: str = Form(default="all"),
    _admin: dict = Depends(require_admin_dep),
):
    """从备份 ZIP 恢复指定作用域（config | courses | all），并在 job.extra.client_state 返回前端状态快照。"""
    norm_scope = _validate_scope(scope)
    incoming_dir = backup_service._backups_dir() / "_incoming"
    incoming_dir.mkdir(parents=True, exist_ok=True)
    tmp_zip = incoming_dir / f"backup_restore_{uuid.uuid4().hex[:10]}.zip"
    with open(tmp_zip, "wb") as out:
        shutil.copyfileobj(file.file, out, length=1024 * 1024)

    job_id = task_center.create_job(
        kind="backup",
        title=f"恢复系统备份（{norm_scope}）",
        stage="queued",
        status="running",
        progress=0,
        message="已接收备份文件，准备校验并恢复...",
        extra={"scope": norm_scope},
    )
    bg.add_task(backup_service.run_backup_restore, job_id, tmp_zip, norm_scope)
    return {"job_id": job_id, "scope": norm_scope, "status": "running"}


@router.post("/system/init")
def init_system(
    req: SystemInitReq,
    bg: BackgroundTasks,
    _admin: dict = Depends(require_admin_dep),
):
    """出厂初始化指定作用域（courses | config | all），并重新种入默认管理员与内置模型供应商。"""
    if req.confirm != "INIT_SYSTEM":
        raise HTTPException(status_code=400, detail="确认口令错误，请输入 INIT_SYSTEM")
    norm_scope = _validate_scope(req.scope)
    job_id = task_center.create_job(
        kind="system",
        title=f"系统出厂初始化（{norm_scope}）",
        stage="queued",
        status="running",
        progress=0,
        message="已提交系统初始化任务...",
        extra={"scope": norm_scope},
    )
    bg.add_task(backup_service.run_system_init, job_id, norm_scope)
    return {"job_id": job_id, "scope": norm_scope, "status": "running"}

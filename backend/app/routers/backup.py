"""
管理员专用：知识库清理/导入导出 + 全量应用备份/恢复/出厂初始化路由。

所有接口均通过 `Depends(require_admin_dep)` 强制校验管理员权限，
长耗时操作在后台执行并通过 `task_center` 实时上报进度。
"""
from __future__ import annotations

import os
from app.brand import env as brand_env
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app.routers.wiki_ext import require_admin_dep
from app.services import backup_service, task_center
from app.utils.boot_info import BOOT_ID
from app.utils.logger import get_logger

router = APIRouter(prefix="/api/admin", tags=["Admin-KB-And-Backup"])
logger = get_logger(__name__)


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
    if not req.clear_all_courses and backup_service._wiki_scope() == "global":
        raise HTTPException(status_code=400, detail="全局共享模式不支持按课程清空，请使用全量清理")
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
    _admin: dict = Depends(require_admin_dep),
):
    """清空全部知识库磁盘产物（wiki_store / uploads / note_results / screenshots）与 video_tasks 表（同步执行，无进度条）。"""
    if req.confirm != "CLEAR_ALL_KB":
        raise HTTPException(status_code=400, detail="确认口令错误，请输入 CLEAR_ALL_KB")
    result = backup_service.clear_all_kb_sync()
    return {"status": "done", "removed_files": result["removed_files"]}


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
    p = backup_service.find_download_file(job_id, prefix="knote_kb_")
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
    p = backup_service.find_download_file(job_id, prefix="knote_backup_")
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


@router.delete("/backup/file/{filename}")
def delete_backup_file(
    filename: str,
    _admin: dict = Depends(require_admin_dep),
):
    """删除指定的历史系统备份 ZIP（仅管理员，不可恢复）。"""
    try:
        result = backup_service.delete_saved_backup(filename)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="备份文件不存在或已被删除")
    return {"status": "done", **result}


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


_RESTART_LOCK = threading.Lock()
_restart_in_progress = False


def _detect_restart_mode() -> str:
    """判断当前进程由谁托管，决定「重启」怎么落地。

    - systemd：必须非 0 退出，`Restart=on-failure` 才会拉起新进程；
    - supervisord / Docker：容器内由 `autorestart=true` 或 restart policy 拉起；
    - standalone：`python main.py` / `run.bat` 直跑，自己拉起替身进程再退出。
    """
    if os.getenv("INVOCATION_ID"):
        return "systemd"
    if (
        os.getenv("SUPERVISOR_ENABLED") == "1"
        or os.path.exists("/var/run/supervisord.pid")
        or os.path.exists("/.dockerenv")
    ):
        return "supervisor"
    return "standalone"


def _restart_argv() -> Optional[list[str]]:
    """还原「当前进程是怎么被启动的」，供 standalone 模式拉起替身。"""
    argv = list(sys.argv)
    if not argv:
        return None
    first = argv[0]
    if first.endswith(".py"):
        return [sys.executable, *argv]
    # uvicorn / gunicorn 这类 console-script（PATH 里能找到或绝对路径存在）
    if (os.path.isabs(first) and os.path.exists(first)) or shutil.which(first):
        return argv
    return None


def _spawn_replacement(argv: list[str], cwd: str) -> bool:
    """延迟 1.5s 拉起替身进程：等当前进程释放端口，避免 [Errno 10048]。"""
    launcher = (
        "import subprocess, sys, time; "
        "time.sleep(1.5); "
        "subprocess.Popen(sys.argv[2:], cwd=sys.argv[1])"
    )
    kwargs: dict[str, Any] = {"cwd": cwd, "close_fds": os.name != "nt"}
    if os.name == "nt":
        # 不弹新窗口，同时让子进程独立于当前控制台进程组
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    else:
        kwargs["start_new_session"] = True
        # 标准 I/O 不得继承父进程终端：父进程若从临时终端拉起且终端已关闭，
        # fd 指向 deleted pty，替身进程的裸 print 会同样抛 [Errno 5]。
        # 统一重定向到 logs/server.out 并断开 stdin，切断死 pty 继承链。
        try:
            log_dir = os.path.join(cwd, brand_env("LOG_DIR", "logs"))
            os.makedirs(log_dir, exist_ok=True)
            log_fh = open(os.path.join(log_dir, "server.out"), "ab")
            kwargs["stdin"] = subprocess.DEVNULL
            kwargs["stdout"] = log_fh
            kwargs["stderr"] = log_fh
        except OSError:
            kwargs["stdin"] = subprocess.DEVNULL
            kwargs["stdout"] = subprocess.DEVNULL
            kwargs["stderr"] = subprocess.DEVNULL
    try:
        subprocess.Popen([sys.executable, "-c", launcher, cwd, *argv], **kwargs)
        return True
    except Exception as exc:  # noqa: BLE001 - 启动失败要让调用方知道，不能静默退出
        logger.error(f"[restart] 拉起替身进程失败: {exc}")
        return False


def _perform_process_restart(mode: str, argv: Optional[list[str]], cwd: str) -> None:
    """执行实际进程重启。注意：这里会直接结束进程，lifespan 的停机钩子不会执行。"""
    global _restart_in_progress
    if mode == "standalone":
        if not argv or not _spawn_replacement(argv, cwd):
            # 拉起失败就保持原进程存活，把错误留给下一次请求
            logger.error("[restart] standalone 模式无法拉起新进程，已放弃重启")
            with _RESTART_LOCK:
                _restart_in_progress = False
            return
        os._exit(0)
    if mode == "systemd":
        # systemd 的 Restart=on-failure 只认非 0 退出码
        os._exit(1)
    # supervisord autorestart / Docker restart policy
    os._exit(0)


def _scan_frontend_dev_procs(frontend_dir: Path, proc_root: Path = Path("/proc")) -> list[dict[str, Any]]:
    """扫描 /proc，找出工作目录在前端源码目录里的 dev 进程（pnpm dev / sh -c vite / node vite.js）。

    只匹配 cwd 精确等于本仓库 BillNote_frontend 的进程，避免误杀同机其它项目的 vite。
    """
    procs: list[dict[str, Any]] = []
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return procs
    resolved_dir = frontend_dir.resolve()
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            raw = (entry / "cmdline").read_bytes()
            argv = [a.decode("utf-8", "replace") for a in raw.split(b"\0") if a]
            if not argv:
                continue
            joined = " ".join(argv)
            is_vite = "vite" in joined
            is_pnpm_dev = "pnpm" in joined and "dev" in argv
            if not (is_vite or is_pnpm_dev):
                continue
            cwd = os.readlink(str(entry / "cwd"))
            if Path(cwd).resolve() != resolved_dir:
                continue
            exe = ""
            try:
                exe = os.readlink(str(entry / "exe"))
            except OSError:
                pass
            environ: dict[str, str] = {}
            try:
                for item in (entry / "environ").read_bytes().split(b"\0"):
                    if not item:
                        continue
                    k, _, v = item.partition(b"=")
                    environ[k.decode("utf-8", "replace")] = v.decode("utf-8", "replace")
            except OSError:
                pass
            procs.append({"pid": int(entry.name), "argv": argv, "exe": exe, "environ": environ})
        except (OSError, ValueError):
            continue
    return procs


def _restart_frontend_dev() -> dict[str, Any]:
    """随后端一并重启前端 vite dev 进程（仅 POSIX 源码直跑部署）。

    - nginx / 静态托管或未发现 dev 进程：not_detected（无需重启）；
    - Windows 本地：unsupported，提示手动重启前端；
    - 找到 dev 进程：记录原始启动命令 → 结束旧进程树 → 原命令拉起替身。
    """
    if os.name != "posix":
        return {"status": "unsupported", "message": "前端进程重启仅支持 Linux 部署，请手动重启前端"}
    frontend_dir = Path(__file__).resolve().parents[3] / "BillNote_frontend"
    if not frontend_dir.is_dir():
        return {"status": "not_detected", "message": "未发现前端源码目录，按静态托管处理"}
    procs = _scan_frontend_dev_procs(frontend_dir)
    if not procs:
        return {"status": "not_detected", "message": "未检测到前端 dev 进程（静态托管无需重启）"}
    # 优先回放 pnpm dev 根命令，其次回放 vite node 进程
    root = next((p for p in procs if "pnpm" in " ".join(p["argv"]) and "dev" in p["argv"]), procs[0])
    argv = list(root["argv"])
    exe_dir = ""
    if root["exe"] and os.path.exists(root["exe"]):
        exe_dir = os.path.dirname(root["exe"])
        argv[0] = root["exe"]
    elif not (os.path.isabs(argv[0]) or shutil.which(argv[0])):
        return {"status": "failed", "message": f"无法解析前端启动命令: {argv[0]}"}
    pids = [p["pid"] for p in procs]
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        alive = False
        for pid in pids:
            try:
                os.kill(pid, 0)
                alive = True
            except OSError:
                pass
        if not alive:
            break
        time.sleep(0.2)
    for pid in pids:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    # 留出端口释放窗口，避免 vite 发现 3015 被占后自动递增到其它端口
    time.sleep(0.5)
    try:
        log_dir = Path(brand_env("LOG_DIR", "logs"))
        log_dir.mkdir(parents=True, exist_ok=True)
        log_fh = open(log_dir / "frontend.out", "ab")
        # 回放原进程环境：后端 os.environ 被 dotenv 灌入了根 .env 的 VITE_*（如 127.0.0.1），
        # 直接继承会把局域网访问的前端指向浏览器本机；拿不到原环境时退化为「剔除 VITE_*」。
        env = dict(root.get("environ") or {}) or {
            k: v for k, v in os.environ.items() if not k.startswith("VITE_")
        }
        if exe_dir:
            # node 可能来自 nvm 等非默认 PATH，把原进程解释器目录补进子进程 PATH
            env["PATH"] = exe_dir + os.pathsep + env.get("PATH", "")
        subprocess.Popen(
            argv,
            cwd=str(frontend_dir),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=log_fh,
            start_new_session=True,
        )
    except Exception as exc:  # noqa: BLE001 - 前端拉起失败不阻断后端重启，但要把错误透出去
        logger.error(f"[restart] 拉起前端 dev 替身进程失败: {exc}")
        return {"status": "failed", "message": f"前端进程拉起失败: {exc}"}
    logger.info(f"[restart] 前端 dev 进程已重启: pids={pids} argv={argv}")
    return {"status": "restarting", "pids": pids, "message": "前端开发服务正在重启"}


@router.post("/system/restart")
def restart_system(
    _admin: dict = Depends(require_admin_dep),
):
    """保存未完成任务断点并重启前后端服务进程（仅管理员）。

    断点保存与进程重启都走同步路径：先落盘（视频 meta / Wiki 队列），再延迟退出进程，
    重启后由 `main.py` 的 startup 钩子自动恢复。前端 vite dev 进程（若存在）先于后端重启，
    静态托管（nginx/Docker）无 dev 进程时自动跳过。返回的 `boot_id` 是「旧进程」的标识，
    前端据此判断服务是否真的换了一个进程，而不是旧进程还没断气就先返回 200。
    """
    global _restart_in_progress
    with _RESTART_LOCK:
        if _restart_in_progress:
            return {
                "status": "restarting",
                "boot_id": BOOT_ID,
                "recovered_saved": {"video": 0, "wiki": 0},
                "message": "服务已在重启中，请稍候...",
            }
        _restart_in_progress = True

    mode = _detect_restart_mode()
    argv = _restart_argv() if mode == "standalone" else None
    if mode == "standalone" and argv is None:
        with _RESTART_LOCK:
            _restart_in_progress = False
        raise HTTPException(
            status_code=400,
            detail="无法识别当前启动命令，请在终端或容器管理面板手动重启后端进程",
        )

    from app.routers.note import mark_interrupted_video_tasks_on_shutdown
    from app.routers.wiki_ext import mark_interrupted_wiki_jobs_on_shutdown

    v_cnt = 0
    w_cnt = 0
    try:
        v_cnt = mark_interrupted_video_tasks_on_shutdown()
    except Exception as exc:  # noqa: BLE001 - 断点保存失败也要把重启做完
        logger.warning(f"[restart] 保存视频任务断点失败: {exc}")
    try:
        w_cnt = mark_interrupted_wiki_jobs_on_shutdown()
    except Exception as exc:  # noqa: BLE001
        logger.warning(f"[restart] 保存课件摄入断点失败: {exc}")

    logger.info(f"[restart] mode={mode} argv={argv} 已保存断点: 视频={v_cnt} Wiki={w_cnt}")
    # 前端 dev 进程先重启（此时后端还活着，页面可继续轮询就绪状态）
    try:
        fe_result = _restart_frontend_dev()
    except Exception as exc:  # noqa: BLE001 - 前端重启异常不阻断后端重启
        logger.warning(f"[restart] 前端重启失败: {exc}")
        fe_result = {"status": "failed", "message": str(exc)}
    # 0.8s 让当前 HTTP 响应先 flush 出去，再结束进程
    timer = threading.Timer(0.8, _perform_process_restart, args=(mode, argv, os.getcwd()))
    timer.daemon = True
    timer.start()

    return {
        "status": "restarting",
        "mode": mode,
        "boot_id": BOOT_ID,
        "recovered_saved": {"video": v_cnt, "wiki": w_cnt},
        "frontend": fe_result,
        "message": "已保存任务断点，前后端服务正在重启...",
    }

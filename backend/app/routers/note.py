# app/routers/note.py
import ipaddress
import json
import os
import shutil
import socket
import threading
import uuid
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, validator, field_validator, model_validator
from dataclasses import asdict

from app.db.video_task_dao import get_task_by_video, delete_task_by_task_id, delete_task_by_video
from app.enmus.exception import NoteErrorEnum
from app.enmus.note_enums import DownloadQuality
from app.exceptions.note import NoteError
from app.services.note import NoteGenerator, logger
from app.services.task_control import task_control
from app.services.task_serial_executor import task_serial_executor
from app.utils.atomic_json import read_json_safe, write_json_atomic
from app.utils.auth_deps import require_admin_dep, require_login_dep
from app.utils.response import ResponseWrapper as R
from app.utils.url_parser import extract_video_id, normalize_video_url
from app.validators.task_id_validator import ensure_task_id, validate_task_id_field
from app.validators.video_url_validator import is_supported_video_url
import httpx
from app.enmus.task_status_enums import TaskStatus

# from app.services.downloader import download_raw_audio
# from app.services.whisperer import transcribe_audio

router = APIRouter()


class DeleteTaskRequest(BaseModel):
    """删除任务请求：优先用 task_id，兼容旧的 video_id + platform。"""
    task_id: Optional[str] = None
    video_id: Optional[str] = None
    platform: Optional[str] = None

    @field_validator("task_id")
    def validate_task_id(cls, v):
        return validate_task_id_field(v)


class VideoRequest(BaseModel):
    video_url: str
    platform: str
    quality: DownloadQuality
    screenshot: Optional[bool] = False
    link: Optional[bool] = False
    model_name: str
    provider_id: str
    task_id: Optional[str] = None
    format: Optional[list] = []
    style: str = None
    extras: Optional[str]=None
    video_understanding: Optional[bool] = False
    video_interval: Optional[int] = 0
    grid_size: Optional[list] = []
    # 客户端（如浏览器插件）已经在用户浏览器里抓到字幕，直接传给后端复用，
    # 跳过 download_subtitles 和音频转写。形如：
    #   {"language": "zh", "full_text": "...", "segments": [{"start","end","text"}, ...]}
    prefetched_transcript: Optional[dict] = None

    @model_validator(mode="before")
    @classmethod
    def normalize_url(cls, data):
        # 稍后再看/收藏夹/带追踪参数的 B 站链接先规范化成标准 /video/BVxxx 形式，
        # 后续校验和 yt-dlp 下载拿到的都是干净链接
        if isinstance(data, dict) and data.get("platform") == "bilibili" and data.get("video_url"):
            data["video_url"] = normalize_video_url(str(data["video_url"]))
        return data

    @field_validator("task_id")
    def validate_task_id(cls, v):
        return validate_task_id_field(v)

    @field_validator("video_url")
    def validate_supported_url(cls, v):
        url = str(v)
        parsed = urlparse(url)
        if parsed.scheme in ("http", "https"):
            # 是网络链接，继续用原有平台校验
            if not is_supported_video_url(url):
                raise NoteError(code=NoteErrorEnum.PLATFORM_NOT_SUPPORTED.code,
                                message=NoteErrorEnum.PLATFORM_NOT_SUPPORTED.message)

        return v


NOTE_OUTPUT_DIR = os.getenv("NOTE_OUTPUT_DIR", "note_results")
UPLOAD_DIR = "uploads"

_active_video_tasks: set[str] = set()
_active_video_lock = threading.Lock()


def _note_output_dir() -> str:
    return NOTE_OUTPUT_DIR or os.getenv("NOTE_OUTPUT_DIR", "note_results")


def _meta_path(task_id: str) -> str:
    return os.path.join(_note_output_dir(), f"{task_id}.meta.json")


def _save_video_task_meta(task_id: str, meta: dict) -> None:
    out_dir = _note_output_dir()
    os.makedirs(out_dir, exist_ok=True)
    write_json_atomic(os.path.join(out_dir, f"{task_id}.meta.json"), meta)


def _load_video_task_meta(task_id: str) -> Optional[dict]:
    data = read_json_safe(_meta_path(task_id))
    return data if isinstance(data, dict) else None


def _remove_video_task_meta(task_id: str) -> None:
    try:
        p = Path(_meta_path(task_id))
        if p.exists() and p.is_file():
            p.unlink()
    except Exception:
        pass


def _missing_local_source(video_url: Optional[str], platform: Optional[str]) -> Optional[str]:
    """本地视频源按 LocalDownloader 同款规则解析磁盘路径，缺失时返回该路径。

    非本地源（B 站等网络链接）返回 None。供投递/恢复入口前置校验：
    源文件被删除或替换成新版本后任务注定失败，不应再入队空转。
    """
    url = str(video_url or "")
    if not url or (platform != "local" and not url.startswith("/uploads")):
        return None
    path = url
    if path.startswith("/uploads"):
        path = os.path.normpath(os.path.join(os.getcwd(), path.lstrip("/")))
    return path if not os.path.exists(path) else None


def save_note_to_file(task_id: str, note):
    os.makedirs(NOTE_OUTPUT_DIR, exist_ok=True)
    write_json_atomic(os.path.join(NOTE_OUTPUT_DIR, f"{task_id}.json"), asdict(note))


def _persist_prefetched_transcript(task_id: str, transcript: dict) -> None:
    """把客户端预取的字幕写到 NoteGenerator 期望的转写缓存文件里。

    NoteGenerator.generate 会优先读 <task_id>_transcript.json，命中即跳过 download_subtitles
    与音频转写流程。要求字段：language(可空)/full_text/segments[{start,end,text}]
    """
    segments = transcript.get("segments") or []
    cleaned_segments = []
    for s in segments:
        text = (s.get("text") or "").strip()
        if not text:
            continue
        cleaned_segments.append({
            "start": float(s.get("start", 0)),
            "end": float(s.get("end", 0)),
            "text": text,
        })
    if not cleaned_segments:
        raise ValueError("prefetched_transcript 没有可用的 segments")

    full_text = transcript.get("full_text") or " ".join(s["text"] for s in cleaned_segments)
    payload = {
        "language": transcript.get("language") or "zh",
        "full_text": full_text,
        "segments": cleaned_segments,
    }

    os.makedirs(NOTE_OUTPUT_DIR, exist_ok=True)
    target = os.path.join(NOTE_OUTPUT_DIR, f"{task_id}_transcript.json")
    with open(target, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    logger.info(f"已写入客户端预取字幕缓存: {target} ({len(cleaned_segments)} 段)")


def _run_note_task_worker(
    task_id: str,
    video_url: str,
    platform: str,
    quality: DownloadQuality,
    link: bool = False,
    screenshot: bool = False,
    model_name: str = None,
    provider_id: str = None,
    _format: list = None,
    style: str = None,
    extras: str = None,
    video_understanding: bool = False,
    video_interval=0,
    grid_size=[],
):
    if not model_name or not provider_id:
        _write_task_status(task_id, TaskStatus.FAILED, message="请选择模型和提供者")
        # 早退也要出活跃集合，否则「恢复」按钮会以为任务还在队列里而拒绝重新投递
        with _active_video_lock:
            _active_video_tasks.discard(task_id)
        return

    try:
        logger.info(f"任务进入执行队列 (task_id={task_id})")
        task_control.wait_if_paused(
            task_id,
            on_pause=lambda: _write_task_status(task_id, TaskStatus.PAUSED, message="任务已暂停"),
            on_resume=lambda: _write_task_status(task_id, TaskStatus.PENDING, message="已恢复排队"),
        )
        note = NoteGenerator().generate(
            video_url=video_url,
            platform=platform,
            quality=quality,
            task_id=task_id,
            model_name=model_name,
            provider_id=provider_id,
            link=link,
            _format=_format,
            style=style,
            extras=extras,
            screenshot=screenshot,
            video_understanding=video_understanding,
            video_interval=video_interval,
            grid_size=grid_size,
        )
        logger.info(f"Note generated: {task_id}")
        if not note or not note.markdown:
            logger.warning(f"任务 {task_id} 执行失败，跳过保存")
            # generate() 异常时已把真实错误写进状态文件，这里不能用通用消息覆盖，
            # 否则用户只看到「未生成有效笔记内容」而永远不知道真因。
            existing = _safe_read_json(os.path.join(NOTE_OUTPUT_DIR, f"{task_id}.status.json"))
            real_msg = existing.get("message") if isinstance(existing, dict) else None
            # 不写终态的话，断点会一直被下一次启动当成「未完成」反复重跑
            _write_task_status(
                task_id,
                TaskStatus.FAILED,
                message=real_msg or "未生成有效笔记内容，请重试",
            )
            _remove_video_task_meta(task_id)
            return
        save_note_to_file(task_id, note)
        _remove_video_task_meta(task_id)
    except Exception as exc:
        logger.error(f"视频笔记任务执行异常 (task_id={task_id}): {exc}", exc_info=True)
        _write_task_status(task_id, TaskStatus.FAILED, message=str(exc))
        _remove_video_task_meta(task_id)
    finally:
        with _active_video_lock:
            _active_video_tasks.discard(task_id)


def _submit_video_task_from_meta(task_id: str, meta: dict) -> bool:
    """将视频任务登记为活跃并投递到并发线程池；若已在队列中则跳过。"""
    model_name = meta.get("model_name")
    provider_id = meta.get("provider_id")
    video_url = meta.get("video_url")
    platform = meta.get("platform")
    if not model_name or not provider_id or not video_url or not platform:
        return False

    with _active_video_lock:
        if task_id in _active_video_tasks:
            return False
        _active_video_tasks.add(task_id)

    quality_val = meta.get("quality", DownloadQuality.medium.value)
    try:
        quality = quality_val if isinstance(quality_val, DownloadQuality) else DownloadQuality(str(quality_val))
    except Exception:
        quality = DownloadQuality.medium

    task_serial_executor.submit(
        _run_note_task_worker,
        task_id,
        video_url,
        platform,
        quality,
        bool(meta.get("link", False)),
        bool(meta.get("screenshot", False)),
        model_name,
        provider_id,
        meta.get("format") or [],
        meta.get("style"),
        meta.get("extras"),
        bool(meta.get("video_understanding", False)),
        meta.get("video_interval", 0) or 0,
        meta.get("grid_size") or [],
    )
    return True


def mark_interrupted_video_tasks_on_shutdown() -> int:
    """优雅停机/Ctrl-C 时保存未完成视频任务的断点状态，等待重启恢复。"""
    out_dir = _note_output_dir()
    if not os.path.isdir(out_dir):
        return 0
    saved = 0
    for name in os.listdir(out_dir):
        if not name.endswith(".meta.json"):
            continue
        tid = name[: -len(".meta.json")]
        status_path = os.path.join(out_dir, f"{tid}.status.json")
        st_data = read_json_safe(status_path)
        cur_status = str(st_data.get("status") or "").upper() if isinstance(st_data, dict) else ""
        if cur_status in (TaskStatus.SUCCESS.value, TaskStatus.FAILED.value):
            _remove_video_task_meta(tid)
            continue
        if cur_status == TaskStatus.PAUSED.value:
            saved += 1
            continue
        write_json_atomic(
            status_path,
            {"status": TaskStatus.PENDING.value, "message": "服务中断，等待重启后自动恢复"},
        )
        saved += 1
    return saved


def recover_unfinished_video_tasks() -> int:
    """启动时扫描未完成的视频任务元数据并自动重新入队（PAUSED 保持暂停态）。"""
    out_dir = _note_output_dir()
    if not os.path.isdir(out_dir):
        return 0

    meta_files: list[Path] = []
    for p in Path(out_dir).glob("*.meta.json"):
        try:
            if p.is_file():
                meta_files.append(p)
        except OSError:
            continue
    try:
        meta_files.sort(key=lambda p: p.stat().st_mtime)
    except OSError:
        pass  # 排序失败不影响恢复，最多顺序乱掉

    recovered = 0
    for mp in meta_files:
        tid = mp.name[: -len(".meta.json")]
        meta = read_json_safe(str(mp))
        if not isinstance(meta, dict):
            _remove_video_task_meta(tid)
            continue

        result_path = os.path.join(out_dir, f"{tid}.json")
        status_path = os.path.join(out_dir, f"{tid}.status.json")
        st_data = read_json_safe(status_path)
        cur_status = str(st_data.get("status") or "").upper() if isinstance(st_data, dict) else ""

        if cur_status in (TaskStatus.SUCCESS.value, TaskStatus.FAILED.value) or os.path.exists(result_path):
            _remove_video_task_meta(tid)
            continue

        missing = _missing_local_source(meta.get("video_url"), meta.get("platform"))
        if missing:
            # 源文件已删除或被新版本替换：任务不可能成功，收敛为失败并清断点，
            # 避免每次启动都重跑一遍注定失败的任务
            _remove_video_task_meta(tid)
            write_json_atomic(
                status_path,
                {
                    "status": TaskStatus.FAILED.value,
                    "message": f"源文件已不存在（{missing}），可能已被删除或替换，请重新上传后发起生成",
                },
            )
            continue

        if cur_status == TaskStatus.PAUSED.value:
            task_control.pause_task(tid)
            continue

        try:
            task_control.clear_task(tid)
            # 先写 PENDING 再投递：worker 一旦开跑就会立刻改写状态，反过来会覆盖它的进度
            write_json_atomic(
                status_path,
                {"status": TaskStatus.PENDING.value, "message": "服务重启，正在自动恢复排队..."},
            )
            if not _submit_video_task_from_meta(tid, meta):
                # 断点字段不完整（旧版本写入 / 手工改坏），继续留着只会每次启动重试
                _remove_video_task_meta(tid)
                write_json_atomic(
                    status_path,
                    {
                        "status": TaskStatus.FAILED.value,
                        "message": "任务断点信息不完整，无法自动恢复，请重新发起生成",
                    },
                )
                continue
            recovered += 1
        except Exception as exc:  # noqa: BLE001 - 单个任务恢复失败不应中断其余任务
            logger.warning(f"恢复视频任务失败 (task_id={tid}): {exc}")

    # 2) 没有断点元数据的「幽灵任务」：崩溃前没来得及写 meta（旧版本任务），或 meta 被手工清理过，
    #    状态文件却停在 DOWNLOADING / TRANSCRIBING 之类的非终态。重启后没有任何线程会再推进它，
    #    任务中心就会一直显示「进行中」。这里统一标成失败并给出可操作提示，避免僵尸任务堆积。
    for sp in Path(out_dir).glob("*.status.json"):
        tid = sp.name[: -len(".status.json")]
        if not tid or os.path.exists(_meta_path(tid)):
            continue
        if os.path.exists(os.path.join(out_dir, f"{tid}.json")):
            continue
        st_data = read_json_safe(str(sp))
        cur_status = str(st_data.get("status") or "").upper() if isinstance(st_data, dict) else ""
        if cur_status in ("", TaskStatus.SUCCESS.value, TaskStatus.FAILED.value):
            continue
        write_json_atomic(
            str(sp),
            {
                "status": TaskStatus.FAILED.value,
                "message": "服务中断，且该任务的断点信息缺失，无法自动续跑，请重新发起生成",
            },
        )
    return recovered


def run_note_task(task_id: str, video_url: str, platform: str, quality: DownloadQuality,
                  link: bool = False, screenshot: bool = False, model_name: str = None, provider_id: str = None,
                  _format: list = None, style: str = None, extras: str = None, video_understanding: bool = False,
                  video_interval=0, grid_size=[]
                  ):

    if not model_name or not provider_id:
        raise HTTPException(status_code=400, detail="请选择模型和提供者")

    task_serial_executor.run(
        _run_note_task_worker,
        task_id,
        video_url,
        platform,
        quality,
        link,
        screenshot,
        model_name,
        provider_id,
        _format,
        style,
        extras,
        video_understanding,
        video_interval,
        grid_size,
    )


def _safe_unlink(path: str) -> None:
    """安全删除单个文件，失败不抛出。"""
    try:
        p = Path(path)
        if p.exists() and p.is_file():
            p.unlink()
    except Exception as e:
        logger.warning(f"删除文件失败: {path} -> {e}")


def _cleanup_task_files(task_id: str, video_id: str) -> None:
    """删除一个任务的所有磁盘产物：note_results 缓存、向量索引、uploads 视频、截图。"""
    # 0. 先从结果文件提取截图 URL（删除前读取）
    screenshot_names: list[str] = []
    result_path = os.path.join(NOTE_OUTPUT_DIR, f"{task_id}.json")
    try:
        if os.path.exists(result_path):
            with open(result_path, "r", encoding="utf-8") as f:
                content = f.read()
            # 提取 /static/screenshots/xxx.jpg 形式的截图
            import re as _re
            screenshot_names = _re.findall(r"/static/screenshots/([A-Za-z0-9_\-\.]+)", content)
    except Exception:
        pass

    # 1. note_results 缓存
    cache_names = [
        f"{task_id}.json",
        f"{task_id}_audio.json",
        f"{task_id}_transcript.json",
        f"{task_id}_markdown.md",
        f"{task_id}.status.json",
        f"{task_id}.meta.json",
        f"{task_id}.vtt",
    ]
    for name in cache_names:
        _safe_unlink(os.path.join(NOTE_OUTPUT_DIR, name))

    # 2. 向量索引（仅在 vector_db 目录已存在时清理，避免国内环境触发 ChromaDB 初始化）
    vector_db_dir = os.getenv("VECTOR_DB_DIR", "vector_db")
    if os.path.isdir(vector_db_dir):
        try:
            from app.services.vector_store import VectorStoreManager
            VectorStoreManager().delete_index(task_id)
        except Exception as e:
            logger.warning(f"删除向量索引失败: {e}")

    # 3. uploads 里的视频及衍生文件（mp3 / 封面）
    from app.services.storage_config_manager import StorageConfigManager
    uploads_dir = os.getenv("UPLOADS_DIR") or StorageConfigManager().get_raw_config().get("uploads_dir") or UPLOAD_DIR
    stem = video_id or ""
    if stem:
        stem_clean = os.path.splitext(os.path.basename(stem))[0]
        for ext in (".mp4", ".webm", ".ogg", ".mov", ".mkv", ".mp3", "_cover.jpg"):
            _safe_unlink(os.path.join(uploads_dir, f"{stem_clean}{ext}"))

    # 4. 截图
    screenshot_dir = os.getenv("OUT_DIR", "./static/screenshots")
    for name in screenshot_names:
        _safe_unlink(os.path.join(screenshot_dir, name))


@router.post('/delete_task')
def delete_task(data: DeleteTaskRequest, _user: dict = Depends(require_admin_dep)):
    try:
        # 优先按 task_id 删除（能精确清理磁盘产物）
        if data.task_id:
            info = delete_task_by_task_id(data.task_id)
            if info is None:
                # 数据库没有，可能还没入库；仍尝试清理磁盘
                info = {"video_id": data.video_id or "", "platform": data.platform or "", "pdf_filename": None}
            _cleanup_task_files(data.task_id, info.get("video_id") or "")
            return R.success(msg='删除成功', data={"task_id": data.task_id})
        elif data.video_id and data.platform:
            delete_task_by_video(data.video_id, data.platform)
            return R.success(msg='删除成功')
        else:
            return R.error(msg='缺少 task_id 或 video_id+platform')
    except Exception as e:
        logger.error(f"删除任务失败: {e}")
        return R.error(msg=str(e))


_ALLOWED_UPLOAD_MEDIA_EXTS = {
    ".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v", ".flv", ".wmv", ".ts",
    ".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac",
}


@router.post("/upload")
def upload(file: UploadFile = File(...), _user: dict = Depends(require_admin_dep)):
    safe_name = Path(file.filename or "").name
    if not safe_name or safe_name in (".", ".."):
        raise HTTPException(status_code=400, detail="非法文件名")
    if Path(safe_name).suffix.lower() not in _ALLOWED_UPLOAD_MEDIA_EXTS:
        raise HTTPException(status_code=400, detail="仅支持常见音视频格式上传")

    from app.services.storage_config_manager import StorageConfigManager
    uploads_dir = os.getenv("UPLOADS_DIR") or StorageConfigManager().get_raw_config().get("uploads_dir") or UPLOAD_DIR
    os.makedirs(uploads_dir, exist_ok=True)
    file_location = os.path.join(uploads_dir, safe_name)

    with open(file_location, "wb") as f:
        shutil.copyfileobj(file.file, f, length=1024 * 1024)

    # 假设你静态目录挂载了 /uploads
    return R.success({"url": f"/uploads/{safe_name}"})


@router.post("/generate_note")
def generate_note(data: VideoRequest, background_tasks: BackgroundTasks, _user: dict = Depends(require_admin_dep)):
    try:
        # 源文件前置校验：本地视频被删除/替换后注定失败，直接拒绝，
        # 不让它进队列变成一张「本地文件不存在」的失败卡片
        missing = _missing_local_source(data.video_url, data.platform)
        if missing:
            return R.error(msg=f"本地文件不存在: {missing}，请重新上传视频后再生成")

        # 幂等跳过：同一视频已有 SUCCESS 笔记时复用旧任务，不重复消耗转写/LLM。
        # 判定口径在 service 层（note_dedup）；显式携带 task_id 的重试不受限制。
        if not data.task_id:
            from app.services.note_dedup import find_reusable_note

            reuse = find_reusable_note(data.video_url, data.platform)
            if reuse:
                logger.info(f"generate_note 幂等跳过：{data.video_url} -> {reuse['task_id']}")
                return R.success({
                    "task_id": reuse["task_id"],
                    "skipped": True,
                    "reason": reuse["reason"],
                    "existing_title": reuse["title"],
                })

        # 就绪门禁：本地转写引擎（fast-whisper / mlx-whisper）必须等模型下载完才能跑视频，
        # 否则任务会卡在首次下载（慢 / OOM / 截断），用户只看到一个静默失败的任务。
        # 客户端已抓好字幕（prefetched_transcript）则不需要转写，跳过检查。
        if not data.prefetched_transcript:
            from app.services.transcriber_config_manager import TranscriberConfigManager
            readiness = TranscriberConfigManager().is_model_ready()
            if not readiness["ready"]:
                logger.warning(f"拒绝 generate_note：{readiness['reason']}")
                return R.error(
                    msg=readiness["reason"],
                    code=300102,
                    data={
                        "reason": "transcriber_model_not_ready",
                        "transcriber_type": readiness["transcriber_type"],
                        "model_size": readiness["model_size"],
                        "downloading": readiness["downloading"],
                    },
                )

        video_id = extract_video_id(data.video_url, data.platform)
        # if not video_id:
        #     raise HTTPException(status_code=400, detail="无法提取视频 ID")
        # existing = get_task_by_video(video_id, data.platform)
        # if existing:
        #     return R.error(
        #         msg='笔记已生成，请勿重复发起',
        #
        #     )
        if data.task_id:
            # 如果传了task_id，说明是重试！
            task_id = data.task_id
            logger.info(f"重试模式，复用已有 task_id={task_id}")
        else:
            # 正常新建任务
            task_id = str(uuid.uuid4())

        # 确保新任务或重试任务不会被遗留暂停状态拦截
        task_control.clear_task(task_id)

        # 统一先写入 PENDING，表示已进入队列等待执行（直接写状态文件，避免触发 NoteGenerator/Whisper 加载）
        _write_task_status(task_id, TaskStatus.PENDING, message="任务排队中")

        # 客户端已经抓好字幕的话，写到转写缓存文件，NoteGenerator 的 cache-hit 逻辑会直接用上
        if data.prefetched_transcript:
            try:
                _persist_prefetched_transcript(task_id, data.prefetched_transcript)
            except Exception as e:
                logger.warning(f"写入预取字幕失败 (task_id={task_id}): {e}")

        meta_payload = {
            "video_url": data.video_url,
            "platform": data.platform,
            "quality": data.quality.value if isinstance(data.quality, DownloadQuality) else str(data.quality),
            "link": bool(data.link),
            "screenshot": bool(data.screenshot),
            "model_name": data.model_name,
            "provider_id": data.provider_id,
            "format": data.format or [],
            "style": data.style,
            "extras": data.extras,
            "video_understanding": bool(data.video_understanding),
            "video_interval": data.video_interval or 0,
            "grid_size": data.grid_size or [],
        }
        _save_video_task_meta(task_id, meta_payload)
        _submit_video_task_from_meta(task_id, meta_payload)
        return R.success({"task_id": task_id})
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


def _atomic_write_json(path: str, payload: dict) -> None:
    """
    原子写 JSON（委托 `app.utils.atomic_json`）。

    之前临时文件名固定为 `xxx.status.tmp`，多个线程同时写同一任务会互相抢文件；
    更不能原地 `open('w')` 直接写——那一刻文件是空的，
    正在轮询的 `/task_status` 会读到空文件并抛 JSONDecodeError。
    """
    write_json_atomic(path, payload)


def _safe_read_json(path: str):
    """读 JSON；文件损坏 / 正在写 / 不完整时返回 None，而不是抛异常。"""
    return read_json_safe(path)


@router.get("/task_status/{task_id}")
def get_task_status(task_id: str):
    ensure_task_id(task_id)
    status_path = os.path.join(NOTE_OUTPUT_DIR, f"{task_id}.status.json")
    result_path = os.path.join(NOTE_OUTPUT_DIR, f"{task_id}.json")

    # 优先读状态文件
    if os.path.exists(status_path):
        status_content = _safe_read_json(status_path)
        if not isinstance(status_content, dict):
            # 文件存在但内容不可用（写一半 / 历史遗留的损坏内容）：
            # 当作「尚未就绪」返回，绝不让轮询接口 500。
            return R.success({
                "status": TaskStatus.PENDING.value,
                "message": "状态文件暂不可读，请稍后重试",
                "task_id": task_id,
            })

        status = status_content.get("status")
        message = status_content.get("message", "")

        if status == TaskStatus.SUCCESS.value:
            # 成功状态的话，继续读取最终笔记内容
            if os.path.exists(result_path):
                result_content = _safe_read_json(result_path)
                if result_content is not None:
                    return R.success({
                        "status": status,
                        "result": result_content,
                        "message": message,
                        "task_id": task_id
                    })
            # 理论上不会出现，保险处理
            return R.success({
                "status": TaskStatus.PENDING.value,
                "message": "任务完成，但结果文件未找到",
                "task_id": task_id
            })

        if status == TaskStatus.FAILED.value:
            return R.error(message or "任务失败", code=500)

        # 处理中状态
        return R.success({
            "status": status,
            "message": message,
            "task_id": task_id
        })

    # 没有状态文件，但有结果
    if os.path.exists(result_path):
        result_content = _safe_read_json(result_path)
        if result_content is not None:
            return R.success({
                "status": TaskStatus.SUCCESS.value,
                "result": result_content,
                "task_id": task_id
            })

    # 什么都没有，默认PENDING
    return R.success({
        "status": TaskStatus.PENDING.value,
        "message": "任务排队中",
        "task_id": task_id
    })


class BatchTaskControlReq(BaseModel):
    task_ids: Optional[list[str]] = None

    @field_validator("task_ids")
    def validate_task_ids(cls, v):
        if v is not None:
            for tid in v:
                validate_task_id_field(tid)
        return v


def _is_terminal_status(task_id: str) -> bool:
    status_path = os.path.join(NOTE_OUTPUT_DIR, f"{task_id}.status.json")
    if not os.path.exists(status_path):
        return False
    content = _safe_read_json(status_path)
    if not isinstance(content, dict):
        return False
    return content.get("status") in (TaskStatus.SUCCESS.value, TaskStatus.FAILED.value)


def _is_video_task_active(task_id: str) -> bool:
    """任务是否已在当前进程的线程池里（排队或执行中）。"""
    with _active_video_lock:
        return task_id in _active_video_tasks


def _write_task_status(task_id: str, status: TaskStatus, message: str = "") -> None:
    status_path = os.path.join(NOTE_OUTPUT_DIR, f"{task_id}.status.json")
    payload = {"status": status.value}
    if message:
        payload["message"] = message
    # 原子写：避免轮询接口读到写了一半的空文件
    _atomic_write_json(status_path, payload)


@router.post("/pause_task/{task_id}")
def pause_task(task_id: str, _user: dict = Depends(require_admin_dep)):
    """暂停单个视频笔记生成任务"""
    ensure_task_id(task_id)
    task_control.pause_task(task_id)
    if not _is_terminal_status(task_id):
        _write_task_status(task_id, TaskStatus.PAUSED, message="任务已暂停")
    return R.success({"task_id": task_id, "status": TaskStatus.PAUSED.value})


@router.post("/resume_task/{task_id}")
def resume_task(task_id: str, _user: dict = Depends(require_admin_dep)):
    """继续单个已暂停的视频笔记生成任务（若服务重启过则从断点元数据重新投递）"""
    ensure_task_id(task_id)
    task_control.resume_task(task_id)
    if not _is_terminal_status(task_id):
        _write_task_status(task_id, TaskStatus.PENDING, message="已恢复执行")
        meta = _load_video_task_meta(task_id)
        if meta is not None:
            _submit_video_task_from_meta(task_id, meta)
        elif not _is_video_task_active(task_id):
            # 服务重启后内存里的任务上下文已经没了，又没有断点：继续点「恢复」只会永远排队
            _write_task_status(
                task_id,
                TaskStatus.FAILED,
                message="任务断点信息已丢失，无法恢复，请重新发起生成",
            )
            return R.error(msg="任务断点信息已丢失，请重新发起生成")
    return R.success({"task_id": task_id, "status": TaskStatus.PENDING.value})


@router.post("/pause_all_tasks")
def pause_all_tasks(req: Optional[BatchTaskControlReq] = None, _user: dict = Depends(require_admin_dep)):
    """一键暂停所有未完成的视频笔记生成任务"""
    tids = list(req.task_ids) if (req and req.task_ids) else []
    # 同时扫描 NOTE_OUTPUT_DIR 下所有未结束的任务状态文件
    if os.path.isdir(NOTE_OUTPUT_DIR):
        for name in os.listdir(NOTE_OUTPUT_DIR):
            if name.endswith(".status.json"):
                tid = name[: -len(".status.json")]
                if tid not in tids and not _is_terminal_status(tid):
                    tids.append(tid)
    task_control.pause_all(tids)
    paused_ids = []
    for tid in tids:
        if not _is_terminal_status(tid):
            _write_task_status(tid, TaskStatus.PAUSED, message="已一键暂停全部任务")
            paused_ids.append(tid)
    return R.success({"paused_count": len(paused_ids), "paused_ids": paused_ids})


@router.post("/resume_all_tasks")
def resume_all_tasks(req: Optional[BatchTaskControlReq] = None, _user: dict = Depends(require_admin_dep)):
    """一键恢复所有已暂停的视频笔记生成任务"""
    tids = list(req.task_ids) if (req and req.task_ids) else []
    if os.path.isdir(NOTE_OUTPUT_DIR):
        for name in os.listdir(NOTE_OUTPUT_DIR):
            if name.endswith(".status.json"):
                tid = name[: -len(".status.json")]
                status_path = os.path.join(NOTE_OUTPUT_DIR, name)
                try:
                    with open(status_path, "r", encoding="utf-8") as f:
                        if json.load(f).get("status") == TaskStatus.PAUSED.value and tid not in tids:
                            tids.append(tid)
                except Exception:
                    pass
    task_control.resume_all()
    resumed_ids = []
    for tid in tids:
        if not _is_terminal_status(tid):
            meta = _load_video_task_meta(tid)
            if meta is None and not _is_video_task_active(tid):
                # 没有断点的历史任务恢复不了，标失败比让用户对着「排队中」干等更好
                _write_task_status(
                    tid,
                    TaskStatus.FAILED,
                    message="任务断点信息已丢失，无法恢复，请重新发起生成",
                )
                continue
            _write_task_status(tid, TaskStatus.PENDING, message="已一键恢复执行")
            if meta is not None:
                _submit_video_task_from_meta(tid, meta)
            resumed_ids.append(tid)
    return R.success({"resumed_count": len(resumed_ids), "resumed_ids": resumed_ids})


_IMAGE_PROXY_ALLOWED_SUFFIXES = (
    "hdslb.com",
    "bilibili.com",
    "ytimg.com",
    "ggpht.com",
    "douyinpic.com",
    "byteimg.com",
    "alicdn.com",
    "qpic.cn",
)
_IMAGE_PROXY_MAX_BYTES = 10 * 1024 * 1024


def _validate_image_proxy_url(raw_url: str) -> str:
    parsed = urlparse((raw_url or "").strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(status_code=400, detail="非法图片 URL")
    host = parsed.hostname.lower().rstrip(".")
    if not any(host == suf or host.endswith(f".{suf}") for suf in _IMAGE_PROXY_ALLOWED_SUFFIXES):
        raise HTTPException(status_code=400, detail="不允许的图片域名")
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        raise HTTPException(status_code=400, detail="图片域名解析失败")
    for info in infos:
        ip_str = info[4][0]
        try:
            ip_obj = ipaddress.ip_address(ip_str)
        except ValueError:
            raise HTTPException(status_code=400, detail="非法目标 IP")
        if (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
            or ip_obj.is_unspecified
        ):
            raise HTTPException(status_code=400, detail="禁止访问内网或保留地址")
    return raw_url.strip()


@router.get("/image_proxy")
async def image_proxy(
    request: Request,
    url: str,
    _user: dict = Depends(require_login_dep),
):
    safe_url = _validate_image_proxy_url(url)
    headers = {
        "Referer": "https://www.bilibili.com/",
        "User-Agent": request.headers.get("User-Agent", ""),
    }

    try:
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=False) as client:
            resp = await client.get(safe_url, headers=headers)

            if resp.status_code != 200:
                raise HTTPException(status_code=resp.status_code, detail="图片获取失败")

            content_type = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            if not content_type.startswith("image/"):
                raise HTTPException(status_code=400, detail="上游响应非图片类型")

            if len(resp.content) > _IMAGE_PROXY_MAX_BYTES:
                raise HTTPException(status_code=413, detail="图片体积超过限制")

            return Response(
                content=resp.content,
                media_type=content_type,
                headers={
                    "Cache-Control": "public, max-age=86400",
                    "X-Content-Type-Options": "nosniff",
                },
            )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"图片代理请求失败: {e}")

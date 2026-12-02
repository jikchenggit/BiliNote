# app/routers/note.py
import json
import os
import shutil
import uuid
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

from fastapi import APIRouter, BackgroundTasks, File, HTTPException, Request, UploadFile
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
from app.utils.response import ResponseWrapper as R
from app.utils.url_parser import extract_video_id, normalize_video_url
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
            return
        save_note_to_file(task_id, note)
    except Exception as exc:
        logger.error(f"视频笔记任务执行异常 (task_id={task_id}): {exc}", exc_info=True)
        _write_task_status(task_id, TaskStatus.FAILED, message=str(exc))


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
    uploads_dir = os.getenv("UPLOADS_DIR", "uploads")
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
def delete_task(data: DeleteTaskRequest):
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


@router.post("/upload")
def upload(file: UploadFile = File(...)):
    safe_name = Path(file.filename or "").name
    if not safe_name or safe_name in (".", ".."):
        raise HTTPException(status_code=400, detail="非法文件名")

    from app.services.storage_config_manager import StorageConfigManager
    uploads_dir = os.getenv("UPLOADS_DIR") or StorageConfigManager().get_raw_config().get("uploads_dir") or UPLOAD_DIR
    os.makedirs(uploads_dir, exist_ok=True)
    file_location = os.path.join(uploads_dir, safe_name)

    with open(file_location, "wb") as f:
        shutil.copyfileobj(file.file, f, length=1024 * 1024)

    # 假设你静态目录挂载了 /uploads
    return R.success({"url": f"/uploads/{safe_name}"})


@router.post("/generate_note")
def generate_note(data: VideoRequest, background_tasks: BackgroundTasks):
    try:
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

        task_serial_executor.submit(
            _run_note_task_worker,
            task_id,
            data.video_url,
            data.platform,
            data.quality,
            data.link,
            data.screenshot,
            data.model_name,
            data.provider_id,
            data.format,
            data.style,
            data.extras,
            data.video_understanding,
            data.video_interval,
            data.grid_size,
        )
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


def _is_terminal_status(task_id: str) -> bool:
    status_path = os.path.join(NOTE_OUTPUT_DIR, f"{task_id}.status.json")
    if not os.path.exists(status_path):
        return False
    content = _safe_read_json(status_path)
    if not isinstance(content, dict):
        return False
    return content.get("status") in (TaskStatus.SUCCESS.value, TaskStatus.FAILED.value)


def _write_task_status(task_id: str, status: TaskStatus, message: str = "") -> None:
    status_path = os.path.join(NOTE_OUTPUT_DIR, f"{task_id}.status.json")
    payload = {"status": status.value}
    if message:
        payload["message"] = message
    # 原子写：避免轮询接口读到写了一半的空文件
    _atomic_write_json(status_path, payload)


@router.post("/pause_task/{task_id}")
def pause_task(task_id: str):
    """暂停单个视频笔记生成任务"""
    task_control.pause_task(task_id)
    if not _is_terminal_status(task_id):
        _write_task_status(task_id, TaskStatus.PAUSED, message="任务已暂停")
    return R.success({"task_id": task_id, "status": TaskStatus.PAUSED.value})


@router.post("/resume_task/{task_id}")
def resume_task(task_id: str):
    """继续单个已暂停的视频笔记生成任务"""
    task_control.resume_task(task_id)
    if not _is_terminal_status(task_id):
        _write_task_status(task_id, TaskStatus.PENDING, message="已恢复执行")
    return R.success({"task_id": task_id, "status": TaskStatus.PENDING.value})


@router.post("/pause_all_tasks")
def pause_all_tasks(req: Optional[BatchTaskControlReq] = None):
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
def resume_all_tasks(req: Optional[BatchTaskControlReq] = None):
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
            _write_task_status(tid, TaskStatus.PENDING, message="已一键恢复执行")
            resumed_ids.append(tid)
    return R.success({"resumed_count": len(resumed_ids), "resumed_ids": resumed_ids})


@router.get("/image_proxy")
async def image_proxy(request: Request, url: str):
    headers = {
        "Referer": "https://www.bilibili.com/",
        "User-Agent": request.headers.get("User-Agent", ""),
    }

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(url, headers=headers)

            if resp.status_code != 200:
                raise HTTPException(status_code=resp.status_code, detail="图片获取失败")

            content_type = resp.headers.get("Content-Type", "image/jpeg")
            return StreamingResponse(
                resp.aiter_bytes(),
                media_type=content_type,
                headers={
                    "Cache-Control": "public, max-age=86400",  #  缓存一天
                    "Content-Type": content_type,
                }
            )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

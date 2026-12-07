"""AI 播客 / 音频概览服务（双人对话脚本 + edge-tts/ffmpeg MP3 合成，支持离线 script_only 降级）。"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from app.db.engine import get_db
from app.db.models.learning import PodcastOverview
from app.services.learning.quiz_service import _load_chapter_context
from app.services.wiki import store as wiki_store
from app.services.wiki.llm_resolver import _gateway
from app.utils.logger import get_logger

logger = get_logger(__name__)

VOICE_HOST_A = "zh-CN-YunxiNeural"
VOICE_EXPERT_B = "zh-CN-XiaoxiaoNeural"

STYLE_LABELS: dict[str, str] = {
    "casual": "轻松双人科普对话：语言生动通俗，用生活类比把复杂概念讲透",
    "deep": "深度技术原理剖析：层层拆解底层机制、权衡取舍与工程边界",
    "exam": "考前高频考点冲刺串讲：直击重点难点、易错辨析与记忆口诀",
}


def _podcast_dir() -> Path:
    custom = os.getenv("KNOTE_PODCAST_DIR", "").strip()
    base = Path(custom) if custom else (Path("data") / "podcasts")
    base.mkdir(parents=True, exist_ok=True)
    return base


def _serialize_podcast(row: PodcastOverview) -> dict[str, Any]:
    try:
        script = json.loads(row.script_json or "[]")
    except Exception:
        script = []
    return {
        "id": row.id,
        "task_id": row.task_id,
        "course": row.course,
        "title": row.title,
        "scope": row.scope,
        "style": row.style,
        "script": script if isinstance(script, list) else [],
        "has_audio": bool(row.audio_path and Path(row.audio_path).exists()),
        "duration_sec": float(row.duration_sec or 0.0),
        "status": row.status,
        "error": row.error or "",
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def _load_course_wiki_context(course: str) -> str:
    try:
        from app.routers import wiki_ext

        paths = wiki_ext._wiki_paths(course)
        pages = wiki_store.list_all_pages(paths.store)
        chunks = []
        for rec in pages[:8]:
            if rec.body:
                chunks.append(f"## {rec.title or rec.slug}\n{rec.body[:1500]}")
        return "\n\n---\n\n".join(chunks)
    except Exception:
        return ""


async def _synth_segments_edge_tts(script: list[dict[str, Any]], tmp_dir: Path) -> list[Path]:
    import edge_tts

    parts: list[Path] = []
    for idx, line in enumerate(script):
        text = str(line.get("text") or "").strip()
        if not text:
            continue
        speaker = str(line.get("speaker") or "A").upper()
        voice = VOICE_HOST_A if speaker == "A" else VOICE_EXPERT_B
        out_part = tmp_dir / f"seg_{idx:03d}.mp3"
        comm = edge_tts.Communicate(text, voice)
        await comm.save(str(out_part))
        if out_part.exists() and out_part.stat().st_size > 0:
            parts.append(out_part)
    return parts


def _probe_duration(mp3_path: Path) -> float:
    try:
        res = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(mp3_path),
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        val = (res.stdout or "").strip()
        return float(val) if val else 0.0
    except Exception:
        return 0.0


def _synthesize_dialogue_mp3(script: list[dict[str, Any]], output_mp3: Path) -> tuple[bool, float]:
    """用 edge-tts + ffmpeg 拼接双人播客 MP3；离线或失败时返回 (False, 0.0) 触发降级。"""
    if not script:
        return False, 0.0
    tmp_dir = Path(tempfile.mkdtemp(prefix="knote_pod_"))
    try:
        parts = asyncio.run(_synth_segments_edge_tts(script, tmp_dir))
        if not parts:
            return False, 0.0

        list_file = tmp_dir / "concat.txt"
        concat_lines = []
        for p in parts:
            safe_p = str(p).replace("'", "'\\''")
            concat_lines.append(f"file '{safe_p}'")
        list_file.write_text("\n".join(concat_lines), encoding="utf-8")

        output_mp3.parent.mkdir(parents=True, exist_ok=True)
        proc = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                str(list_file),
                "-c",
                "copy",
                str(output_mp3),
            ],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        if proc.returncode != 0 or not output_mp3.exists() or output_mp3.stat().st_size == 0:
            logger.warning(f"ffmpeg 拼接播客失败，降级 script_only: {proc.stderr[:300]}")
            return False, 0.0

        duration = _probe_duration(output_mp3)
        if duration <= 0:
            duration = float(sum(max(2, len(str(s.get("text") or "")) // 6) for s in script))
        return True, round(duration, 1)
    except Exception as exc:
        logger.warning(f"TTS 合成播客不可用，自动降级为纯脚本朗读模式: {exc}")
        return False, 0.0
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def generate_podcast_sync(
    *,
    podcast_id: int,
    task_id: str | None,
    course: str,
    scope: str,
    style: str,
    note_context: str,
    provider_id: str | None,
    model_name: str | None,
) -> None:
    try:
        if scope == "course":
            context = _load_course_wiki_context(course) or _load_chapter_context(
                task_id, course, note_context
            )
        else:
            context = _load_chapter_context(task_id, course, note_context) or _load_course_wiki_context(
                course
            )

        if not context:
            raise ValueError("当前章节或课程知识库暂无可用内容，无法生成播客")

        style_desc = STYLE_LABELS.get(style, STYLE_LABELS["casual"])
        system_msg = (
            "你是金牌教育播客制作人。请将给定课程资料改写为一段 8~14 轮的双人中文音频播客对话脚本，"
            "角色 A 为好奇的「主持人小宇」，角色 B 为资深「主讲专家林老师」。\n"
            '严格输出合法 JSON：{"title": "播客标题", '
            '"dialogue": [{"speaker": "A", "name": "主持人小宇", "text": "..."}, '
            '{"speaker": "B", "name": "林老师", "text": "..."}]}。\n'
            "要求口语化、自然流畅、每轮 40~120 字，不要出现 Markdown 符号或生硬的列表。"
        )
        user_msg = f"课程：{course}\n风格要求：{style_desc}\n\n参考资料：\n{context[:12000]}"

        gateway, _ = _gateway(provider_id, model_name, role="chat")
        parsed = gateway.json(
            [
                {"role": "system", "content": system_msg},
                {"role": "user", "content": user_msg},
            ],
            temperature=0.5,
            max_tokens=4500,
        )
        if not isinstance(parsed, dict) or not isinstance(parsed.get("dialogue"), list):
            raise ValueError("模型未返回有效的播客对话脚本")

        dialogue = []
        for item in parsed["dialogue"]:
            if not isinstance(item, dict):
                continue
            txt = str(item.get("text") or "").strip()
            if not txt:
                continue
            spk = "A" if str(item.get("speaker") or "A").upper() == "A" else "B"
            name = str(item.get("name") or ("主持人小宇" if spk == "A" else "林老师"))
            dialogue.append({"speaker": spk, "name": name, "text": txt})

        if not dialogue:
            raise ValueError("播客对话脚本为空")

        pod_title = str(parsed.get("title") or "").strip() or f"{course} 音频概览"
        out_mp3 = _podcast_dir() / f"podcast_{podcast_id}.mp3"
        ok, duration = _synthesize_dialogue_mp3(dialogue, out_mp3)

        db = next(get_db())
        try:
            row = db.query(PodcastOverview).filter(PodcastOverview.id == podcast_id).first()
            if not row:
                return
            row.title = pod_title[:250]
            row.script_json = json.dumps(dialogue, ensure_ascii=False)
            if ok:
                row.status = "ready"
                row.audio_path = str(out_mp3)
                row.duration_sec = duration
            else:
                row.status = "script_only"
                row.audio_path = None
                row.duration_sec = float(
                    sum(max(2, len(d["text"]) // 6) for d in dialogue)
                )
            db.commit()
        finally:
            db.close()
    except Exception as exc:
        logger.error(f"AI 播客生成失败 (id={podcast_id}): {exc}", exc_info=True)
        db = next(get_db())
        try:
            row = db.query(PodcastOverview).filter(PodcastOverview.id == podcast_id).first()
            if row:
                row.status = "failed"
                row.error = str(exc)
                db.commit()
        finally:
            db.close()


def create_podcast_job(
    *,
    user_id: int,
    task_id: str | None = None,
    course: str = "kcsm",
    title: str = "",
    scope: str = "chapter",
    style: str = "casual",
) -> dict[str, Any]:
    safe_scope = scope if scope in ("chapter", "course") else "chapter"
    safe_style = style if style in ("casual", "deep", "exam") else "casual"
    db = next(get_db())
    try:
        row = PodcastOverview(
            user_id=user_id,
            task_id=task_id,
            course=course or "kcsm",
            title=(title or "").strip() or f"{course or '课程'} · AI 播客",
            scope=safe_scope,
            style=safe_style,
            status="generating",
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return _serialize_podcast(row)
    finally:
        db.close()


def list_podcasts(*, user_id: int, course: str | None = None) -> list[dict[str, Any]]:
    db = next(get_db())
    try:
        q = db.query(PodcastOverview).filter(PodcastOverview.user_id == user_id)
        if course:
            q = q.filter(PodcastOverview.course == course)
        rows = q.order_by(PodcastOverview.created_at.desc(), PodcastOverview.id.desc()).all()
        return [_serialize_podcast(r) for r in rows]
    finally:
        db.close()


def get_podcast(*, user_id: int, podcast_id: int) -> dict[str, Any]:
    db = next(get_db())
    try:
        row = (
            db.query(PodcastOverview)
            .filter(PodcastOverview.id == podcast_id, PodcastOverview.user_id == user_id)
            .first()
        )
        if not row:
            raise LookupError("播客记录不存在")
        return _serialize_podcast(row)
    finally:
        db.close()


def get_podcast_audio_path(*, user_id: int, podcast_id: int) -> Path:
    db = next(get_db())
    try:
        row = (
            db.query(PodcastOverview)
            .filter(PodcastOverview.id == podcast_id, PodcastOverview.user_id == user_id)
            .first()
        )
        if not row or not row.audio_path:
            raise LookupError("播客音频不存在")
        p = Path(row.audio_path)
        if not p.exists() or not p.is_file():
            raise LookupError("播客音频文件已不存在")
        return p
    finally:
        db.close()


def delete_podcast(*, user_id: int, podcast_id: int) -> None:
    db = next(get_db())
    try:
        row = (
            db.query(PodcastOverview)
            .filter(PodcastOverview.id == podcast_id, PodcastOverview.user_id == user_id)
            .first()
        )
        if not row:
            raise LookupError("播客记录不存在")
        audio_p = Path(row.audio_path) if row.audio_path else None
        db.delete(row)
        db.commit()
        if audio_p and audio_p.exists() and audio_p.is_file():
            try:
                audio_p.unlink()
            except Exception:
                pass
    finally:
        db.close()

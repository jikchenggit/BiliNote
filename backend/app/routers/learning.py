"""AI 智能学习平台路由：跨模态搜索 / 随堂测验 / 错题本 / FSRS 记忆卡片（均强制登录且按 user_id 隔离）。"""
from __future__ import annotations

from typing import Dict, List, Optional

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

from app.services.learning import (
    analytics_service,
    annotation_service,
    flashcard_service,
    graph_service,
    import_service,
    podcast_service,
    presence_service,
    quiz_service,
    roleplay_service,
    search_service,
)
from app.services.wiki.llm import LlmError
from app.utils.auth_deps import require_admin_dep, require_login_dep

router = APIRouter(prefix="/api/learning", tags=["Learning"])


class QuizGenerateReq(BaseModel):
    task_id: Optional[str] = None
    course: str = "kcsm"
    chapter_title: str = ""
    note_context: str = ""
    count: int = Field(default=5, ge=1, le=10)
    difficulty: str = "medium"
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


class QuizSubmitReq(BaseModel):
    answers: Dict[str, str] = Field(default_factory=dict)


class WrongMasteredReq(BaseModel):
    mastered: bool


class FlashcardCreateReq(BaseModel):
    front: str = Field(..., min_length=1)
    back: str = Field(..., min_length=1)
    course: str = "kcsm"
    task_id: Optional[str] = None
    tags: List[str] = Field(default_factory=list)


class FlashcardGenerateReq(BaseModel):
    task_id: Optional[str] = None
    course: str = "kcsm"
    note_context: str = ""
    count: int = Field(default=8, ge=1, le=15)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


class FlashcardReviewReq(BaseModel):
    rating: int = Field(..., ge=1, le=4)


class RoleplayStartReq(BaseModel):
    scenario_key: str = "interviewer"
    custom_persona: str = ""
    task_id: Optional[str] = None
    course: str = "kcsm"
    chapter_title: str = ""
    note_context: str = ""
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


class RoleplayReplyReq(BaseModel):
    message: str = Field(..., min_length=1)
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


class RoleplayEvaluateReq(BaseModel):
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


class AnnotationCreateReq(BaseModel):
    kind: str = "bookmark"
    target_type: str = "video"
    target_ref: str = ""
    task_id: Optional[str] = None
    course: str = "kcsm"
    timestamp_sec: Optional[float] = None
    quote: str = ""
    note: str = ""
    color: str = "amber"


class UrlImportReq(BaseModel):
    url: str = Field(..., min_length=8)
    course: str = "kcsm"
    title: str = ""
    auto_ingest: bool = True
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


class PodcastGenerateReq(BaseModel):
    task_id: Optional[str] = None
    course: str = "kcsm"
    title: str = ""
    scope: str = "chapter"
    style: str = "casual"
    note_context: str = ""
    provider_id: Optional[str] = None
    model_name: Optional[str] = None


class PresenceHeartbeatReq(BaseModel):
    course: str = ""
    chapter: str = ""
    activity: str = "active"


@router.get("/search")
def cross_modal_search(
    q: str = Query(..., min_length=1),
    course: str = Query(default="kcsm"),
    limit: int = Query(default=20, ge=1, le=50),
    user: dict = Depends(require_login_dep),
):
    return search_service.cross_modal_search(
        user_id=int(user["id"]),
        query=q,
        course=course,
        limit=limit,
    )


@router.post("/quiz/generate")
def generate_quiz(
    req: QuizGenerateReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return quiz_service.generate_quiz(
            user_id=int(user["id"]),
            task_id=req.task_id,
            course=req.course,
            chapter_title=req.chapter_title,
            note_context=req.note_context,
            count=req.count,
            difficulty=req.difficulty,
            provider_id=req.provider_id,
            model_name=req.model_name,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except LlmError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.post("/quiz/{session_id}/submit")
def submit_quiz(
    session_id: int,
    req: QuizSubmitReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return quiz_service.submit_quiz(
            user_id=int(user["id"]),
            session_id=session_id,
            answers=req.answers,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.get("/quiz/history")
def list_quiz_history(
    task_id: Optional[str] = Query(default=None),
    course: Optional[str] = Query(default=None),
    limit: int = Query(default=20, ge=1, le=50),
    user: dict = Depends(require_login_dep),
):
    return {
        "items": quiz_service.list_quiz_history(
            user_id=int(user["id"]),
            task_id=task_id,
            course=course,
            limit=limit,
        )
    }


@router.get("/wrongbook")
def list_wrongbook(
    course: Optional[str] = Query(default=None),
    task_id: Optional[str] = Query(default=None),
    include_mastered: bool = Query(default=False),
    user: dict = Depends(require_login_dep),
):
    return {
        "items": quiz_service.list_wrong_questions(
            user_id=int(user["id"]),
            course=course,
            task_id=task_id,
            include_mastered=include_mastered,
        )
    }


@router.patch("/wrongbook/{wrong_id}")
def update_wrong_mastered(
    wrong_id: int,
    req: WrongMasteredReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return quiz_service.set_wrong_mastered(
            user_id=int(user["id"]),
            wrong_id=wrong_id,
            mastered=req.mastered,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.delete("/wrongbook/{wrong_id}")
def delete_wrong_question(
    wrong_id: int,
    user: dict = Depends(require_login_dep),
):
    try:
        quiz_service.delete_wrong_question(
            user_id=int(user["id"]),
            wrong_id=wrong_id,
        )
        return {"deleted": True, "id": wrong_id}
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.post("/wrongbook/{wrong_id}/to-flashcard")
def wrong_to_flashcard(
    wrong_id: int,
    user: dict = Depends(require_login_dep),
):
    try:
        return quiz_service.convert_wrong_to_flashcard(
            user_id=int(user["id"]),
            wrong_id=wrong_id,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.get("/flashcards")
def list_flashcards(
    course: Optional[str] = Query(default=None),
    task_id: Optional[str] = Query(default=None),
    due_only: bool = Query(default=False),
    user: dict = Depends(require_login_dep),
):
    return flashcard_service.list_flashcards(
        user_id=int(user["id"]),
        course=course,
        task_id=task_id,
        due_only=due_only,
    )


@router.post("/flashcards")
def create_flashcard(
    req: FlashcardCreateReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return flashcard_service.create_flashcard(
            user_id=int(user["id"]),
            front=req.front,
            back=req.back,
            course=req.course,
            task_id=req.task_id,
            tags=req.tags,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/flashcards/generate")
def generate_flashcards(
    req: FlashcardGenerateReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return flashcard_service.generate_flashcards(
            user_id=int(user["id"]),
            task_id=req.task_id,
            course=req.course,
            note_context=req.note_context,
            count=req.count,
            provider_id=req.provider_id,
            model_name=req.model_name,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except LlmError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.post("/flashcards/{card_id}/review")
def review_flashcard(
    card_id: int,
    req: FlashcardReviewReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return flashcard_service.review_flashcard(
            user_id=int(user["id"]),
            card_id=card_id,
            rating=req.rating,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.delete("/flashcards/{card_id}")
def delete_flashcard(
    card_id: int,
    user: dict = Depends(require_login_dep),
):
    try:
        flashcard_service.delete_flashcard(
            user_id=int(user["id"]),
            card_id=card_id,
        )
        return {"deleted": True, "id": card_id}
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


# ==================== Phase 4B：学情 / 陪练 / 图谱 / 批注 ====================


@router.get("/analytics/me")
def get_my_analytics(user: dict = Depends(require_login_dep)):
    return analytics_service.get_my_analytics(user_id=int(user["id"]))


@router.get("/analytics/admin")
def get_admin_analytics(_admin: dict = Depends(require_admin_dep)):
    return analytics_service.get_admin_analytics()


@router.get("/roleplay/scenarios")
def list_roleplay_scenarios(_user: dict = Depends(require_login_dep)):
    return {"items": roleplay_service.list_scenarios()}


@router.post("/roleplay/start")
def start_roleplay(
    req: RoleplayStartReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return roleplay_service.start_roleplay(
            user_id=int(user["id"]),
            scenario_key=req.scenario_key,
            custom_persona=req.custom_persona,
            task_id=req.task_id,
            course=req.course,
            chapter_title=req.chapter_title,
            note_context=req.note_context,
            provider_id=req.provider_id,
            model_name=req.model_name,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except LlmError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.post("/roleplay/{session_id}/reply")
def reply_roleplay(
    session_id: int,
    req: RoleplayReplyReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return roleplay_service.reply_roleplay(
            user_id=int(user["id"]),
            session_id=session_id,
            user_message=req.message,
            provider_id=req.provider_id,
            model_name=req.model_name,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except LlmError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.post("/roleplay/{session_id}/evaluate")
def evaluate_roleplay(
    session_id: int,
    req: RoleplayEvaluateReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return roleplay_service.evaluate_roleplay(
            user_id=int(user["id"]),
            session_id=session_id,
            provider_id=req.provider_id,
            model_name=req.model_name,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except LlmError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.get("/roleplay/sessions")
def list_roleplay_sessions(
    course: Optional[str] = Query(default=None),
    limit: int = Query(default=20, ge=1, le=50),
    user: dict = Depends(require_login_dep),
):
    return {
        "items": roleplay_service.list_roleplay_sessions(
            user_id=int(user["id"]),
            course=course,
            limit=limit,
        )
    }


@router.get("/roleplay/sessions/{session_id}")
def get_roleplay_session(
    session_id: int,
    user: dict = Depends(require_login_dep),
):
    try:
        return roleplay_service.get_roleplay_session(
            user_id=int(user["id"]),
            session_id=session_id,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.get("/graph")
def get_knowledge_graph(
    course: str = Query(default="kcsm"),
    user: dict = Depends(require_login_dep),
):
    return graph_service.get_knowledge_graph(
        user_id=int(user["id"]),
        course=course,
    )


@router.get("/annotations")
def list_annotations(
    task_id: Optional[str] = Query(default=None),
    course: Optional[str] = Query(default=None),
    kind: Optional[str] = Query(default=None),
    user: dict = Depends(require_login_dep),
):
    return {
        "items": annotation_service.list_annotations(
            user_id=int(user["id"]),
            task_id=task_id,
            course=course,
            kind=kind,
        )
    }


@router.post("/annotations")
def create_annotation(
    req: AnnotationCreateReq,
    user: dict = Depends(require_login_dep),
):
    try:
        return annotation_service.create_annotation(
            user_id=int(user["id"]),
            kind=req.kind,
            target_type=req.target_type,
            target_ref=req.target_ref,
            task_id=req.task_id,
            course=req.course,
            timestamp_sec=req.timestamp_sec,
            quote=req.quote,
            note=req.note,
            color=req.color,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.delete("/annotations/{annotation_id}")
def delete_annotation(
    annotation_id: int,
    user: dict = Depends(require_login_dep),
):
    try:
        annotation_service.delete_annotation(
            user_id=int(user["id"]),
            annotation_id=annotation_id,
        )
        return {"deleted": True, "id": annotation_id}
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.post("/annotations/{annotation_id}/to-flashcard")
def annotation_to_flashcard(
    annotation_id: int,
    user: dict = Depends(require_login_dep),
):
    try:
        return annotation_service.annotation_to_flashcard(
            user_id=int(user["id"]),
            annotation_id=annotation_id,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


# ==================== Phase 5：多源导入 & AI 播客 ====================


@router.post("/import/url")
def import_url_source(
    req: UrlImportReq,
    _admin: dict = Depends(require_admin_dep),
):
    try:
        return import_service.import_url_to_wiki(
            url=req.url,
            course=req.course,
            title=req.title,
            auto_ingest=req.auto_ingest,
            provider_id=req.provider_id,
            model_name=req.model_name,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/import/audio")
async def import_audio_source(
    file: UploadFile = File(...),
    course: str = Form(default="kcsm"),
    title: str = Form(default=""),
    provider_id: Optional[str] = Form(default=None),
    model_name: Optional[str] = Form(default=None),
    _admin: dict = Depends(require_admin_dep),
):
    content = await file.read()
    try:
        return import_service.import_audio_to_wiki(
            filename=file.filename or "audio.mp3",
            content=content,
            course=course,
            title=title,
            provider_id=provider_id,
            model_name=model_name,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/podcast/generate")
def generate_podcast(
    req: PodcastGenerateReq,
    bg: BackgroundTasks,
    user: dict = Depends(require_login_dep),
):
    job = podcast_service.create_podcast_job(
        user_id=int(user["id"]),
        task_id=req.task_id,
        course=req.course,
        title=req.title,
        scope=req.scope,
        style=req.style,
    )
    bg.add_task(
        podcast_service.generate_podcast_sync,
        podcast_id=job["id"],
        task_id=req.task_id,
        course=req.course,
        scope=req.scope,
        style=req.style,
        note_context=req.note_context,
        provider_id=req.provider_id,
        model_name=req.model_name,
    )
    return job


@router.get("/podcast/list")
def list_podcasts(
    course: Optional[str] = Query(default=None),
    user: dict = Depends(require_login_dep),
):
    return {
        "items": podcast_service.list_podcasts(
            user_id=int(user["id"]),
            course=course,
        )
    }


@router.get("/podcast/{podcast_id}")
def get_podcast_detail(
    podcast_id: int,
    user: dict = Depends(require_login_dep),
):
    try:
        return podcast_service.get_podcast(
            user_id=int(user["id"]),
            podcast_id=podcast_id,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.get("/podcast/{podcast_id}/audio")
def stream_podcast_audio(
    podcast_id: int,
    request: Request,
    token: Optional[str] = Query(default=None),
    authorization: Optional[str] = Header(default=None),
):
    from app.routers.auth_comments import get_current_user
    from app.routers.wiki_ext import _iter_file_range, _parse_byte_range

    auth_hdr = authorization or (f"Bearer {token.strip()}" if token else None)
    user = get_current_user(auth_hdr)
    try:
        audio_path = podcast_service.get_podcast_audio_path(
            user_id=int(user["id"]),
            podcast_id=podcast_id,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc

    file_size = audio_path.stat().st_size
    common_headers = {
        "Accept-Ranges": "bytes",
        "Content-Disposition": f'inline; filename="podcast_{podcast_id}.mp3"',
    }
    range_header = request.headers.get("range")
    if range_header:
        parsed = _parse_byte_range(range_header, file_size)
        if parsed is not None:
            start, end = parsed
            if start < 0 or end < start:
                return Response(
                    status_code=416,
                    headers={**common_headers, "Content-Range": f"bytes */{file_size}"},
                )
            return StreamingResponse(
                _iter_file_range(audio_path, start, end),
                status_code=206,
                media_type="audio/mpeg",
                headers={
                    **common_headers,
                    "Content-Range": f"bytes {start}-{end}/{file_size}",
                    "Content-Length": str(end - start + 1),
                },
            )

    return StreamingResponse(
        _iter_file_range(audio_path, 0, file_size - 1),
        status_code=200,
        media_type="audio/mpeg",
        headers={**common_headers, "Content-Length": str(file_size)},
    )


@router.delete("/podcast/{podcast_id}")
def delete_podcast(
    podcast_id: int,
    user: dict = Depends(require_login_dep),
):
    try:
        podcast_service.delete_podcast(
            user_id=int(user["id"]),
            podcast_id=podcast_id,
        )
        return {"deleted": True, "id": podcast_id}
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc


# ==================== 实时在线状态 ====================


@router.post("/presence/heartbeat")
def presence_heartbeat(
    req: PresenceHeartbeatReq,
    user: dict = Depends(require_login_dep),
):
    return presence_service.record_heartbeat(
        user=user,
        course=req.course,
        chapter=req.chapter,
        activity=req.activity,
    )


@router.post("/presence/offline")
def presence_offline(user: dict = Depends(require_login_dep)):
    presence_service.mark_offline(user_id=int(user["id"]))
    return {"ok": True}


@router.get("/presence/online")
def list_online_users(_admin: dict = Depends(require_admin_dep)):
    return presence_service.list_online_users()

"""AI 随堂测验与错题本服务（按 user_id 隔离，统一走 LlmGateway.json）。"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime
from pathlib import Path
from typing import Any

from app.db.engine import get_db
from app.db.models.learning import Flashcard, QuizSession, WrongQuestion
from app.services.wiki import store as wiki_store
from app.services.wiki.llm_resolver import _gateway


def _normalize_stem_hash(stem: str) -> str:
    norm = "".join((stem or "").strip().lower().split())
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()


def _load_chapter_context(task_id: str | None, course: str, note_context: str) -> str:
    chunks: list[str] = []
    direct_note = (note_context or "").strip()
    if direct_note:
        chunks.append(direct_note[:12000])
    elif task_id:
        try:
            from app.routers import note as note_router

            fp = Path(note_router._note_output_dir()) / f"{task_id}.json"
            if fp.exists():
                data = json.loads(fp.read_text(encoding="utf-8"))
                md = data.get("markdown") or ""
                if isinstance(md, list) and md:
                    last = md[-1]
                    md = last.get("content", "") if isinstance(last, dict) else ""
                if isinstance(md, str) and md.strip():
                    chunks.append(md.strip()[:12000])
        except Exception:
            pass

    # 补充同课程最多 3 篇 Wiki 摘要
    try:
        from app.routers import wiki_ext

        paths = wiki_ext._wiki_paths(course)
        pages = wiki_store.list_all_pages(paths.store)
        wiki_snips: list[str] = []
        for rec in pages[:3]:
            if rec.body:
                wiki_snips.append(f"【Wiki: {rec.title}】\n{rec.body[:1000]}")
        if wiki_snips:
            chunks.append("\n\n".join(wiki_snips))
    except Exception:
        pass

    return "\n\n---\n\n".join(chunks).strip()


def _normalize_questions(raw_items: Any, count: int) -> list[dict[str, Any]]:
    if isinstance(raw_items, dict):
        raw_items = raw_items.get("questions") or raw_items.get("items") or []
    if not isinstance(raw_items, list):
        return []

    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_items):
        if not isinstance(item, dict):
            continue
        stem = str(item.get("stem") or item.get("question") or "").strip()
        if not stem:
            continue
        qtype = str(item.get("type") or "single").strip().lower()
        if qtype not in ("single", "judge", "multiple"):
            qtype = "single"
        raw_opts = item.get("options")
        options = [str(o).strip() for o in raw_opts] if isinstance(raw_opts, list) else []
        if qtype == "judge" and not options:
            options = ["A. 正确", "B. 错误"]
        answer = str(item.get("answer") or "").strip()
        if not answer:
            continue
        explanation = str(item.get("explanation") or "").strip()
        concept = str(item.get("concept") or "").strip()
        qid = str(item.get("id") or f"q{idx + 1}")
        out.append(
            {
                "id": qid,
                "type": qtype,
                "stem": stem,
                "options": options,
                "answer": answer,
                "explanation": explanation,
                "concept": concept,
            }
        )
        if len(out) >= count:
            break
    return out


def _public_questions(questions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            "id": q["id"],
            "type": q["type"],
            "stem": q["stem"],
            "options": q.get("options", []),
            "concept": q.get("concept", ""),
        }
        for q in questions
    ]


def _normalize_answer_tokens(ans: str, qtype: str) -> str:
    val = (ans or "").strip().upper()
    if qtype == "judge":
        if val in ("A", "TRUE", "T", "对", "正确", "√"):
            return "A"
        if val in ("B", "FALSE", "F", "错", "错误", "×"):
            return "B"
    if qtype == "multiple":
        parts = sorted({c for c in val if c.isalnum()})
        return "".join(parts)
    if val and val[0].isalpha() and (len(val) == 1 or val[1] in (".", "、", " ")):
        return val[0]
    return val


def generate_quiz(
    *,
    user_id: int,
    task_id: str | None = None,
    course: str = "kcsm",
    chapter_title: str = "",
    note_context: str = "",
    count: int = 5,
    difficulty: str = "medium",
    provider_id: str | None = None,
    model_name: str | None = None,
) -> dict[str, Any]:
    """根据章节笔记与课程 Wiki 生成随堂测验并落库。"""
    safe_count = max(1, min(10, int(count)))
    safe_diff = difficulty if difficulty in ("easy", "medium", "hard") else "medium"
    context = _load_chapter_context(task_id, course, note_context)
    if not context:
        raise ValueError("当前章节暂无可用笔记或知识库内容，无法生成测验")

    diff_hint = {
        "easy": "偏重基础概念记忆与理解，包含单选（single）与判断（judge）",
        "medium": "兼顾概念理解与实际应用，包含单选（single）与判断（judge）",
        "hard": "注重原理辨析、边界条件与综合应用，可包含单选（single）、判断（judge）和多选（multiple）",
    }[safe_diff]

    system_msg = (
        "你是严谨的课程命题教师。请严格根据提供的课程资料出题，输出合法 JSON 对象："
        '{"questions": [{"id": "q1", "type": "single|judge|multiple", "stem": "题干", '
        '"options": ["A. ...", "B. ...", "C. ...", "D. ..."], '
        '"answer": "A", "explanation": "解析", "concept": "考察知识点"}]}。'
        "注意：单选题 answer 为单个字母（如 A）；判断题 options 固定为 [\"A. 正确\", \"B. 错误\"] 且 answer 为 A 或 B；"
        "多选题 answer 为多个大写字母拼接（如 AC）。不要输出任何 Markdown 代码块以外的多余文字。"
    )
    user_msg = (
        f"课程：{course}\n章节：{chapter_title or '当前章节'}\n"
        f"要求：共生成 {safe_count} 道题，难度为 {safe_diff}（{diff_hint}）。\n\n"
        f"参考学习资料：\n{context}"
    )

    gateway, used_model = _gateway(provider_id, model_name, role="chat")
    parsed = gateway.json(
        [
            {"role": "system", "content": system_msg},
            {"role": "user", "content": user_msg},
        ],
        temperature=0.3,
        max_tokens=4000,
    )
    questions = _normalize_questions(parsed, safe_count)
    if not questions:
        raise ValueError("模型未返回有效题目，请稍后重试")

    db = next(get_db())
    try:
        sess = QuizSession(
            user_id=user_id,
            task_id=task_id,
            course=course or "kcsm",
            chapter_title=chapter_title or "",
            difficulty=safe_diff,
            questions_json=json.dumps(questions, ensure_ascii=False),
            total_count=len(questions),
            status="created",
        )
        db.add(sess)
        db.commit()
        db.refresh(sess)
        return {
            "session_id": sess.id,
            "task_id": sess.task_id,
            "course": sess.course,
            "chapter_title": sess.chapter_title,
            "difficulty": sess.difficulty,
            "model": used_model,
            "total_count": len(questions),
            "questions": _public_questions(questions),
        }
    finally:
        db.close()


def submit_quiz(
    *,
    user_id: int,
    session_id: int,
    answers: dict[str, str],
) -> dict[str, Any]:
    """提交测验答案并自动判分、将错题写入用户错题本。"""
    db = next(get_db())
    try:
        sess = (
            db.query(QuizSession)
            .filter(QuizSession.id == session_id, QuizSession.user_id == user_id)
            .first()
        )
        if not sess:
            raise LookupError("测验会话不存在")

        questions = json.loads(sess.questions_json or "[]")
        results: list[dict[str, Any]] = []
        correct_count = 0

        for q in questions:
            qid = str(q.get("id"))
            qtype = str(q.get("type") or "single")
            expected_raw = str(q.get("answer") or "")
            user_raw = str((answers or {}).get(qid) or "")
            is_correct = (
                _normalize_answer_tokens(user_raw, qtype)
                == _normalize_answer_tokens(expected_raw, qtype)
                and bool(user_raw.strip())
            )
            if is_correct:
                correct_count += 1
            else:
                q_hash = _normalize_stem_hash(str(q.get("stem") or ""))
                existing = (
                    db.query(WrongQuestion)
                    .filter(
                        WrongQuestion.user_id == user_id,
                        WrongQuestion.question_hash == q_hash,
                    )
                    .first()
                )
                if existing:
                    existing.quiz_session_id = sess.id
                    existing.user_answer = user_raw
                    existing.wrong_count = int(existing.wrong_count or 0) + 1
                    existing.mastered = False
                else:
                    wrong = WrongQuestion(
                        user_id=user_id,
                        quiz_session_id=sess.id,
                        task_id=sess.task_id,
                        course=sess.course,
                        chapter_title=sess.chapter_title,
                        question_hash=q_hash,
                        question_type=qtype,
                        stem=str(q.get("stem") or ""),
                        options_json=json.dumps(q.get("options") or [], ensure_ascii=False),
                        correct_answer=expected_raw,
                        user_answer=user_raw,
                        explanation=str(q.get("explanation") or ""),
                        concept=str(q.get("concept") or ""),
                        mastered=False,
                        wrong_count=1,
                    )
                    db.add(wrong)

            results.append(
                {
                    "id": qid,
                    "type": qtype,
                    "stem": q.get("stem", ""),
                    "options": q.get("options", []),
                    "user_answer": user_raw,
                    "correct_answer": expected_raw,
                    "is_correct": is_correct,
                    "explanation": q.get("explanation", ""),
                    "concept": q.get("concept", ""),
                }
            )

        total = len(questions)
        score = int(round((correct_count / total) * 100)) if total > 0 else 0
        sess.answers_json = json.dumps(answers or {}, ensure_ascii=False)
        sess.score = score
        sess.correct_count = correct_count
        sess.total_count = total
        sess.status = "submitted"
        sess.submitted_at = datetime.utcnow()
        db.commit()

        return {
            "session_id": sess.id,
            "score": score,
            "correct_count": correct_count,
            "total_count": total,
            "results": results,
        }
    finally:
        db.close()


def list_quiz_history(
    *,
    user_id: int,
    task_id: str | None = None,
    course: str | None = None,
    limit: int = 20,
) -> list[dict[str, Any]]:
    db = next(get_db())
    try:
        q = db.query(QuizSession).filter(QuizSession.user_id == user_id)
        if task_id:
            q = q.filter(QuizSession.task_id == task_id)
        if course:
            q = q.filter(QuizSession.course == course)
        rows = q.order_by(QuizSession.created_at.desc()).limit(max(1, min(50, limit))).all()
        return [
            {
                "session_id": r.id,
                "task_id": r.task_id,
                "course": r.course,
                "chapter_title": r.chapter_title,
                "difficulty": r.difficulty,
                "score": r.score,
                "correct_count": r.correct_count,
                "total_count": r.total_count,
                "status": r.status,
                "created_at": r.created_at.isoformat() if r.created_at else None,
                "submitted_at": r.submitted_at.isoformat() if r.submitted_at else None,
            }
            for r in rows
        ]
    finally:
        db.close()


def _serialize_wrong(row: WrongQuestion) -> dict[str, Any]:
    return {
        "id": row.id,
        "task_id": row.task_id,
        "course": row.course,
        "chapter_title": row.chapter_title,
        "question_type": row.question_type,
        "stem": row.stem,
        "options": json.loads(row.options_json or "[]"),
        "correct_answer": row.correct_answer,
        "user_answer": row.user_answer,
        "explanation": row.explanation,
        "concept": row.concept,
        "mastered": bool(row.mastered),
        "wrong_count": int(row.wrong_count or 1),
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def list_wrong_questions(
    *,
    user_id: int,
    course: str | None = None,
    task_id: str | None = None,
    include_mastered: bool = False,
) -> list[dict[str, Any]]:
    db = next(get_db())
    try:
        q = db.query(WrongQuestion).filter(WrongQuestion.user_id == user_id)
        if course:
            q = q.filter(WrongQuestion.course == course)
        if task_id:
            q = q.filter(WrongQuestion.task_id == task_id)
        if not include_mastered:
            q = q.filter(WrongQuestion.mastered.is_(False))
        rows = q.order_by(WrongQuestion.updated_at.desc()).all()
        return [_serialize_wrong(r) for r in rows]
    finally:
        db.close()


def set_wrong_mastered(*, user_id: int, wrong_id: int, mastered: bool) -> dict[str, Any]:
    db = next(get_db())
    try:
        row = (
            db.query(WrongQuestion)
            .filter(WrongQuestion.id == wrong_id, WrongQuestion.user_id == user_id)
            .first()
        )
        if not row:
            raise LookupError("错题记录不存在")
        row.mastered = bool(mastered)
        db.commit()
        db.refresh(row)
        return _serialize_wrong(row)
    finally:
        db.close()


def delete_wrong_question(*, user_id: int, wrong_id: int) -> None:
    db = next(get_db())
    try:
        row = (
            db.query(WrongQuestion)
            .filter(WrongQuestion.id == wrong_id, WrongQuestion.user_id == user_id)
            .first()
        )
        if not row:
            raise LookupError("错题记录不存在")
        db.delete(row)
        db.commit()
    finally:
        db.close()


def convert_wrong_to_flashcard(*, user_id: int, wrong_id: int) -> dict[str, Any]:
    """将指定错题一键转换为 FSRS 记忆卡片。"""
    db = next(get_db())
    try:
        row = (
            db.query(WrongQuestion)
            .filter(WrongQuestion.id == wrong_id, WrongQuestion.user_id == user_id)
            .first()
        )
        if not row:
            raise LookupError("错题记录不存在")
        options = json.loads(row.options_json or "[]")
        opt_block = "\n".join(options) if options else ""
        front = f"{row.stem}\n\n{opt_block}".strip() if opt_block else row.stem
        expl = f"\n\n解析：{row.explanation}" if row.explanation else ""
        back = f"正确答案：{row.correct_answer}{expl}"
        tags = [t for t in [row.concept, row.chapter_title] if t]

        now = datetime.utcnow()
        card = Flashcard(
            user_id=user_id,
            task_id=row.task_id,
            course=row.course or "kcsm",
            source_type="quiz_wrong",
            front=front,
            back=back,
            tags_json=json.dumps(tags, ensure_ascii=False),
            due_at=now,
        )
        db.add(card)
        db.commit()
        db.refresh(card)
        return {
            "id": card.id,
            "front": card.front,
            "back": card.back,
            "course": card.course,
            "task_id": card.task_id,
            "tags": tags,
        }
    finally:
        db.close()

"""学情仪表盘与管理员班组大盘统计服务（复用 study_progress / Quiz / WrongQuestion / Flashcard / Roleplay / Annotation）。"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import text

from app.db.engine import get_db
from app.db.models.learning import (
    Flashcard,
    QuizSession,
    RoleplaySession,
    StudyAnnotation,
    WrongQuestion,
)


def _date_str(dt: Any) -> str:
    if dt is None:
        return ""
    if isinstance(dt, datetime):
        return dt.strftime("%Y-%m-%d")
    raw = str(dt).strip()
    return raw[:10] if len(raw) >= 10 else ""


def _calc_streak(active_dates: set[str], today: datetime) -> int:
    streak = 0
    cursor = today
    # 今天未打卡也允许从昨天起算连续天数，但若今天有打卡则含今天
    if _date_str(cursor) not in active_dates:
        cursor = today - timedelta(days=1)
    while _date_str(cursor) in active_dates:
        streak += 1
        cursor = cursor - timedelta(days=1)
    return streak


def get_my_analytics(user_id: int) -> dict[str, Any]:
    now = datetime.utcnow()
    db = next(get_db())
    try:
        # 1) 章节完成数与活跃日期（study_progress 可能尚未建表，容错）
        completed_chapters = 0
        activity_counts: Counter[str] = Counter()
        try:
            rows = db.execute(
                text(
                    "SELECT completed, updated_at FROM study_progress WHERE user_id = :uid"
                ),
                {"uid": user_id},
            ).fetchall()
            for r in rows:
                if r[0]:
                    completed_chapters += 1
                ds = _date_str(r[1])
                if ds:
                    activity_counts[ds] += 1
        except Exception:
            pass

        # 2) 随堂测验
        quizzes = (
            db.query(QuizSession)
            .filter(QuizSession.user_id == user_id, QuizSession.status == "submitted")
            .order_by(QuizSession.submitted_at.asc(), QuizSession.id.asc())
            .all()
        )
        quiz_count = len(quizzes)
        scores = [int(q.score) for q in quizzes if q.score is not None]
        avg_quiz_score = round(sum(scores) / len(scores), 1) if scores else 0.0
        for q in quizzes:
            ds = _date_str(q.submitted_at or q.created_at)
            if ds:
                activity_counts[ds] += 1

        quiz_trend = [
            {
                "date": _date_str(q.submitted_at or q.created_at),
                "chapter_title": q.chapter_title or q.course or "随堂测验",
                "score": int(q.score or 0),
            }
            for q in quizzes[-10:]
        ]

        # 3) 错题本 & 薄弱知识点
        wrongs = (
            db.query(WrongQuestion)
            .filter(WrongQuestion.user_id == user_id, WrongQuestion.mastered.is_(False))
            .all()
        )
        unmastered_wrong_count = len(wrongs)
        concept_counter: Counter[str] = Counter()
        for w in wrongs:
            c_name = (w.concept or "").strip() or (w.chapter_title or "").strip() or "未分类知识点"
            concept_counter[c_name] += int(w.wrong_count or 1)
        weak_concepts = [
            {"concept": name, "wrong_count": cnt}
            for name, cnt in concept_counter.most_common(6)
        ]

        # 4) FSRS 记忆卡片
        cards = db.query(Flashcard).filter(Flashcard.user_id == user_id).all()
        flashcard_total = len(cards)
        flashcard_due = sum(1 for c in cards if (c.due_at or now) <= now)
        flashcard_mastered = sum(
            1 for c in cards if int(c.state or 0) == 2 and float(c.stability or 0.0) >= 3.0
        )
        for c in cards:
            ds = _date_str(c.last_review_at)
            if ds:
                activity_counts[ds] += 1

        # 5) 实战陪练 & 书签批注
        roleplays = (
            db.query(RoleplaySession).filter(RoleplaySession.user_id == user_id).all()
        )
        for rp in roleplays:
            ds = _date_str(rp.updated_at or rp.created_at)
            if ds:
                activity_counts[ds] += 1

        annotations = (
            db.query(StudyAnnotation).filter(StudyAnnotation.user_id == user_id).all()
        )
        for ann in annotations:
            ds = _date_str(ann.created_at)
            if ds:
                activity_counts[ds] += 1

        # 近 30 天热力图
        heatmap: list[dict[str, Any]] = []
        for offset in range(29, -1, -1):
            d = (now - timedelta(days=offset)).strftime("%Y-%m-%d")
            heatmap.append({"date": d, "count": int(activity_counts.get(d, 0))})

        streak_days = _calc_streak(set(activity_counts.keys()), now)

        return {
            "summary": {
                "completed_chapters": completed_chapters,
                "quiz_count": quiz_count,
                "avg_quiz_score": avg_quiz_score,
                "unmastered_wrong_count": unmastered_wrong_count,
                "flashcard_total": flashcard_total,
                "flashcard_due": flashcard_due,
                "flashcard_mastered": flashcard_mastered,
                "roleplay_count": len(roleplays),
                "annotation_count": len(annotations),
                "streak_days": streak_days,
            },
            "heatmap": heatmap,
            "quiz_trend": quiz_trend,
            "weak_concepts": weak_concepts,
        }
    finally:
        db.close()


def get_admin_analytics() -> dict[str, Any]:
    """管理员班组学情大盘：全员进度、测验均分、高频错题排行。"""
    db = next(get_db())
    try:
        users_map: dict[int, dict[str, Any]] = {}
        try:
            user_rows = db.execute(
                text("SELECT id, name, email, role FROM auth_users WHERE enabled = 1")
            ).fetchall()
            for r in user_rows:
                users_map[int(r[0])] = {
                    "user_id": int(r[0]),
                    "name": r[1] or r[2],
                    "email": r[2] or "",
                    "role": r[3] or "student",
                    "completed_chapters": 0,
                    "quiz_count": 0,
                    "avg_score": 0.0,
                    "unmastered_wrong": 0,
                    "flashcard_reps": 0,
                }
        except Exception:
            pass

        total_completed = 0
        try:
            sp_rows = db.execute(
                text("SELECT user_id, completed FROM study_progress WHERE completed = 1")
            ).fetchall()
            for r in sp_rows:
                uid = int(r[0])
                total_completed += 1
                if uid in users_map:
                    users_map[uid]["completed_chapters"] += 1
        except Exception:
            pass

        quizzes = (
            db.query(QuizSession).filter(QuizSession.status == "submitted").all()
        )
        scores_by_user: dict[int, list[int]] = defaultdict(list)
        all_scores: list[int] = []
        for q in quizzes:
            if q.score is not None:
                s_val = int(q.score)
                scores_by_user[int(q.user_id)].append(s_val)
                all_scores.append(s_val)
        for uid, s_list in scores_by_user.items():
            if uid in users_map:
                users_map[uid]["quiz_count"] = len(s_list)
                users_map[uid]["avg_score"] = round(sum(s_list) / len(s_list), 1)

        wrongs = db.query(WrongQuestion).filter(WrongQuestion.mastered.is_(False)).all()
        concept_counts: Counter[str] = Counter()
        concept_users: dict[str, set[int]] = defaultdict(set)
        for w in wrongs:
            uid = int(w.user_id)
            if uid in users_map:
                users_map[uid]["unmastered_wrong"] += 1
            c_name = (w.concept or "").strip() or (w.chapter_title or "").strip() or "未分类知识点"
            concept_counts[c_name] += int(w.wrong_count or 1)
            concept_users[c_name].add(uid)

        cards = db.query(Flashcard).all()
        for c in cards:
            uid = int(c.user_id)
            if uid in users_map:
                users_map[uid]["flashcard_reps"] += int(c.reps or 0)

        learners = sorted(
            users_map.values(),
            key=lambda x: (x["completed_chapters"], x["quiz_count"], x["flashcard_reps"]),
            reverse=True,
        )
        active_learners = sum(
            1
            for item in learners
            if item["completed_chapters"] > 0
            or item["quiz_count"] > 0
            or item["flashcard_reps"] > 0
        )

        top_weak_concepts = [
            {
                "concept": name,
                "wrong_count": cnt,
                "affected_users": len(concept_users[name]),
            }
            for name, cnt in concept_counts.most_common(10)
        ]

        return {
            "overview": {
                "total_learners": len(learners),
                "active_learners": active_learners,
                "total_completed_chapters": total_completed,
                "total_quizzes": len(quizzes),
                "avg_quiz_score": round(sum(all_scores) / len(all_scores), 1) if all_scores else 0.0,
                "total_wrong_unmastered": len(wrongs),
                "total_flashcards": len(cards),
            },
            "top_weak_concepts": top_weak_concepts,
            "learners": learners,
        }
    finally:
        db.close()

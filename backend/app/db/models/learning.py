from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    Float,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)

from app.db.engine import Base


class QuizSession(Base):
    """AI 随堂测验会话记录（按用户隔离）。"""

    __tablename__ = "learning_quiz_sessions"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, nullable=False, index=True)
    task_id = Column(String(96), nullable=True, index=True)
    course = Column(String(128), nullable=False, default="kcsm")
    chapter_title = Column(String(256), nullable=False, default="")
    difficulty = Column(String(16), nullable=False, default="medium")
    questions_json = Column(Text, nullable=False, default="[]")
    answers_json = Column(Text, nullable=True)
    score = Column(Integer, nullable=True)
    correct_count = Column(Integer, nullable=False, default=0)
    total_count = Column(Integer, nullable=False, default=0)
    status = Column(String(16), nullable=False, default="created")
    created_at = Column(DateTime, server_default=func.now())
    submitted_at = Column(DateTime, nullable=True)


class WrongQuestion(Base):
    """随堂测验错题本（按 user_id + question_hash 唯一去重）。"""

    __tablename__ = "learning_wrong_questions"
    __table_args__ = (
        UniqueConstraint("user_id", "question_hash", name="uq_wrong_user_qhash"),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, nullable=False, index=True)
    quiz_session_id = Column(Integer, nullable=True, index=True)
    task_id = Column(String(96), nullable=True, index=True)
    course = Column(String(128), nullable=False, default="kcsm")
    chapter_title = Column(String(256), nullable=False, default="")
    question_hash = Column(String(64), nullable=False, index=True)
    question_type = Column(String(16), nullable=False, default="single")
    stem = Column(Text, nullable=False)
    options_json = Column(Text, nullable=False, default="[]")
    correct_answer = Column(Text, nullable=False)
    user_answer = Column(Text, nullable=False, default="")
    explanation = Column(Text, nullable=False, default="")
    concept = Column(String(256), nullable=False, default="")
    mastered = Column(Boolean, nullable=False, default=False)
    wrong_count = Column(Integer, nullable=False, default=1)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())


class Flashcard(Base):
    """FSRS v4.5 间隔重复记忆卡片（按用户隔离）。"""

    __tablename__ = "learning_flashcards"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, nullable=False, index=True)
    task_id = Column(String(96), nullable=True, index=True)
    course = Column(String(128), nullable=False, default="kcsm")
    source_type = Column(String(32), nullable=False, default="manual")
    front = Column(Text, nullable=False)
    back = Column(Text, nullable=False)
    tags_json = Column(Text, nullable=False, default="[]")

    # FSRS v4.5 状态字段
    state = Column(Integer, nullable=False, default=0)
    stability = Column(Float, nullable=False, default=0.0)
    difficulty = Column(Float, nullable=False, default=0.0)
    elapsed_days = Column(Float, nullable=False, default=0.0)
    scheduled_days = Column(Float, nullable=False, default=0.0)
    reps = Column(Integer, nullable=False, default=0)
    lapses = Column(Integer, nullable=False, default=0)
    due_at = Column(DateTime, nullable=False, index=True)
    last_review_at = Column(DateTime, nullable=True)

    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())


class RoleplaySession(Base):
    """AI 场景模拟陪练会话（按 user_id 隔离）。"""

    __tablename__ = "learning_roleplay_sessions"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, nullable=False, index=True)
    task_id = Column(String(96), nullable=True, index=True)
    course = Column(String(128), nullable=False, default="kcsm")
    chapter_title = Column(String(256), nullable=False, default="")
    scenario_key = Column(String(32), nullable=False, default="interviewer")
    persona_name = Column(String(128), nullable=False, default="")
    persona_prompt = Column(Text, nullable=False, default="")
    messages_json = Column(Text, nullable=False, default="[]")
    status = Column(String(16), nullable=False, default="active")
    score = Column(Integer, nullable=True)
    evaluation_json = Column(Text, nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())


class StudyAnnotation(Base):
    """视频时间轴书签与笔记/Wiki 划词批注（按 user_id 隔离）。"""

    __tablename__ = "learning_annotations"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, nullable=False, index=True)
    task_id = Column(String(96), nullable=True, index=True)
    course = Column(String(128), nullable=False, default="kcsm")
    kind = Column(String(16), nullable=False, default="bookmark")  # bookmark | highlight
    target_type = Column(String(16), nullable=False, default="video")  # video | note | wiki
    target_ref = Column(String(256), nullable=False, default="")
    timestamp_sec = Column(Float, nullable=True)
    quote = Column(Text, nullable=False, default="")
    note = Column(Text, nullable=False, default="")
    color = Column(String(16), nullable=False, default="amber")
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())


class PodcastOverview(Base):
    """AI 播客 / 音频概览（按 user_id 隔离）。"""

    __tablename__ = "learning_podcasts"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, nullable=False, index=True)
    task_id = Column(String(96), nullable=True, index=True)
    course = Column(String(128), nullable=False, default="kcsm")
    title = Column(String(256), nullable=False, default="")
    scope = Column(String(16), nullable=False, default="chapter")  # chapter | course
    style = Column(String(16), nullable=False, default="casual")  # casual | deep | exam
    script_json = Column(Text, nullable=False, default="[]")
    audio_path = Column(String(512), nullable=True)
    duration_sec = Column(Float, nullable=False, default=0.0)
    status = Column(String(16), nullable=False, default="generating")  # generating | ready | script_only | failed
    error = Column(Text, nullable=False, default="")
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

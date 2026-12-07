from app.db.models.models import Model
from app.db.models.providers import Provider
from app.db.models.video_tasks import VideoTask
from app.db.models.chat_feedback import ChatFeedback  # noqa: F401 - 供 Base.metadata 建表
from app.db.models.learning import (  # noqa: F401 - 供 Base.metadata 建表
    Flashcard,
    PodcastOverview,
    QuizSession,
    RoleplaySession,
    StudyAnnotation,
    WrongQuestion,
)
from app.db.engine import get_engine, Base

from app.utils.logger import get_logger

logger = get_logger(__name__)


def _migrate_video_tasks(engine) -> None:
    """给已存在的 video_tasks 表补齐新列（display_name / pdf_filename / updated_at）。

    create_all 不会对已存在的表做 ALTER，SQLite 又无 alembic，
    所以这里手动按需补列，保证老库升级后不漏字段。
    """
    if engine.dialect.name != "sqlite":
        return
    try:
        with engine.connect() as conn:
            cols = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(video_tasks)")}
            migrations = [
                ("display_name", "ALTER TABLE video_tasks ADD COLUMN display_name VARCHAR"),
                ("pdf_filename", "ALTER TABLE video_tasks ADD COLUMN pdf_filename VARCHAR"),
                ("updated_at", "ALTER TABLE video_tasks ADD COLUMN updated_at DATETIME"),
            ]
            for col, sql in migrations:
                if col not in cols:
                    conn.exec_driver_sql(sql)
                    logger.info(f"video_tasks 已补列: {col}")
            conn.commit()
    except Exception as e:
        # 表不存在（首次建表）等场景直接忽略，交给 create_all
        logger.warning(f"video_tasks 补列跳过: {e}")


def init_db():
    engine = get_engine()

    _migrate_video_tasks(engine)
    Base.metadata.create_all(bind=engine)

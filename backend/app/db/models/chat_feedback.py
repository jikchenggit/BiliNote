from sqlalchemy import (
    Column,
    DateTime,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)

from app.db.engine import Base


class ChatFeedback(Base):
    """
    AI 对话回答的点赞/点踩记录。

    `message_id` 是前端生成的稳定消息 id（不是数据库主键），
    同一个用户对同一条消息只保留一条记录，重复提交走 upsert。

    冗余存一份 `question` / `answer`，方便后台按反馈回溯问答质量，
    不必再去浏览器存储里捞。
    """

    __tablename__ = "chat_feedback"
    __table_args__ = (
        UniqueConstraint("user_id", "message_id", name="uq_chat_feedback_user_message"),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(Integer, nullable=False, index=True)
    message_id = Column(String(96), nullable=False, index=True)
    session_id = Column(String(96), nullable=True, index=True)
    task_id = Column(String(96), nullable=True, index=True)
    course = Column(String(128), nullable=True)
    rating = Column(String(8), nullable=False)  # up | down
    question = Column(Text, nullable=True)
    answer = Column(Text, nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

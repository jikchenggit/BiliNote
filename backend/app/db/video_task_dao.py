from app.db.models.video_tasks import VideoTask
from app.db.engine import get_db
from app.utils.logger import get_logger

logger = get_logger(__name__)


# 插入任务
def insert_video_task(video_id: str, platform: str, task_id: str):
    db = next(get_db())
    try:
        task = VideoTask(video_id=video_id, platform=platform, task_id=task_id)
        db.add(task)
        db.commit()
        db.refresh(task)
        logger.info(f"Video task inserted successfully. video_id: {video_id}, platform: {platform}, task_id: {task_id}")
    except Exception as e:
        logger.error(f"Failed to insert video task: {e}")
    finally:
        db.close()


# 查询任务（最新一条）
def get_task_by_video(video_id: str, platform: str):
    db = next(get_db())
    try:
        task = (
            db.query(VideoTask)
            .filter_by(video_id=video_id, platform=platform)
            .order_by(VideoTask.created_at.desc())
            .first()
        )
        if task:
            logger.info(f"Task found for video_id: {video_id} and platform: {platform}")
            return task.task_id
        else:
            logger.info(f"No task found for video_id: {video_id} and platform: {platform}")
            return None
    except Exception as e:
        logger.error(f"Failed to get task by video: {e}")
    finally:
        db.close()


# 按 task_id 查询记录
def get_task_by_task_id(task_id: str):
    db = next(get_db())
    try:
        task = db.query(VideoTask).filter_by(task_id=task_id).first()
        if not task:
            return None
        return {
            "id": task.id,
            "video_id": task.video_id,
            "platform": task.platform,
            "task_id": task.task_id,
            "display_name": task.display_name,
            "pdf_filename": task.pdf_filename,
        }
    except Exception as e:
        logger.error(f"Failed to get task by task_id: {e}")
        return None
    finally:
        db.close()


# 更新显示名
def update_display_name(task_id: str, display_name: str):
    db = next(get_db())
    try:
        task = db.query(VideoTask).filter_by(task_id=task_id).first()
        if not task:
            return False
        task.display_name = display_name
        db.commit()
        logger.info(f"Display name updated for task_id: {task_id} -> {display_name}")
        return True
    except Exception as e:
        logger.error(f"Failed to update display name: {e}")
        return False
    finally:
        db.close()


# 绑定/更新 PDF 课件文件名
def update_pdf_filename(task_id: str, pdf_filename: str):
    db = next(get_db())
    try:
        task = db.query(VideoTask).filter_by(task_id=task_id).first()
        if not task:
            return False
        task.pdf_filename = pdf_filename
        db.commit()
        logger.info(f"PDF bound for task_id: {task_id} -> {pdf_filename}")
        return True
    except Exception as e:
        logger.error(f"Failed to update pdf filename: {e}")
        return False
    finally:
        db.close()


# 删除任务
def delete_task_by_video(video_id: str, platform: str):
    db = next(get_db())
    try:
        tasks = (
            db.query(VideoTask)
            .filter_by(video_id=video_id, platform=platform)
            .all()
        )
        for task in tasks:
            db.delete(task)
        db.commit()
        logger.info(f"Task(s) deleted for video_id: {video_id} and platform: {platform}")
    except Exception as e:
        logger.error(f"Failed to delete task by video: {e}")
    finally:
        db.close()


# 按 task_id 删除记录（返回被删记录的 video_id，供删除磁盘文件用）
def delete_task_by_task_id(task_id: str):
    db = next(get_db())
    try:
        task = db.query(VideoTask).filter_by(task_id=task_id).first()
        if not task:
            return None
        info = {
            "video_id": task.video_id,
            "platform": task.platform,
            "pdf_filename": task.pdf_filename,
        }
        db.delete(task)
        db.commit()
        logger.info(f"Task deleted by task_id: {task_id}")
        return info
    except Exception as e:
        logger.error(f"Failed to delete task by task_id: {e}")
        return None
    finally:
        db.close()
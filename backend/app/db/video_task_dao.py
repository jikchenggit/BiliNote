from app.db.models.video_tasks import VideoTask
from app.db.engine import get_db
from app.utils.logger import get_logger

logger = get_logger(__name__)


# 插入任务（幂等：task_id 已有占位行时补齐 video_id/platform）
def insert_video_task(video_id: str, platform: str, task_id: str):
    db = next(get_db())
    try:
        task = db.query(VideoTask).filter_by(task_id=task_id).first()
        if task:
            # 章节还在生成时就先绑了课件，update_pdf_filename 会建占位行；
            # task_id 有唯一约束，这里必须改成补齐而不是再插一条。
            task.video_id = video_id or task.video_id
            task.platform = platform or task.platform
            db.commit()
            logger.info(
                f"Video task updated. video_id: {video_id}, platform: {platform}, task_id: {task_id}"
            )
            return
        task = VideoTask(video_id=video_id, platform=platform, task_id=task_id)
        db.add(task)
        db.commit()
        db.refresh(task)
        logger.info(f"Video task inserted successfully. video_id: {video_id}, platform: {platform}, task_id: {task_id}")
    except Exception as e:
        db.rollback()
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
        db.rollback()
        logger.error(f"Failed to update display name: {e}")
        return False
    finally:
        db.close()


# 绑定/更新 PDF 课件文件名（任务尚未落库时先建占位行）
def update_pdf_filename(task_id: str, pdf_filename: str):
    db = next(get_db())
    try:
        task = db.query(VideoTask).filter_by(task_id=task_id).first()
        if not task:
            # video_tasks 的行要等笔记生成成功（SUCCESS）才写入。
            # 批量生成时前端会立刻调 batch-bind，那时行还不存在——
            # 老实现直接 return False，绑定就静默丢了。
            # 这里建占位行占住 task_id，之后 insert_video_task 会补齐
            # video_id / platform（见上面的幂等逻辑）。
            task = VideoTask(video_id="", platform="pending", task_id=task_id)
            db.add(task)
        task.pdf_filename = pdf_filename
        db.commit()
        logger.info(f"PDF bound for task_id: {task_id} -> {pdf_filename}")
        return True
    except Exception as e:
        db.rollback()
        logger.error(f"Failed to update pdf filename: {e}")
        return False
    finally:
        db.close()


# 解绑 PDF 课件（保留任务记录）
def clear_pdf_filename(task_id: str):
    db = next(get_db())
    try:
        task = db.query(VideoTask).filter_by(task_id=task_id).first()
        if not task:
            return False
        task.pdf_filename = None
        db.commit()
        logger.info(f"PDF unbound for task_id: {task_id}")
        return True
    except Exception as e:
        db.rollback()
        logger.error(f"Failed to clear pdf filename: {e}")
        return False
    finally:
        db.close()


# 列出全部 PDF 绑定关系（task_id -> pdf_filename），供前端一次性水合
def list_pdf_bindings():
    db = next(get_db())
    try:
        rows = (
            db.query(VideoTask)
            .filter(VideoTask.pdf_filename.isnot(None))
            .all()
        )
        return {
            row.task_id: row.pdf_filename
            for row in rows
            if row.task_id and row.pdf_filename
        }
    except Exception as e:
        logger.error(f"Failed to list pdf bindings: {e}")
        return {}
    finally:
        db.close()


# 按改名映射批量改写 PDF 绑定文件名（课程库全局合并迁移用，幂等）
def remap_pdf_filenames(mapping: dict):
    if not mapping:
        return 0
    db = next(get_db())
    try:
        rows = (
            db.query(VideoTask)
            .filter(VideoTask.pdf_filename.in_(list(mapping.keys())))
            .all()
        )
        changed = 0
        for row in rows:
            new_name = mapping.get(row.pdf_filename)
            if new_name and new_name != row.pdf_filename:
                row.pdf_filename = new_name
                changed += 1
        if changed:
            db.commit()
        logger.info(f"PDF bindings remapped: {changed} rows")
        return changed
    except Exception as e:
        db.rollback()
        logger.error(f"Failed to remap pdf filenames: {e}")
        return 0
    finally:
        db.close()


# 已落库的全部 task_id（含未绑定课件的），前端用它区分「从没绑过」和「主动解绑」
def list_known_task_ids():
    db = next(get_db())
    try:
        rows = db.query(VideoTask.task_id).all()
        return [row[0] for row in rows if row[0]]
    except Exception as e:
        logger.error(f"Failed to list known task ids: {e}")
        return []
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
        db.rollback()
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
        db.rollback()
        logger.error(f"Failed to delete task by task_id: {e}")
        return None
    finally:
        db.close()
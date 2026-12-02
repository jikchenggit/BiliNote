"""统一后台任务进度中心路由。"""
from fastapi import APIRouter, Depends

from app.services import task_center
from app.utils.auth_deps import require_admin_dep, require_login_dep

router = APIRouter(prefix="/api/tasks", tags=["Task-Center"])


@router.get("/center")
def get_task_center(_user: dict = Depends(require_login_dep)):
    """聚合返回全部视频笔记、Wiki 摄入、知识库及系统备份任务进度。"""
    return task_center.list_jobs()


@router.post("/center/{job_id}/dismiss")
def dismiss_task_center_job(job_id: str, _user: dict = Depends(require_admin_dep)):
    """从任务中心列表中隐藏已结束/已取消的任务。"""
    task_center.dismiss_job(job_id)
    return {"dismissed": True, "job_id": job_id}

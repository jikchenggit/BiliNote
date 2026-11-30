import threading
from typing import Callable, Iterable, Optional


class TaskControlManager:
    """线程安全的视频笔记任务暂停/恢复控制器（支持单任务与一键全局暂停/恢复）。"""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._paused_tasks: set[str] = set()
        self._resumed_override: set[str] = set()
        self._pause_all: bool = False

    def is_paused(self, task_id: str) -> bool:
        with self._cond:
            if task_id in self._resumed_override:
                return False
            return self._pause_all or (task_id in self._paused_tasks)

    def pause_task(self, task_id: str) -> None:
        with self._cond:
            self._resumed_override.discard(task_id)
            self._paused_tasks.add(task_id)
            self._cond.notify_all()

    def resume_task(self, task_id: str) -> None:
        with self._cond:
            self._paused_tasks.discard(task_id)
            if self._pause_all:
                self._resumed_override.add(task_id)
            self._cond.notify_all()

    def pause_all(self, task_ids: Optional[Iterable[str]] = None) -> None:
        with self._cond:
            self._pause_all = True
            self._resumed_override.clear()
            if task_ids:
                for tid in task_ids:
                    if tid:
                        self._paused_tasks.add(tid)
            self._cond.notify_all()

    def resume_all(self) -> None:
        with self._cond:
            self._pause_all = False
            self._paused_tasks.clear()
            self._resumed_override.clear()
            self._cond.notify_all()

    def clear_task(self, task_id: str) -> None:
        with self._cond:
            self._paused_tasks.discard(task_id)
            self._resumed_override.discard(task_id)

    def wait_if_paused(
        self,
        task_id: str,
        on_pause: Optional[Callable[[], None]] = None,
        on_resume: Optional[Callable[[], None]] = None,
    ) -> None:
        was_paused = False
        with self._cond:
            while (task_id not in self._resumed_override) and (
                self._pause_all or task_id in self._paused_tasks
            ):
                if not was_paused:
                    was_paused = True
                    if on_pause:
                        on_pause()
                self._cond.wait(timeout=1.0)
        if was_paused and on_resume:
            on_resume()


task_control = TaskControlManager()


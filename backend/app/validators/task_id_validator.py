"""task_id 合法性校验：task_id 会拼进 note_results/{task_id}.status.json 等
磁盘路径，必须拒绝 `../`、绝对路径与分隔符，防止路径穿越读写任意文件。
只允许字母/数字/下划线/连字符（uuid4 与浏览器插件生成的 ID 均满足）。
"""
import re

from fastapi import HTTPException

_TASK_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,64}")


def is_valid_task_id(task_id: str) -> bool:
    return isinstance(task_id, str) and _TASK_ID_PATTERN.fullmatch(task_id) is not None


def validate_task_id_field(value):
    """pydantic field_validator 用：None 透传（可选字段），非法值抛 ValueError。

    空字符串视为「未传」（前端新建任务时习惯传 ''），归一成 None，
    路由层 `if data.task_id:` 会据此走新建 uuid 分支；非空非法值仍拒绝。
    """
    if value is None:
        return value
    if isinstance(value, str) and not value.strip():
        return None
    if not is_valid_task_id(value):
        raise ValueError("task_id 只能包含字母、数字、下划线、连字符（1-64 位）")
    return value


def ensure_task_id(task_id: str) -> str:
    """路径参数 / Form 参数用：非法值直接 400。"""
    if not is_valid_task_id(task_id):
        raise HTTPException(status_code=400, detail="非法 task_id")
    return task_id

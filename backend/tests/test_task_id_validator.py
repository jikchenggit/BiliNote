"""task_id 校验回归：空串视为未传（前端新建任务习惯），非法值仍拒绝（防路径穿越）。"""
import pytest
from pydantic import ValidationError

from app.routers.note import VideoRequest
from app.validators.task_id_validator import validate_task_id_field


def _req(**kw):
    base = dict(
        video_url="uploads/a.mp4",
        platform="local",
        quality="medium",
        model_name="m",
        provider_id="p",
    )
    base.update(kw)
    return VideoRequest(**base)


def test_empty_task_id_normalized_to_none():
    assert validate_task_id_field("") is None
    assert validate_task_id_field("   ") is None
    assert validate_task_id_field(None) is None


def test_valid_task_id_passthrough():
    assert validate_task_id_field("abc-123_X") == "abc-123_X"


@pytest.mark.parametrize("bad", ["../evil", "a/b", "x" * 65, "带中文", "a b"])
def test_invalid_task_id_rejected(bad):
    with pytest.raises(ValueError):
        validate_task_id_field(bad)


def test_video_request_accepts_empty_task_id():
    """「生成课程」编排曾固定传 task_id=''，导致 422；现在应归一成新建任务。"""
    assert _req(task_id="").task_id is None
    assert _req().task_id is None


def test_video_request_rejects_path_traversal_task_id():
    with pytest.raises(ValidationError):
        _req(task_id="../evil")
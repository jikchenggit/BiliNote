"""
两个线上崩溃的回归测试。

1. `resolve_llm` 同时面对 ORM 供应商与 dict 模型：
   `get_enabled_providers()` 返回 SQLAlchemy 对象，而 `get_all_models()` 返回 dict。
   之前统一按对象取 `.provider_id`，抛
   `'dict' object has no attribute 'provider_id'`。

2. `/task_status/{task_id}` 读到半截状态文件：
   状态写入不是原子的 + 失败时把纯文本写进 json 文件，轮询接口直接
   `JSONDecodeError: Expecting value: line 1 column 1`。
"""
from __future__ import annotations

import json
import os

import pytest

from app.routers import wiki_ext


# ── 1. resolve_llm 兼容 dict / ORM ─────────────────────────────────────────

class _FakeProvider:
    """模拟 SQLAlchemy 的 Provider 行。"""

    id = "prov-1"
    name = "DeepSeek"
    api_key = "sk-test"
    base_url = "https://api.example.com/v1"


@pytest.fixture()
def stub_llm(monkeypatch):
    monkeypatch.setattr(wiki_ext, "_roles_mgr", type("R", (), {"get_roles": staticmethod(lambda: {})})())
    monkeypatch.setattr(wiki_ext, "get_provider_by_id", lambda _id: _FakeProvider())
    monkeypatch.setattr(wiki_ext, "get_enabled_providers", lambda: [_FakeProvider()])
    yield


def test_resolve_llm_reads_model_from_dict(stub_llm, monkeypatch):
    """模型是 dict 时也能取到 provider_id / model_name。"""
    monkeypatch.setattr(
        wiki_ext,
        "get_all_models",
        lambda: [
            {"id": 1, "provider_id": "other", "model_name": "other-model"},
            {"id": 2, "provider_id": "prov-1", "model_name": "deepseek-flash"},
        ],
    )

    client, model = wiki_ext.resolve_llm(role="compile")
    assert model == "deepseek-flash"
    assert str(client.base_url).startswith("https://api.example.com/v1")


def test_resolve_llm_falls_back_to_first_model(stub_llm, monkeypatch):
    monkeypatch.setattr(
        wiki_ext,
        "get_all_models",
        lambda: [{"id": 1, "provider_id": "nobody", "model_name": "fallback-model"}],
    )
    _client, model = wiki_ext.resolve_llm(role="chat")
    assert model == "fallback-model"


def test_resolve_llm_prefers_explicit_model(stub_llm, monkeypatch):
    monkeypatch.setattr(wiki_ext, "get_all_models", lambda: [])
    _client, model = wiki_ext.resolve_llm(model_name="explicit-model", role="chat")
    assert model == "explicit-model"


def test_resolve_llm_raises_when_no_models(stub_llm, monkeypatch):
    from fastapi import HTTPException

    monkeypatch.setattr(wiki_ext, "get_all_models", lambda: [])
    with pytest.raises(HTTPException) as exc:
        wiki_ext.resolve_llm(role="compile")
    assert "未配置模型" in str(exc.value.detail)


def test_resolve_llm_falls_back_when_role_model_stale(stub_llm, monkeypatch):
    """角色分工记的模型已被用户从启用列表删除 → 回退到该供应商首个启用模型，
    保证「AI 模型设置」换模型后 Wiki 摄入跟随，而不是盲用失效模型。"""
    monkeypatch.setattr(
        wiki_ext,
        "_roles_mgr",
        type("R", (), {"get_roles": staticmethod(lambda: {
            "compile": {"provider_id": "prov-1", "model_name": "old-removed-model"},
        })})(),
    )
    monkeypatch.setattr(
        wiki_ext,
        "get_all_models",
        lambda: [{"id": 9, "provider_id": "prov-1", "model_name": "new-enabled-model"}],
    )
    _client, model = wiki_ext.resolve_llm(role="compile")
    assert model == "new-enabled-model"


def test_resolve_llm_honors_valid_role_model(stub_llm, monkeypatch):
    """角色分工的模型仍在启用列表里 → 优先用角色配置，不被列表顺序覆盖。"""
    monkeypatch.setattr(
        wiki_ext,
        "_roles_mgr",
        type("R", (), {"get_roles": staticmethod(lambda: {
            "compile": {"provider_id": "prov-1", "model_name": "role-picked"},
        })})(),
    )
    monkeypatch.setattr(
        wiki_ext,
        "get_all_models",
        lambda: [
            {"id": 1, "provider_id": "prov-1", "model_name": "first-in-list"},
            {"id": 2, "provider_id": "prov-1", "model_name": "role-picked"},
        ],
    )
    _client, model = wiki_ext.resolve_llm(role="compile")
    assert model == "role-picked"


def test_resolve_llm_model_override_priority(stub_llm, monkeypatch):
    """问答面板显式选模型（model_override=True）时请求模型优先于 ai_roles；
    默认 False 时角色分工仍优先，摄入/巡检不受影响。"""
    monkeypatch.setattr(
        wiki_ext,
        "_roles_mgr",
        type("R", (), {"get_roles": staticmethod(lambda: {
            "chat": {"provider_id": "prov-1", "model_name": "role-picked"},
        })})(),
    )
    monkeypatch.setattr(
        wiki_ext,
        "get_all_models",
        lambda: [
            {"id": 1, "provider_id": "prov-1", "model_name": "role-picked"},
            {"id": 2, "provider_id": "prov-1", "model_name": "user-picked"},
        ],
    )
    # 默认：角色分工优先，请求模型被忽略
    _client, model = wiki_ext.resolve_llm(model_name="user-picked", role="chat")
    assert model == "role-picked"
    # 显式覆盖：请求模型优先
    _client, model = wiki_ext.resolve_llm(
        model_name="user-picked", role="chat", model_override=True
    )
    assert model == "user-picked"
    # 覆盖模式下未指定模型 → 回退角色分工
    _client, model = wiki_ext.resolve_llm(role="chat", model_override=True)
    assert model == "role-picked"


# ── 2. 状态文件：原子写 + 容错读 ────────────────────────────────────────────

@pytest.fixture()
def note_status(tmp_path, monkeypatch):
    from app.routers import note as note_router

    monkeypatch.setattr(note_router, "NOTE_OUTPUT_DIR", tmp_path)
    return note_router, tmp_path


def test_status_endpoint_survives_corrupt_file(note_status):
    note_router, tmp_path = note_status
    task_id = "t-corrupt"
    (tmp_path / f"{task_id}.status.json").write_text("", encoding="utf-8")

    client = _test_client(note_router)
    res = client.get(f"/api/task_status/{task_id}")
    assert res.status_code == 200
    body = res.json()
    assert body["code"] == 0
    assert body["data"]["status"] == "PENDING"


def test_status_endpoint_survives_legacy_text_garbage(note_status):
    """历史版本失败时会把 'Error writing status: ...' 写进 json 文件。"""
    note_router, tmp_path = note_status
    task_id = "t-garbage"
    (tmp_path / f"{task_id}.status.json").write_text(
        "Error writing status: boom", encoding="utf-8"
    )
    client = _test_client(note_router)
    res = client.get(f"/api/task_status/{task_id}")
    assert res.status_code == 200
    assert res.json()["data"]["status"] == "PENDING"


def test_atomic_write_leaves_no_tmp_and_valid_json(note_status):
    note_router, tmp_path = note_status
    target = str(tmp_path / "t-1.status.json")

    note_router._atomic_write_json(target, {"status": "PENDING", "message": "ok"})

    assert json.loads(open(target, encoding="utf-8").read())["status"] == "PENDING"
    leftovers = [p for p in os.listdir(tmp_path) if p.endswith(".tmp")]
    assert leftovers == []


def test_concurrent_writes_do_not_corrupt(note_status):
    """多个线程同时写同一任务状态，最终文件始终是合法 JSON。"""
    import threading

    note_router, tmp_path = note_status
    target = str(tmp_path / "t-race.status.json")
    errors: list[Exception] = []

    def writer(i: int) -> None:
        try:
            for _ in range(20):
                note_router._atomic_write_json(target, {"status": "RUNNING", "n": i})
        except Exception as exc:  # pragma: no cover - 失败才收集
            errors.append(exc)

    threads = [threading.Thread(target=writer, args=(i,)) for i in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert errors == []
    payload = json.loads(open(target, encoding="utf-8").read())
    assert payload["status"] == "RUNNING"
    assert [p for p in os.listdir(tmp_path) if p.endswith(".tmp")] == []


def _test_client(note_router):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(note_router.router, prefix="/api")
    return TestClient(app)


# ── 3. 失败消息不被通用文案覆盖 + 空正文显式报错 ────────────────────────

def _run_worker_with_empty_note(note_router, monkeypatch):
    class _FakeGen:
        def generate(self, **_kw):
            return None

    monkeypatch.setattr(note_router, "NoteGenerator", _FakeGen)
    note_router._run_note_task_worker(
        "t-empty", "local.mp4", "local", None,
        model_name="m", provider_id="p",
    )


def test_worker_preserves_real_error_message(note_status, monkeypatch):
    # generate() 异常时服务层已写真因，路由层不能用通用消息覆盖
    note_router, tmp_path = note_status
    note_router._write_task_status("t-empty", note_router.TaskStatus.FAILED, message="音频下载失败：源文件不存在")
    _run_worker_with_empty_note(note_router, monkeypatch)
    data = json.loads((tmp_path / "t-empty.status.json").read_text(encoding="utf-8"))
    assert data["status"] == "FAILED"
    assert data["message"] == "音频下载失败：源文件不存在"


def test_worker_falls_back_to_generic_message(note_status, monkeypatch):
    note_router, tmp_path = note_status
    _run_worker_with_empty_note(note_router, monkeypatch)
    data = json.loads((tmp_path / "t-empty.status.json").read_text(encoding="utf-8"))
    assert data["message"] == "未生成有效笔记内容，请重试"


def test_universal_gpt_empty_content_raises():
    from app.gpt.universal_gpt import UniversalGPT

    resp = type("R", (), {"choices": [type("C", (), {"message": type("M", (), {"content": ""})()})()]})()
    with pytest.raises(RuntimeError, match="空正文"):
        UniversalGPT._content_of(resp)
    resp_none = type("R", (), {"choices": [type("C", (), {"message": type("M", (), {"content": None})()})()]})()
    with pytest.raises(RuntimeError, match="空正文"):
        UniversalGPT._content_of(resp_none)
    resp_ok = type("R", (), {"choices": [type("C", (), {"message": type("M", (), {"content": "  # 笔记  "})()})()]})()
    assert UniversalGPT._content_of(resp_ok) == "# 笔记"


def test_universal_gpt_empty_transcript_raises():
    # 空转写旧版抛 IndexError: list index out of range，不可读；必须显式报真因
    from types import SimpleNamespace

    from app.gpt.universal_gpt import UniversalGPT

    gpt = UniversalGPT(client=None, model="m")
    source = SimpleNamespace(
        segment=[], screenshot=False, link=False, checkpoint_key=None,
        video_img_urls=[], title="t", tags=[], _format=[], style=None, extras=None,
    )
    with pytest.raises(RuntimeError, match="转写结果为空"):
        gpt.summarize(source)


def test_universal_gpt_merge_empty_partials_raises():
    from app.gpt.universal_gpt import UniversalGPT

    gpt = UniversalGPT(client=None, model="m")
    with pytest.raises(RuntimeError, match="没有可合并"):
        gpt._merge_partials([], None, None)


def test_log_dir_env_override(tmp_path, monkeypatch):
    # 服务器跑 pytest 时用 BILINOTE_LOG_DIR 隔离测试日志噪声
    import importlib
    import os

    from app.utils import logger as logger_mod

    orig = os.getenv("BILINOTE_LOG_DIR")
    orig_new = os.getenv("KNOTE_LOG_DIR")
    # 新名优先：测旧名回退必须先清除 KNOTE_LOG_DIR（服务器 pytest 常带此变量隔离日志）
    monkeypatch.delenv("KNOTE_LOG_DIR", raising=False)
    monkeypatch.setenv("BILINOTE_LOG_DIR", str(tmp_path / "logs"))
    reloaded = importlib.reload(logger_mod)
    try:
        assert reloaded.LOG_DIR == tmp_path / "logs"
        assert (tmp_path / "logs").exists()
    finally:
        # 恢复调用前的环境值再 reload，避免破坏外层（如服务器）的日志隔离
        if orig is None:
            monkeypatch.delenv("BILINOTE_LOG_DIR", raising=False)
        else:
            monkeypatch.setenv("BILINOTE_LOG_DIR", orig)
        if orig_new is not None:
            monkeypatch.setenv("KNOTE_LOG_DIR", orig_new)
        importlib.reload(logger_mod)


def test_log_dir_env_override_knote(tmp_path, monkeypatch):
    """KNOTE_LOG_DIR 新名优先于旧名 BILINOTE_LOG_DIR。"""
    import importlib
    import os

    from app.utils import logger as logger_mod

    orig_new = os.getenv("KNOTE_LOG_DIR")
    orig_old = os.getenv("BILINOTE_LOG_DIR")
    monkeypatch.setenv("KNOTE_LOG_DIR", str(tmp_path / "logs_new"))
    monkeypatch.setenv("BILINOTE_LOG_DIR", str(tmp_path / "logs_old"))
    reloaded = importlib.reload(logger_mod)
    try:
        assert reloaded.LOG_DIR == tmp_path / "logs_new"
    finally:
        for name, orig in (("KNOTE_LOG_DIR", orig_new), ("BILINOTE_LOG_DIR", orig_old)):
            if orig is None:
                monkeypatch.delenv(name, raising=False)
            else:
                monkeypatch.setenv(name, orig)
        importlib.reload(logger_mod)

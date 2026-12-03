"""
MinerU 在线文档转换测试（配置管理器 + 转换服务 + 摄入管线路由）。

全部用假 HTTP 客户端驱动，不触网：
- 申请上传地址 → PUT → 轮询 → 下载 zip 取 full.md 的完整链路
- 内容哈希缓存命中（第二次调用零 HTTP）
- 失败状态 / 业务错误码 / 未启用 / 超大小 → 显式 MineruError
- parse_courseware：启用走 MinerU，未启用回退 pypdf
"""
from __future__ import annotations

import io
import zipfile
from pathlib import Path

import pytest

from app.services.mineru_config_manager import MineruConfigManager
from app.services.wiki import mineru


# ── 配置管理器 ──────────────────────────────────────────────────────────────

def test_config_manager_defaults(tmp_path: Path):
    mgr = MineruConfigManager(filepath=str(tmp_path / "mineru.json"))
    cfg = mgr.get_config()
    assert cfg["enabled"] is False
    assert cfg["api_token"] == ""
    assert cfg["model_version"] == "vlm"
    assert cfg["api_base"] == "https://mineru.net/api/v4"


def test_config_manager_roundtrip_and_validation(tmp_path: Path):
    mgr = MineruConfigManager(filepath=str(tmp_path / "mineru.json"))
    cfg = mgr.update_config(enabled=True, api_token="  tok-123  ", model_version="pipeline")
    assert cfg["enabled"] is True
    assert cfg["api_token"] == "tok-123"  # 去首尾空白
    assert cfg["model_version"] == "pipeline"
    # 重新实例化仍能读到（落盘持久化）
    assert MineruConfigManager(filepath=str(tmp_path / "mineru.json")).get_config()["api_token"] == "tok-123"
    with pytest.raises(ValueError):
        mgr.update_config(model_version="不存在的版本")


# ── 假 HTTP ─────────────────────────────────────────────────────────────────

def _zip_with_md(md: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("full.md", md)
        zf.writestr("images/fig1.jpg", b"fake-image")
    return buf.getvalue()


class _Resp:
    def __init__(self, status_code=200, body=None, content=b""):
        self.status_code = status_code
        self._body = body
        self.content = content

    def json(self):
        if self._body is None:
            raise ValueError("no json")
        return self._body


class _FakeRequests:
    def __init__(self, *, batch_body=None, states=None, zip_bytes=b"", upload_status=200):
        self.calls: list[tuple[str, str]] = []
        self.batch_body = batch_body or {
            "code": 0,
            "data": {"batch_id": "b-1", "file_urls": ["https://oss/upload/1"]},
        }
        self.states = list(states or ["done"])
        self.zip_bytes = zip_bytes
        self.upload_status = upload_status

    def post(self, url, headers=None, json=None, timeout=None):
        self.calls.append(("POST", url))
        return _Resp(body=self.batch_body)

    def put(self, url, data=None, timeout=None):
        self.calls.append(("PUT", url))
        return _Resp(status_code=self.upload_status)

    def get(self, url, headers=None, timeout=None):
        self.calls.append(("GET", url))
        if "extract-results" in url:
            state = self.states.pop(0) if self.states else "done"
            if state == "done":
                return _Resp(body={"code": 0, "data": {"extract_result": [
                    {"state": "done", "full_zip_url": "https://cdn/full.zip"}]}})
            if state == "failed":
                return _Resp(body={"code": 0, "data": {"extract_result": [
                    {"state": "failed", "err_msg": "页数超限"}]}})
            return _Resp(body={"code": 0, "data": {"extract_result": [{"state": state}]}})
        return _Resp(content=self.zip_bytes)


CFG = {"enabled": True, "api_token": "tok-123", "model_version": "vlm",
       "api_base": "https://mineru.net/api/v4"}


@pytest.fixture()
def pdf_file(tmp_path: Path) -> Path:
    raw = tmp_path / "store" / "raw"
    raw.mkdir(parents=True)
    p = raw / "课件.pdf"
    p.write_bytes(b"%PDF-fake-bytes")
    return p


def _enable(monkeypatch, cfg=None):
    monkeypatch.setattr(mineru, "_cfg", lambda: dict(cfg or CFG))
    monkeypatch.setattr(mineru, "POLL_INTERVAL", 0)


# ── 转换服务 ────────────────────────────────────────────────────────────────

def test_pdf_to_markdown_happy_path_and_cache(pdf_file: Path, monkeypatch):
    _enable(monkeypatch)
    fake = _FakeRequests(states=["running", "done"], zip_bytes=_zip_with_md("# 转换后的 Markdown\n\n正文"))
    monkeypatch.setattr(mineru, "requests", fake)
    messages: list[str] = []
    md = mineru.pdf_to_markdown(pdf_file, progress=lambda s, p, m: messages.append(m))
    assert md.startswith("# 转换后的 Markdown")
    assert any("MinerU" in m for m in messages)
    # 缓存落盘在 raw/ 同级的 pdf_cache/
    cache_files = list((pdf_file.parent.parent / "pdf_cache").glob("*.md"))
    assert len(cache_files) == 1
    # 第二次调用命中缓存，零新增 HTTP
    before = len(fake.calls)
    assert mineru.pdf_to_markdown(pdf_file) == md
    assert len(fake.calls) == before


def test_pdf_to_markdown_failed_state_raises(pdf_file: Path, monkeypatch):
    _enable(monkeypatch)
    monkeypatch.setattr(mineru, "requests", _FakeRequests(states=["failed"]))
    with pytest.raises(mineru.MineruError, match="页数超限"):
        mineru.pdf_to_markdown(pdf_file)


def test_pdf_to_markdown_api_error_code_raises(pdf_file: Path, monkeypatch):
    _enable(monkeypatch)
    fake = _FakeRequests(batch_body={"code": "A0202", "msg": "token 无效或已过期"})
    monkeypatch.setattr(mineru, "requests", fake)
    with pytest.raises(mineru.MineruError, match="token 无效"):
        mineru.pdf_to_markdown(pdf_file)


def test_pdf_to_markdown_disabled_raises(pdf_file: Path, monkeypatch):
    _enable(monkeypatch, cfg={**CFG, "enabled": False})
    with pytest.raises(mineru.MineruError, match="未启用"):
        mineru.pdf_to_markdown(pdf_file)


def test_pdf_to_markdown_oversize_raises(pdf_file: Path, monkeypatch):
    _enable(monkeypatch)
    monkeypatch.setattr(mineru, "MAX_PDF_BYTES", 1)
    with pytest.raises(mineru.MineruError, match="200MB"):
        mineru.pdf_to_markdown(pdf_file)


def test_pdf_to_markdown_timeout_message_actionable(pdf_file: Path, monkeypatch):
    """超时真因可操作：带 batch_id 供查服务端批次，并说明慢速队列降级。"""
    _enable(monkeypatch)
    monkeypatch.setattr(mineru, "POLL_TIMEOUT", 0)
    monkeypatch.setattr(mineru, "requests", _FakeRequests(states=["pending"]))
    with pytest.raises(mineru.MineruError, match="batch=b-1") as exc:
        mineru.pdf_to_markdown(pdf_file)
    assert "慢速队列" in str(exc.value)


def test_pdf_to_markdown_pending_message_shows_elapsed(pdf_file: Path, monkeypatch):
    """排队期间进度文案带已等待秒数且状态译成中文，前端可见任务存活。"""
    _enable(monkeypatch)
    fake = _FakeRequests(states=["pending", "pending", "done"], zip_bytes=_zip_with_md("# MD"))
    monkeypatch.setattr(mineru, "requests", fake)
    messages: list[str] = []
    mineru.pdf_to_markdown(pdf_file, progress=lambda s, p, m: messages.append(m))
    pending_msgs = [m for m in messages if "排队中，已等待" in m]
    assert len(pending_msgs) == 2
    assert all("已等待" in m for m in pending_msgs)
    assert all("pending" not in m for m in pending_msgs)


class _FakeTime:
    """可控时钟：sleep 推进时钟，monotonic 读时钟，用于确定性验证暂停顺延。"""

    def __init__(self):
        self.now = 0.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


def test_on_poll_pause_extends_deadline(pdf_file: Path, monkeypatch):
    """暂停挂起耗时顺延超时窗口：不延顺则第二轮即超时，延顺后能等到 done。"""
    _enable(monkeypatch)
    monkeypatch.setattr(mineru, "POLL_INTERVAL", 3)
    monkeypatch.setattr(mineru, "POLL_TIMEOUT", 10)
    fake_time = _FakeTime()
    monkeypatch.setattr(mineru, "time", fake_time)
    fake = _FakeRequests(states=["pending", "done"], zip_bytes=_zip_with_md("# MD"))
    monkeypatch.setattr(mineru, "requests", fake)

    def hook() -> float:
        fake_time.now += 20  # 模拟暂停挂起 20s
        return 20.0

    md = mineru.pdf_to_markdown(pdf_file, on_poll=hook)
    assert md == "# MD"


def test_on_poll_exception_aborts_conversion(pdf_file: Path, monkeypatch):
    """钩子抛异常（取消路径）立即中断转换，不再继续轮询。"""
    _enable(monkeypatch)
    fake = _FakeRequests(states=["pending", "done"])
    monkeypatch.setattr(mineru, "requests", fake)

    def hook() -> float:
        raise RuntimeError("cancelled")

    with pytest.raises(RuntimeError, match="cancelled"):
        mineru.pdf_to_markdown(pdf_file, on_poll=hook)
    assert not any("extract-results" in url for _, url in fake.calls)


def test_test_connection(pdf_file: Path, monkeypatch):
    _enable(monkeypatch)
    fake = _FakeRequests()
    monkeypatch.setattr(mineru, "requests", fake)
    assert mineru.test_connection() == {"ok": True}
    assert fake.calls and fake.calls[0][0] == "POST"
    # 未填 token 直接拒绝
    _enable(monkeypatch, cfg={**CFG, "api_token": ""})
    with pytest.raises(mineru.MineruError, match="请先填写"):
        mineru.test_connection()


# ── 摄入管线路由 ────────────────────────────────────────────────────────────

def test_parse_courseware_routes_to_mineru(pdf_file: Path, monkeypatch):
    from app.routers import wiki_ext

    monkeypatch.setattr(wiki_ext.mineru, "is_enabled", lambda: True)
    monkeypatch.setattr(wiki_ext.mineru, "pdf_to_markdown", lambda path, progress=None, on_poll=None: "# MD")
    assert wiki_ext.parse_courseware(pdf_file) == "# MD"


def test_parse_courseware_fallback_pypdf(pdf_file: Path, monkeypatch):
    from app.routers import wiki_ext

    monkeypatch.setattr(wiki_ext.mineru, "is_enabled", lambda: False)
    page = type("P", (), {"extract_text": lambda self: "本地提取的文本"})()
    fake_reader = type("R", (), {"pages": [page]})()
    monkeypatch.setattr(wiki_ext, "PdfReader", lambda _p: fake_reader)
    text = wiki_ext.parse_courseware(pdf_file)
    assert "[Page 1]" in text
    assert "本地提取的文本" in text
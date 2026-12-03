"""笔记正文思考块剥离：think 内容不允许流进断点/缓存/结果入库。"""
from __future__ import annotations

import pytest

from app.gpt.universal_gpt import UniversalGPT
from app.models.gpt_model import GPTSource
from app.models.transcriber_model import TranscriptSegment
from app.utils.thinking import strip_thinking


class TestStripThinking:
    def test_paired_block_removed(self):
        assert strip_thinking("<think>模型在思考</think># 笔记\n正文") == "# 笔记\n正文"

    def test_orphan_close_prefix_removed(self):
        # 截图场景：兼容端点把推理写进 content，只有闭合标签没有开标签
        raw = "Need commands REPCTL to view status.\nNeed no greetings.</think>\n# 笔记\n正文"
        assert strip_thinking(raw) == "# 笔记\n正文"

    def test_unclosed_open_tail_removed(self):
        assert strip_thinking("# 笔记\n正文<think>被截断的思考") == "# 笔记\n正文"

    def test_mixed_orphan_and_truncated(self):
        assert strip_thinking("推理前缀</think>正文<think>被截断") == "正文"

    def test_variants(self):
        for tag in ("thinking", "reasoning", "thought"):
            assert strip_thinking(f"<{tag}>x</{tag}>答案") == "答案"

    def test_plain_text_unchanged(self):
        assert strip_thinking("# 笔记\n\n- a\n- b") == "# 笔记\n\n- a\n- b"

    def test_empty(self):
        assert strip_thinking("") == ""
        assert strip_thinking(None) == ""


def _resp(content):
    message = type("M", (), {"content": content})()
    choice = type("C", (), {"message": message})()
    return type("R", (), {"choices": [choice]})()


class TestContentOf:
    def test_think_prefix_stripped(self):
        out = UniversalGPT._content_of(_resp("思考中...</think># 笔记\n正文"))
        assert out == "# 笔记\n正文"

    def test_think_only_raises(self):
        with pytest.raises(RuntimeError):
            UniversalGPT._content_of(_resp("全是思考</think>"))

    def test_empty_raises(self):
        with pytest.raises(RuntimeError):
            UniversalGPT._content_of(_resp(""))


class TestCheckpointResumeSanitize:
    def test_old_checkpoint_partials_stripped(self, tmp_path, monkeypatch):
        monkeypatch.setenv("NOTE_OUTPUT_DIR", str(tmp_path))
        gpt = UniversalGPT(client=object(), model="m")
        gpt.checkpoint_dir = tmp_path
        source = GPTSource(
            segment=[TranscriptSegment(start=0.0, end=1.0, text="你好")],
            title="t",
            tags=[],
            checkpoint_key="task-x",
        )
        sig = gpt._build_source_signature(source)
        gpt._save_checkpoint("task-x", sig, ["思考中...</think># 笔记\n正文"], "summarize")
        # 断点分段数 == chunk 数：不再请求模型，直接复用（剥离后的）断点正文
        assert gpt.summarize(source) == "# 笔记\n正文"
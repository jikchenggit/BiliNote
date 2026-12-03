"""转写繁→简统一出口（app/utils/zh_hans.py）单元测试。"""
from app.models.transcriber_model import TranscriptResult, TranscriptSegment
from app.utils.zh_hans import simplify_transcript, to_simplified


class TestToSimplified:
    def test_traditional_chars(self):
        assert to_simplified("為什麼這樣設計") == "为什么这样设计"

    def test_traditional_phrase(self):
        assert to_simplified("繁體轉簡體") == "繁体转简体"

    def test_simplified_unchanged(self):
        text = "我们开始讲解第一个核心概念。"
        assert to_simplified(text) == text

    def test_empty(self):
        assert to_simplified("") == ""

    def test_mixed_with_ascii(self):
        assert to_simplified("狀態管理 state management") == "状态管理 state management"


class TestSimplifyTranscript:
    def test_none_passthrough(self):
        assert simplify_transcript(None) is None

    def test_segments_and_full_text(self):
        tr = TranscriptResult(
            language="zh",
            full_text="為什麼這樣設計 狀態管理",
            segments=[
                TranscriptSegment(start=0.0, end=1.5, text="為什麼這樣設計"),
                TranscriptSegment(start=1.5, end=3.0, text="狀態管理"),
            ],
            raw={"keep": True},
        )
        out = simplify_transcript(tr)
        assert out.full_text == "为什么这样设计 状态管理"
        assert [s.text for s in out.segments] == ["为什么这样设计", "状态管理"]
        # 时间轴与 raw 不动
        assert [(s.start, s.end) for s in out.segments] == [(0.0, 1.5), (1.5, 3.0)]
        assert out.raw == {"keep": True}
        assert out.language == "zh"

    def test_original_not_mutated(self):
        tr = TranscriptResult(
            language="zh",
            full_text="記憶體",
            segments=[TranscriptSegment(start=0.0, end=1.0, text="記憶體")],
        )
        simplify_transcript(tr)
        assert tr.full_text == "記憶體"
        assert tr.segments[0].text == "記憶體"
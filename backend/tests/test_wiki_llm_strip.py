"""Wiki LLM 网关思考块剥离与笔记同口径（三形态）回归测试。"""
from app.services.wiki.llm import strip_thinking as wiki_strip
from app.utils.thinking import strip_thinking as note_strip

# 字面标签用拼接构造，避免源码里出现成对思考标签
OPEN = "<" + "think>"
CLOSE = "</" + "think>"


class TestWikiStripParity:
    def test_paired(self):
        text = f"{OPEN}推理过程{CLOSE}正文开始"
        assert wiki_strip(text) == "正文开始"
        assert wiki_strip(text) == note_strip(text)

    def test_orphan_close_prefix(self):
        text = f"推理前缀 Need no greetings.{CLOSE}我们开始讲解第一个核心概念。"
        assert wiki_strip(text) == "我们开始讲解第一个核心概念。"
        assert wiki_strip(text) == note_strip(text)

    def test_unclosed_open(self):
        text = f"正文开始{OPEN}截断的推理"
        assert wiki_strip(text) == "正文开始"
        assert wiki_strip(text) == note_strip(text)

    def test_plain_unchanged(self):
        text = "状态管理是前端的核心概念。"
        assert wiki_strip(text) == text

    def test_empty(self):
        assert wiki_strip("") == ""
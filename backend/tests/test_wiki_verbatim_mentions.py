# -*- coding: utf-8 -*-
"""Wiki 摄入「来源提及」逐字校验：thinking / 改写句子不得冒充原文引用。"""
from app.services.wiki.ingest import _extract_items, _verbatim_mentions


SOURCE = (
    "网络故障分析需要先看应用日志，确认 IP 与端口。\n\n"
    "Wireshark 抓包时应当使用 **capture filter** 缩小范围，"
    "随后在集群环境下复现故障，单机环境无法复现。"
)


def test_verbatim_quote_kept():
    quotes = ["Wireshark 抓包时应当使用 capture filter 缩小范围"]
    assert _verbatim_mentions(quotes, SOURCE) == quotes


def test_whitespace_and_case_difference_kept():
    quotes = ["wireshark 抓包时应当使用   capture\nfilter 缩小范围"]
    assert _verbatim_mentions(quotes, SOURCE) == quotes


def test_markdown_decor_difference_kept():
    # 原文含 **加粗**，模型引用时去掉了装饰符号，仍算逐字命中
    quotes = ["使用 capture filter 缩小范围"]
    assert _verbatim_mentions(quotes, SOURCE) == quotes


def test_paraphrase_dropped():
    quotes = ["抓包前建议先配置捕获过滤器以减少数据量"]
    assert _verbatim_mentions(quotes, SOURCE) == []


def test_english_cot_dropped():
    quotes = [
        "analysis: app log identifies IP/port, then reproduce fault in cluster.",
        "steps: prepare env, upload/extract DISPATCH/GPDC packages.",
    ]
    assert _verbatim_mentions(quotes, SOURCE) == []


def test_ellipsis_segments_validated():
    ok = ["网络故障分析需要先看应用日志…单机环境无法复现"]
    bad = ["网络故障分析需要先看应用日志…这段是模型编造的中间内容"]
    assert _verbatim_mentions(ok, SOURCE) == ok
    assert _verbatim_mentions(bad, SOURCE) == []


def test_dedupe_after_normalization():
    quotes = ["确认 IP 与端口", "确认  IP\n与端口", " 确认 IP 与端口 "]
    kept = _verbatim_mentions(quotes, SOURCE)
    assert kept == ["确认 IP 与端口"]


def test_empty_source_drops_all():
    assert _verbatim_mentions(["任意引用"], "") == []
    assert _verbatim_mentions([], SOURCE) == []


class _FakeGateway:
    """只提供 json()，模拟抽取模型的返回。"""

    def __init__(self, payload):
        self._payload = payload

    def json(self, messages, **kwargs):
        return self._payload


def test_extract_items_filters_mentions_end_to_end():
    payload = {
        "source_title": "网络故障分析与定位",
        "summary": "抓包与日志定位流程",
        "entities": [
            {
                "name": "Wireshark",
                "type": "product",
                "summary": "抓包工具",
                "mentions_in_source": [
                    "Wireshark 抓包时应当使用 capture filter 缩小范围",
                    "fault only reproduce cluster networking, not standalone.",
                ],
            }
        ],
        "concepts": [],
    }
    items, title, summary = _extract_items(_FakeGateway(payload), "课件.md", SOURCE)
    assert title == "网络故障分析与定位"
    assert summary == "抓包与日志定位流程"
    assert len(items) == 1
    assert items[0].mentions == ["Wireshark 抓包时应当使用 capture filter 缩小范围"]
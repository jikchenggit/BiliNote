"""
Wiki 文件名字节上限回归（OSError Errno 36 File name too long）。

线上事故：矛盾记录页文件名直接用 LLM 整句冲突主张做 slug，中文 UTF-8
每字 3 字节，上百字主张 ≈ 300+ 字节超 Linux NAME_MAX(255) → 写盘 OSError
→ 整次课件摄入失败。修复：slug 本体统一按 UTF-8 字节截断（180 字节），
矛盾文件名 / unique_slug（实体/概念/来源页）/ 台账回配键同口径接入。
"""
from __future__ import annotations

from pathlib import Path

import pytest

from app.services.wiki import ingest as wingest
from app.services.wiki import store as wstore
from app.services.wiki.slug import MAX_SLUG_BYTES, clamp_slug_bytes, compute_slug, unique_slug

# 线上真实失败主张（>100 字，UTF-8 远超 255 字节）
LONG_CLAIM = (
    "kreplay在相关技术流程中所处的环节不一致词条a称本课聚焦kreplay技术流程"
    "捕获转换回放的第一步即在oracle源端建立负载基础词条b则称kreplay是技术流程"
    "的最终环节在kes目标端重放已转换的负载文件"
)


def test_long_claim_exceeds_name_max_before_clamp():
    """前置确认：不截断时该主张的 slug 确实超 255 字节（事故复现）。"""
    assert len(compute_slug(LONG_CLAIM).encode("utf-8")) > 255


def test_clamp_slug_bytes_limits_and_boundary():
    clamped = clamp_slug_bytes(compute_slug(LONG_CLAIM))
    assert len(clamped.encode("utf-8")) <= MAX_SLUG_BYTES
    # 字符边界安全：截断后仍是合法 UTF-8 中文串（ignore 解码不产生半字）
    assert clamped.encode("utf-8").decode("utf-8") == clamped
    assert not clamped.endswith("-")
    # 短串原样返回
    assert clamp_slug_bytes("abc") == "abc"
    assert clamp_slug_bytes("") == "untitled"


def test_contradiction_file_name_within_name_max():
    name = wstore.contradiction_file_name(LONG_CLAIM, "2026-12-03")
    assert len(name.encode("utf-8")) <= 255
    assert name.endswith("-2026-12-03.md")


def test_unique_slug_clamped_and_collision_suffix():
    slug = unique_slug(LONG_CLAIM, [])
    assert len(slug.encode("utf-8")) <= MAX_SLUG_BYTES
    again = unique_slug(LONG_CLAIM, [slug])
    assert again == f"{slug}-2"
    assert len(again.encode("utf-8")) <= 255


@pytest.fixture()
def paths(tmp_path: Path):
    return wstore.get_wiki_store(tmp_path / "store", "kcsm")


def test_record_contradiction_long_claim_writes_file(paths):
    """端到端：超长主张不再 OSError，落盘成功且幂等。"""
    rel = wingest._record_contradiction(
        paths.store,
        "concepts/kreplay",
        LONG_CLAIM,
        "旧说法：kreplay 是最终环节",
        "sources/lesson-1",
        "2026-12-03",
    )
    assert rel.startswith("contradictions/")
    file_path = paths.store / "wiki" / f"{rel}.md"
    assert file_path.exists()
    assert len(file_path.name.encode("utf-8")) <= 255
    # 幂等：同主张同日再记一次不新建文件
    rel2 = wingest._record_contradiction(
        paths.store,
        "concepts/kreplay",
        LONG_CLAIM,
        "旧说法：kreplay 是最终环节",
        "sources/lesson-1",
        "2026-12-03",
    )
    assert rel2 == rel
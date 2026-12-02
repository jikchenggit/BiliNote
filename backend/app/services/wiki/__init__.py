"""
课程级 Obsidian 风格 LLM Wiki 服务包。

模块划分（对齐 GD4AI/obsidian-llm-wiki 的架构）：
- `frontmatter.py` —— frontmatter 解析 / 序列化 / 合并（规范键序、双链加引号）
- `slug.py`        —— slug / 别名键计算与去重
- `terms.py`       —— CJK 感知分词 + BM25F（零嵌入的词汇层）
- `graph.py`       —— wikilink 图 + Monte Carlo PPR + Max-Fusion 组装
- `store.py`       —— 目录布局、索引生成、审计日志、schema 管理
- `prompts.py`     —— 摄入 / 生成 / 合并 / 问答 / 巡检提示词
- `llm.py`         —— LLM 调用网关（JSON 模式、思考块清理、重试）
- `ingest.py`      —— 摄入算子（抽取 → 去重 → 新建/合并 → 索引/日志）
- `ledger.py`      —— 逐源摄入台账聚合（课件 / 视频笔记摄入状态视图）
- `query.py`       —— 问答算子（五级种子级联 + 有据作答）
- `lint.py`        —— 巡检算子（程序化扫描 + 因果序一键修复）
"""
from __future__ import annotations

__all__ = [
    "frontmatter",
    "slug",
    "terms",
    "graph",
    "store",
    "prompts",
    "llm",
    "ingest",
    "ledger",
    "query",
    "lint",
]

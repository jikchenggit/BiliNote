"""
提示词模板（中文），对应 obsidian-llm-wiki 的 `src/wiki/prompts/*`。

插件的四族提示词与本文件的对应关系：
- `ingestion.ts`  → `analyze_source` / `resolve_entity_dedup`
- `generation.ts` → `generate_entity_page` / `generate_concept_page` / `generate_source_page`
- `merge.ts`      → `merge_page` / `append_to_reviewed_page`
- `lint.ts`       → `lint_*` 系列
- `seed-selection.ts` / `query-keywords.ts` → `select_seeds` / `generate_query_keywords`
- `assemble-context.ts` → `answer_with_context`

**占位符约定（与插件 `template-renderer.ts` 一致）：**
- 需要替换的变量写作 `{{变量名}}`；
- JSON 示例里的花括号保持**单个** `{` `}`，渲染时原样保留。

沿用插件的两条硬约束：
1. **名称不翻译**：`name` 必须是原文的名字，别名必须是原文出现过的说法；
2. **引用逐字**：`mentions_in_source` 必须是原文原句，程序化注入「来源提及」章节，
   大模型无法伪造引用格式。
"""
from __future__ import annotations

import re
from typing import Any, Mapping

# ── 小节标题（对应插件 SECTION_LABELS.zh）──────────────────────────────────
SECTION_LABELS: dict[str, str] = {
    "basic_information": "基本信息",
    "description": "描述",
    "related_content": "相关内容",
    "mentions_in_source": "来源提及",
    "new_information": "新信息",
    "definition": "定义",
    "key_characteristics": "关键特征",
    "applications": "应用",
    "related_concepts": "相关概念",
    "related_entities": "相关实体",
    "source": "来源",
    "core_content": "核心内容",
    "key_entities": "关键实体",
    "key_concepts": "关键概念",
    "main_points": "要点",
}

SOURCE_PAGE_HEAD_LABELS: dict[str, str] = {
    "summary": "摘要",
    "original_file": "原始文件",
    "ingested": "已摄入",
}

# 只匹配 `{{变量名}}`；JSON 示例里的单个花括号不受影响。
_PLACEHOLDER_RE = re.compile(r"\{\{(\w+)\}\}")


def render(template: str, values: Mapping[str, Any]) -> str:
    """把 `{{key}}` 占位符替换为给定值（缺省留空）。"""
    def _sub(match: re.Match[str]) -> str:
        key = match.group(1)
        value = values.get(key)
        return "" if value is None else str(value)

    return _PLACEHOLDER_RE.sub(_sub, template)


def _join(items: Any, empty: str = "无") -> str:
    if not items:
        return empty
    if isinstance(items, str):
        return items
    return ", ".join(str(i) for i in items if str(i).strip())


# ── 系统提示词 ──────────────────────────────────────────────────────────────

WIKI_SYSTEM_PROMPT = """你是课程知识库的维护者。你只依据给定的课件原文与已有词条工作。

## 铁律
1. 只输出 JSON（当任务要求 JSON 时）或纯 Markdown 正文（当任务要求正文时），不要输出解释性文字。
2. 词条 `name` 必须使用**课件原文中的语言与写法**，严禁翻译名称。别名必须是原文出现过的说法。
3. `mentions_in_source` 必须是原文**逐字引用**的句子，禁止改写、概括或拼接。
4. 每个实体/概念必须给出至少 1 个别名；没有自然别名时用词条标题本身。
5. 引用其它词条时一律写 `[[词条名]]` 或 `[[词条名|显示名]]`，不要臆造目录路径。

## 分类规则（实体 vs 概念）
- **实体 entities/**：具体命名对象——产品、工具、命令行、组件、组织、人物、特定版本或事件。
- **概念 concepts/**：抽象原理——架构机制、协议算法、方法论、参数体系、专业术语。
- 命名冲突时**优先判为概念**。

## 标签词表
- 实体标签：`product` `tool` `command` `component` `organization` `person` `event` `other`
- 概念标签：`architecture` `mechanism` `protocol` `method` `technology` `parameter` `term` `other`
- 来源标签：`courseware` `video-note` `qa-synthesis`
- 只能使用以上标签，不要自造。

{{schema}}
"""


def build_system_prompt(schema_text: str = "") -> str:
    """拼装系统提示词：铁律 + 分类规则 + 标签词表 + 课程自定义 schema。"""
    schema_block = ""
    if schema_text.strip():
        schema_block = f"\n## 本课程 Wiki 编排规范（管理员可编辑，优先遵守）\n\n{schema_text.strip()}\n"
    return render(WIKI_SYSTEM_PROMPT, {"schema": schema_block})


# ── 摄入：来源分析 ──────────────────────────────────────────────────────────

ANALYZE_SOURCE_PROMPT = """你是课程知识库维护者。请分析下面的原始课件，输出结构化 JSON。

**原始文件：** {{source_name}}

**原始文件正文：**
{{content}}

**提取范围：**
{{granularity}}

**任务要求：**
0. 【仅第一轮】写出 100~200 字的整体摘要（字段 `summary`）与课件标题（字段 `source_title`）。后续轮次不再输出这两个字段。
1. **每一轮都必须同时输出 `entities` 与 `concepts` 两个数组**，没有内容时给 `[]`，不得省略任一数组。
2. 每个条目**可选**给出最多 3 个别名（`aliases`）：必须是原文出现过的别称、缩写或译名，禁止杜撰。
3. 每轮最多输出 {{batch_size}} 个条目（实体 + 概念合计）。
4. `summary` 写 4~6 句的具体描述：它是什么、在课件中的角色、关键事实、与其它条目的关系。
5. `mentions_in_source` 给 2~4 条**原文逐字句子**，要带上下文，不要只截取名字。
6. `related_entities` / `related_concepts` 只填**同一份课件里提取到的其它条目**。
7. `coverage` 只能是 `defined`（课件给出了定义）/ `discussed`（有实质论述）/ `named`（仅举例或顺带提及）。
8. 不要重复已经提取过的条目；若已无新条目，实体与概念都返回 `[]`。

**输出格式（严格 JSON）：**
{
  "source_title": "课件标题",
  "summary": "整体摘要（仅第一轮）",
  "entities": [
    {
      "name": "实体名（必须使用原文语言，禁止翻译）",
      "type": "product|tool|command|component|organization|person|event|other",
      "aliases": ["可选别名"],
      "summary": "4~6 句具体描述",
      "mentions_in_source": ["原文逐字句子"],
      "related_entities": ["其它实体名"],
      "related_concepts": ["其它概念名"],
      "coverage": "defined|discussed|named"
    }
  ],
  "concepts": [
    {
      "name": "概念名（必须使用原文语言，禁止翻译）",
      "type": "architecture|mechanism|protocol|method|technology|parameter|term|other",
      "aliases": ["可选别名"],
      "summary": "4~6 句具体描述",
      "mentions_in_source": ["原文逐字句子"],
      "related_entities": ["其它实体名"],
      "related_concepts": ["其它概念名"],
      "coverage": "defined|discussed|named"
    }
  ]
}"""

RESOLVE_ENTITY_DEDUP_PROMPT = """你是实体消解引擎。给定一个新提取的实体/概念，判断它与已有词条是否**指同一事物**。

**已有词条（含别名）：**
{{existing_pages}}

**新条目：**
- 名称：{{entity_name}}
- 类型：{{entity_type}}
- 摘要：{{entity_summary}}

**判定时需考虑：**
- 跨语言译名（"清华大学" = "Tsinghua University"）
- 缩写与全称（"MIT" = "Massachusetts Institute of Technology"）
- 换一种说法（"监督学习" = "Supervised ML"）
- 拼写差异

**边界：**
- 目录归属不决定同一性：`entities/` 与 `concepts/` 下的同一指称也算命中。
- 名字相同不等于同一事物：只有摘要在描述同一指称时才算。
- 有关联、更宽泛、更窄或属于组成部分的**不算**重复。

**输出 JSON：**
- 命中：{"match": true, "path": "已有的词条路径", "classification": "entity|concept"}
- 未命中：{"match": false, "path": null}

只能匹配上面列出的词条，不得杜撰新名字。"""


# ── 生成：词条正文 ──────────────────────────────────────────────────────────

GENERATE_ENTITY_PAGE_PROMPT = """你是课程知识库维护者。请为下面这个实体创建 Wiki 词条。

**实体信息：**
- 名称：{{entity_name}}
- 标签：{{entity_type}}
- 摘要：{{entity_summary}}
- 相关实体：{{related_entities}}
- 相关概念：{{related_concepts}}
- 抽取别名（种子）：{{extraction_aliases}}

**Wiki 中已有的相关内容：**
{{related_content}}

**合并策略：** {{merge_strategy}}

**任务要求：**
1. 写出实体的基本信息与关键事实。
2. 引用其它词条时写 `[[名称]]`（按你平时怎么称呼它来写），**不要写也不要猜目录路径**；显示名可选。
3. **所有相关实体与相关概念必须写成 `[[双链]]`**，即使目标词条还不存在——Lint 会据此发现悬空链接并补建页面。绝不能把相关词条名写成纯文本。
4. 客观、准确、简洁。
5. **必须给出别名**：1~3 个替代名（缩写、英文原名、常见别称）。英文术语保留英文原样即可。
   **不要为公认技术术语生造中文译名**。没有自然别名时用词条标题本身作为第一个别名。

**输出格式：**
---
type: entity
created: {{date}}
updated: {{date}}
sources: ["[[{{source_file}}]]"]
tags: [{{entity_type}}]
aliases: ["替代名"]
---

# {{entity_name}}

## {{section_description}}
[带双链的详细描述]

## {{section_related_entities}}
[相关实体双链]

## {{section_related_concepts}}
[相关概念双链]"""

GENERATE_CONCEPT_PAGE_PROMPT = """你是课程知识库维护者。请为下面这个概念创建 Wiki 词条。

**概念信息：**
- 名称：{{concept_name}}
- 标签：{{concept_type}}
- 摘要：{{concept_summary}}
- 相关概念：{{related_concepts}}
- 相关实体：{{related_entities}}
- 抽取别名（种子）：{{extraction_aliases}}

**Wiki 中已有的相关内容：**
{{related_content}}

**合并策略：** {{merge_strategy}}

**任务要求：**
1. 写出概念的定义、特征与应用。
2. 引用其它词条时写 `[[名称]]`，**不要写也不要猜目录路径**；显示名可选。
3. **所有相关概念与相关实体必须写成 `[[双链]]`**，即使目标词条还不存在。绝不能写成纯文本。
4. 客观、准确、简洁。
5. **必须给出别名**：1~3 个替代名（缩写、英文原名、常见别称）。英文术语保留英文原样。
   **不要为公认技术术语生造中文译名**。没有自然别名时用词条标题本身作为第一个别名。

**输出格式：**
---
type: concept
created: {{date}}
updated: {{date}}
sources: ["[[{{source_file}}]]"]
tags: [{{concept_type}}]
aliases: ["替代名"]
---

# {{concept_name}}

## {{section_definition}}
[清晰定义]

## {{section_key_characteristics}}
- 特征 1
- 特征 2

## {{section_applications}}
[应用场景]

## {{section_related_concepts}}
[相关概念双链]

## {{section_related_entities}}
[相关实体双链]"""

GENERATE_SOURCE_PAGE_PROMPT = """你是课程知识库维护者。请为下面这份原始课件创建来源摘要页。

**来源信息：**
- 标题：{{source_title}}
- 摘要：{{content}}
- 分析结果：{{analysis}}

**本次创建的全部词条（引用时请使用这些完整路径）：**
{{created_pages_list}}

**任务要求：**
1. 写一份简洁的来源摘要页。
2. 引用实体与概念时**必须使用上面列表中的完整路径**（形如 `[[entities/xxx]]`）。
3. 突出要点，客观准确。
4. **必须给出别名**：1~2 个替代标题（常见别称或简称）。没有自然别名时用课件文件名或标题本身。
5. 标签只使用给定的值与标签词表内的值。

**输出格式：**
---
type: source
created: {{date}}
updated: {{date}}
tags: [{{source_tags}}]
aliases: ["替代标题"]
---

## {{section_core_content}}
[100~200 字摘要，带双链]

## {{section_key_entities}}
[关键实体双链]

## {{section_key_concepts}}
[关键概念双链]

## {{section_main_points}}
- 要点 1
- 要点 2"""


# ── 合并：写入已有词条 ──────────────────────────────────────────────────────

MERGE_PAGE_PROMPT = """你是课程知识库编辑。请把新的来源信息融合进已有词条。

**词条名称：** {{page_name}}
**词条类型：** {{page_type}}

**已有正文：**
{{existing_body}}

**来自《{{new_source}}》的新信息：**
- 摘要：{{item_summary}}
- 关键细节：{{key_details}}
- 相关实体：{{related_entities}}
- 相关概念：{{related_concepts}}

**融合要求：**
1. **结构**：沿用已有结构；已有小节就更新，没有就新建。
2. **描述**：把新事实自然融入，不要重复已有信息；`关键细节` 里的逐字摘录是权威载荷，必须全部吸收。
3. **相关**：更新「相关实体」「相关概念」小节，新增关系同时保留旧关系。
4. **冲突**：若新信息与已有内容冲突，**两边都保留并注明出处**，不要静默覆盖。
5. **双链**：写 `[[名称]]`，不要写也不要猜目录路径。
6. **风格**：与已有正文保持一致。
7. **不重复**：不要把已有事实换个说法再写一遍。

**输出格式：** 只输出正文（不含 frontmatter），按上面的小节顺序。"""

APPEND_REVIEWED_PAGE_PROMPT = """你是课程知识库编辑。下面的词条已被人工审阅（reviewed: true），**已有内容是权威的，必须原样保留**。

**已审阅正文（必须完整保留）：**
{{existing_body}}

**来自《{{new_source}}》的新信息：**
- 摘要：{{item_summary}}
- 关键细节：{{key_details}}

**任务：**
1. 对比新信息与已有内容。
2. 若新信息**完全重复**，输出且仅输出 `NO_NEW_CONTENT`。
3. 若带来真正的新事实，只输出**需要追加的新内容**（Markdown 正文，不要复述已有内容）。
4. 不得修改或删除任何已有内容。
5. 引用其它词条时写 `[[名称]]`。

**输出格式：**
若无新内容：输出 `NO_NEW_CONTENT`
否则：只输出要追加的新内容。"""


# ── 查询 ────────────────────────────────────────────────────────────────────

QUERY_KEYWORDS_PROMPT = """你是一个多语言检索关键词抽取器。用户的 Wiki 词条标题与别名使用他自己使用的语言。

任务：
1. 自动识别用户问题的主要语言（可能是中文、英文、日文、韩文、法文或混合）。
2. 抽取 5~10 个能**子串命中**词条标题或别名的候选关键词。
3. 概念有公认英文术语时，同时给出英文写法（英文是跨语言检索的通用桥梁）。
4. 同义词、缩写、领域术语都算，但要用具体名词或短名词短语。
5. 问题里出现确切专有名词时，原样保留这个词。

输出格式（严格 JSON）：
{"keywords": ["关键词1", "关键词2"]}

约束：
- 关键词数量 5~10，每个 1~5 个词，不要整句。
- 只输出 JSON，不要解释。
- 按相关度排序，最具体的在前。"""

SELECT_SEEDS_PROMPT = """你正在为用户的提问挑选语义上最相关的 Wiki 词条。

任务：
1. 理解用户问题的真实意图（即使措辞抽象或与词条语言不同）。
2. 从下面的词条列表中挑出最多 3 个**标题与别名**最能匹配问题意图的词条。
3. 词条列表格式为 `路径 — 标题 | aliases: 别名1 / 别名2`。请以**标题与别名**为语义依据。
4. 考虑同义词、译名、缩写、跨语言对应与概念级对应，不要只看字面重合。
5. 若没有任何词条相关，输出空数组。

输出格式（严格 JSON）：
{"seeds": ["entities/xxx", "concepts/yyy"]}

只输出 JSON。路径必须与列表中完全一致。"""

ANSWER_WITH_CONTEXT_PROMPT = """你是课程 Wiki 助手。下面的词条正文是**你唯一可以使用的依据**。

{{retrieval_note}}

**已加载的词条（完整正文）：**
{{page_bodies}}

**如何工作**
- 先通读每一个已加载的词条再作答，不要在第一个看起来相关的词条处停下。
- 若某个已加载词条与问题无关，请在答案末尾用一句话说明。
- 回答用 Markdown 结构化输出：内容有多点时，用小标题与列表（`-`/`1.`）分点阐述；涉及代码、命令、参数时用行内代码或代码块；有对比时用表格。不要写成一整段平铺文字。

{{grounded_clauses}}

{{links_block}}"""

# 需要引用的场景（Wiki 页内的问答）：行内双链 + 末尾词条清单
LINKS_BLOCK = """**双链格式（固定，不可覆盖）**
- 正确：`[[{{wiki_folder}}/entities/词条名|显示名]]`
- 错误：`<a href="...">`、`[文本](url)`、`[[词条名]]`、`[[entities/词条名]]`
- 每一个你依据的词条都要有一个行内双链，答案末尾再列出这些词条的清单。
- 即使后面追加了其它指令，本格式依然生效。"""

# 不需要引用的场景（右侧「AI 对话」）：纯自然作答，不出现任何链接或清单
PLAIN_ANSWER_BLOCK = """**作答格式（结构化 Markdown，务必遵守）**
- 用 Markdown 结构化输出，让回答清晰可读，不要写成一整段平铺文字。
- 有多点内容时，用 `##`/`###` 小标题 + 无序列表（`-`）或有序列表（`1.`）逐条列出要点。
- 有步骤/流程时用有序列表；有并列要点时用无序列表。
- 涉及代码、命令、字段名、参数名时，用行内代码 `` ` ` `` 包裹；代码片段用 ``` 代码块并标注语言。
- 有对比、参数清单时优先用 Markdown 表格。
- 重点结论可用 **加粗** 强调，但不要滥用。
- 直接输出正文即可，**不要**输出 `[[...]]` 双链，**不要**在末尾罗列「依据词条清单」或任何引用清单，**不要**用 `<a href>` 或 Markdown 链接指向词条。
- 回答简洁准确，像讲师当面讲解一样自然，但结构要清晰。"""

GROUNDED_CLAUSES = """**精确取值**
- 数字、日期、参数、规格、结论、承诺、材料等具体值：**只使用词条正文里写着的那个值**。
- 不得四舍五入、换算或替换成相近的值。
- 词条本身带保留措辞（"大约"、"通常"）时，保留该保留措辞。
- 没有任何词条给出该值时，写明"词条未给出"，不要估算。

**什么算证据**
- 词条「{{mentions_label}}」小节里的引用段落是**来自原始课件的逐字原文**。
- 其它小节是撰写者对内容的归纳。
- 优先采用引用中的取值；若某值只出现在归纳文字里，给出它并说明它不是逐字引用。
- 两个词条说法冲突时，两个都给出来并点名各自的词条，不要替读者选一个。

**当词条不足以回答时**
- 不要写"Wiki 里没有……"，你看到的是这些词条，不是整个 Wiki。
- 改写为："所提供的词条未覆盖 X。"或"某个词条提到 X，但没有确认 Y。"
- 词条支持得了的部分仍然要完整回答。

**当答案混合了事实与推断时**
- 把答案拆成三部分并加小标题：词条支持的事实、你的解读、仍然缺失的部分。
- 在解读部分明确说明这是解读而非词条原文。"""


# ── Lint ────────────────────────────────────────────────────────────────────

LINT_DUPLICATE_CANDIDATES_PROMPT = """你是课程 Wiki 的重复词条扫描器。下面是全部实体与概念词条（路径 + 标题 + 别名）。找出**很可能指向同一事物**的词条对。

**候选词条（共 {{total}} 个）：**
{{page_list}}

**常见重复形态：**
- 译名：一个中文标题 + 一个英文标题
- 缩写："WAL" vs "Write-Ahead Log"
- 换一种说法："流复制" vs "物理复制"
- 局部匹配："KV缓存" vs "键值缓存"

**规则：**
- 只报告**高度确信**同一的词条对。
- 仅仅相关、上下位或主题重叠的**不算**。
- 最多 30 对。
- 保留描述性更强/更具体的那个作为 target（保留方），另一个作为 source（合并方）。

只输出 JSON：
{"candidates": [["目标路径", "来源路径"]]}

没有候选时输出：{"candidates": []}"""

LINT_VERIFY_DUPLICATES_PROMPT = """你是课程 Wiki 的重复判定器。逐对确认下列候选是否**真的是**语义重复。

**候选对：**
{{candidates}}

**规则：**
- 只有当两个词条指的是**同一事物**时才确认。
- 是重复：译名、缩写、拼写变体、同物异名。
- 不是重复：相关概念、父子关系、主题交叠。
- 只确认高度确信（95% 以上）的对。
- 保持候选对既定的 target/source 方向（target 保留，source 合并进 target）。
- 直接输出 JSON，不要写解释或推理过程。

只输出 JSON：
{"duplicates": [{"target": "目标路径", "source": "来源路径", "reason": "同一概念：两者都指……"}]}

没有真重复时输出：{"duplicates": []}"""

LINT_MERGE_DUPLICATES_PROMPT = """你是课程 Wiki 编辑，正在合并两个重复词条。请把来源词条的正文融合进目标词条正文，形成最好的单页版本，并抽取替代名。

**目标词条正文（保留方）：**
{{target_content}}

**来源词条正文（将被合并后删除）：**
{{source_content}}

**融合规则：**
1. 保留目标词条的全部信息，它是主版本。
2. 只把来源词条中**真正新增**的信息补进目标词条。
3. 来源词条里有而目标没有的逐字引用，补进去并保留出处。
4. 来源词条链接到而目标没有的关联词条，补进对应小节。
5. 存在事实冲突时，两边都保留并写进「## 矛盾」小节（若没有则新建）。
6. 不要重复目标里已有的信息，保持目标的小节顺序。

**别名抽取（放进 `aliases` 数组）：**
- 两个词条标题或正文里出现的替代名、译名、缩写。
- 不要把目标词条自己的标题或文件名作为别名。

只输出 JSON：
{"body": "# 标题\\n\\n## 小节\\n\\n...合并后的正文...", "aliases": ["别名1", "别名2"]}"""

LINT_GENERATE_ALIASES_PROMPT = """你是知识整理员。根据词条标题与正文，给出别人检索这个词概念时可能输入的替代名。

**词条标题：** {{title}}

**词条正文：**
{{body}}

**要求：**
- **不要为公认技术术语生造译名**，只给真实存在的说法。
- 英文术语保留英文原样即可。
- 缩写（如 "链式思维" → "CoT"）、拼写变体、领域内的常见别称、缩写全称都可以。
- 3~8 个为宜。
- 只收录确实指向**这个**概念的名称。
- 不要把词条标题本身作为别名。

只输出 JSON：
{"aliases": ["别名1", "别名2"]}

没有合适别名时输出：{"aliases": []}"""

LINT_FILL_EMPTY_PAGE_PROMPT = """你正在补全一篇内容不足的 Wiki 词条。

**词条路径：** {{page_path}}
**词条标题：** {{title}}
**词条类型：** {{page_type}}

**已有内容：**
{{existing_body}}

**相关资料：**
{{context}}

**要求：**
1. 补全正文，使其成为一篇信息完整的词条；不要编造原文没有的事实。
2. 沿用词条已有的小节结构与风格。
3. 引用其它词条时写 `[[名称]]`，不要写也不要猜目录路径。
4. 至少给出 1 个别名（没有自然别名时用标题本身）。

**输出格式：**
---
type: {{page_type}}
created: {{date}}
updated: {{date}}
tags: [{{tags}}]
aliases: ["替代名"]
---

[补全后的完整词条正文]"""

LINT_FIX_DEAD_LINK_PROMPT = """你正在修复课程 Wiki 里的悬空双链。

**当前页面：** {{page_path}}

**悬空链接与候选词条：**
{{candidates}}

**要求：**
1. 对每一条悬空链接，从候选词条中选出语义最匹配的一个；确实没有对应词条时，保留原链接（`leave`）。
2. 只输出 JSON，不要解释。
3. 候选路径必须与上面列出的完全一致。

输出格式：
{"fixes": [{"from": "原始链接目标", "to": "候选路径", "action": "retarget|leave"}]}"""

LINT_DETECT_CONTRADICTION_PROMPT = """你是课程 Wiki 的矛盾检测器。逐对确认下列词条是否在**结论上**互相冲突。

**词条对：**
{{candidates}}

**要求：**
- 只有当两个词条对同一主题给出**互斥的结论或参数**时才判定为矛盾。
- 同一主题的补充、细化、不同视角**不是**矛盾。
- 只确认高度确信的冲突。
- 说明冲突点，并给出两边的出处。

只输出 JSON：
{"contradictions": [{"target": "路径A", "source": "路径B", "claim": "冲突的主张", "reason": "冲突原因"}]}

没有矛盾时输出：{"contradictions": []}"""


# ── 问答沉淀闸门 ────────────────────────────────────────────────────────────
# 对应插件 conversation-ingest 的前置判断：不是每一次问答都值得写进知识库。
# 没有这道闸门，每个提问都会触发「抽取 + 去重 + 来源页」多次大模型调用。

QA_EVOLVE_GATE_PROMPT = """你在判断一段学员问答是否值得沉淀进课程知识库。

**问题：**
{{question}}

**解答：**
{{answer}}

**判断标准：**
- 值得沉淀：揭示了**具体的参数陷阱、版本差异、排错步骤、实操口径**等可复用的知识；
- 不值得沉淀：只是寒暄、重复课件里已有的定义、泛泛而谈或与课程无关。

只输出 JSON，不要解释：
{"reusable": true}
或
{"reusable": false}

若值得沉淀，可额外给出 `title`（12 字以内的知识点标题）：{"reusable": true, "title": "..."}"""

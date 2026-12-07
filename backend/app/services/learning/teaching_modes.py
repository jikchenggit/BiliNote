"""教学模式提示词合成（直接答疑 / 苏格拉底启发 / 费曼检验 / 考点精讲）。"""
from __future__ import annotations

TEACHING_MODES: tuple[str, ...] = ("direct", "socratic", "feynman", "exam")

TEACHING_MODE_PROMPTS: dict[str, str] = {
    "direct": "",
    "socratic": (
        "【当前教学模式：苏格拉底启发式引导】\n"
        "- 不要直接给出最终答案或完整结论；\n"
        "- 先简要确认学员问题的核心概念，将推理拆解成循序渐进的小步骤；\n"
        "- 给出 1~2 个关键提示或生活/工程类比，并在结尾提出 1~2 个引导性反问，帮助学员自己推导出答案；\n"
        "- 只有当学员明确说「直接告诉我答案」或「揭晓答案」时，才给出完整总结。"
    ),
    "feynman": (
        "【当前教学模式：费曼学习法检验】\n"
        "- 邀请学员用自己的话向「零基础初学者」复述该概念；\n"
        "- 如果学员已经给出解释，请扮演认真但好奇的初学者：精准指出其中模糊不清、逻辑跳跃或未经解释的专业术语，并追问 1~2 个具体问题；\n"
        "- 每次回复结尾给出简短的「掌握度点评」（如：概念准确度、通俗度与待补强点）。"
    ),
    "exam": (
        "【当前教学模式：考点精讲与自测】\n"
        "请严格按照以下四段结构组织回答：\n"
        "1. **核心考点**：提炼最常考的核心原理、公式或结论（3 条以内）；\n"
        "2. **易错辨析**：指出学员最容易混淆或踩坑的边界条件；\n"
        "3. **记忆口诀**：给出一句简明好记的口诀或心法；\n"
        "4. **自测小问**：在文末附带 1 道针对本考点的快问快答或选择题（先不揭晓答案，等待学员作答）。"
    ),
}


def normalize_teaching_mode(mode: str | None) -> str:
    raw = (mode or "direct").strip().lower()
    return raw if raw in TEACHING_MODES else "direct"


def compose_system_prompt(teaching_mode: str | None, user_system_prompt: str = "") -> str:
    """将教学模式指令与用户自定义系统提示词合成为最终注入的 system_prompt。"""
    mode = normalize_teaching_mode(teaching_mode)
    mode_prompt = TEACHING_MODE_PROMPTS.get(mode, "")
    custom = (user_system_prompt or "").strip()
    parts = [p for p in (mode_prompt, custom) if p]
    return "\n\n".join(parts)

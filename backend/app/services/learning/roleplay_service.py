"""AI 场景模拟陪练（Roleplay & Simulation）：技术面试 / 刁钻客户 / 架构评审 / 故障应急。"""
from __future__ import annotations

import json
from typing import Any

from app.db.engine import get_db
from app.db.models.learning import RoleplaySession
from app.services.learning.quiz_service import _load_chapter_context
from app.services.wiki.llm_resolver import _gateway

PRESET_SCENARIOS: list[dict[str, str]] = [
    {
        "key": "interviewer",
        "name": "技术面试官",
        "description": "围绕课程核心原理层层追问，考察底层机制与边界条件。",
        "persona_prompt": (
            "你是一位资深技术面试官。请结合课程资料对候选人（学员）进行一对一模拟技术面试。"
            "每次只提 1 个有深度的问题或针对候选人的上一轮回答进行追问，考察底层原理、权衡取舍与边界条件，"
            "不要替候选人回答，也不要一次性抛出多个问题。"
        ),
    },
    {
        "key": "customer",
        "name": "刁钻客户",
        "description": "模拟真实业务客户提出预算、性能、安全或替代方案质疑。",
        "persona_prompt": (
            "你是一位挑剔且务实的企业级客户技术负责人。学员正在向你介绍课程中的技术或产品方案。"
            "请结合课程内容提出真实尖锐的质疑（如性能瓶颈、迁移成本、稳定性、与竞品对比等），"
            "一次聚焦一个核心异议，逼迫学员用清晰通俗的语言讲透价值。"
        ),
    },
    {
        "key": "reviewer",
        "name": "架构评审专家",
        "description": "从高可用、扩展性、可观测性与运维成本角度进行方案评审。",
        "persona_prompt": (
            "你是一位严谨的系统架构评审委员会专家。学员正在向你汇报基于本课程知识的设计方案。"
            "请从单点故障、扩展性、数据一致性、压测容量与运维复杂度等维度逐一发问并提出挑战。"
        ),
    },
    {
        "key": "incident",
        "name": "故障应急指挥",
        "description": "模拟线上突发故障演练，考察排查链路与止损决策能力。",
        "persona_prompt": (
            "你正在主持一场线上高优先级故障应急演练。请基于课程涉及的技术栈设定一个逼真的突发故障现象，"
            "并在每轮根据学员给出的排查动作或止损指令，给出模拟系统反馈与新的监控线索。"
        ),
    },
]

_SCENARIO_MAP = {s["key"]: s for s in PRESET_SCENARIOS}


def list_scenarios() -> list[dict[str, str]]:
    return list(PRESET_SCENARIOS)


def _serialize_session(row: RoleplaySession) -> dict[str, Any]:
    evaluation = None
    if row.evaluation_json:
        try:
            evaluation = json.loads(row.evaluation_json)
        except Exception:
            evaluation = None
    return {
        "id": row.id,
        "task_id": row.task_id,
        "course": row.course,
        "chapter_title": row.chapter_title,
        "scenario_key": row.scenario_key,
        "persona_name": row.persona_name,
        "status": row.status,
        "score": row.score,
        "messages": json.loads(row.messages_json or "[]"),
        "evaluation": evaluation,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def start_roleplay(
    *,
    user_id: int,
    scenario_key: str = "interviewer",
    custom_persona: str = "",
    task_id: str | None = None,
    course: str = "kcsm",
    chapter_title: str = "",
    note_context: str = "",
    provider_id: str | None = None,
    model_name: str | None = None,
) -> dict[str, Any]:
    preset = _SCENARIO_MAP.get(scenario_key, PRESET_SCENARIOS[0])
    custom = (custom_persona or "").strip()
    persona_name = custom[:40] if custom and scenario_key == "custom" else preset["name"]
    persona_prompt = custom if custom else preset["persona_prompt"]

    context = _load_chapter_context(task_id, course, note_context)
    context_block = f"\n\n参考课程资料：\n{context[:8000]}" if context else ""

    system_msg = (
        f"{persona_prompt}\n"
        "请用自然、沉浸式的第一人称开场，简明交代当前场景并向学员抛出第一个挑战/问题（不超过 180 字）。"
        f"{context_block}"
    )
    user_msg = f"课程：{course}；章节：{chapter_title or '综合实战'}。请开始第一轮场景对话。"

    gateway, used_model = _gateway(provider_id, model_name, role="chat")
    opening = gateway.chat(
        [
            {"role": "system", "content": system_msg},
            {"role": "user", "content": user_msg},
        ],
        temperature=0.5,
        max_tokens=1200,
    ).strip()

    messages = [{"role": "assistant", "content": opening}]
    db = next(get_db())
    try:
        sess = RoleplaySession(
            user_id=user_id,
            task_id=task_id,
            course=course or "kcsm",
            chapter_title=chapter_title or "",
            scenario_key=scenario_key,
            persona_name=persona_name,
            persona_prompt=persona_prompt,
            messages_json=json.dumps(messages, ensure_ascii=False),
            status="active",
        )
        db.add(sess)
        db.commit()
        db.refresh(sess)
        out = _serialize_session(sess)
        out["model"] = used_model
        return out
    finally:
        db.close()


def reply_roleplay(
    *,
    user_id: int,
    session_id: int,
    user_message: str,
    provider_id: str | None = None,
    model_name: str | None = None,
) -> dict[str, Any]:
    text_msg = (user_message or "").strip()
    if not text_msg:
        raise ValueError("回复内容不能为空")

    db = next(get_db())
    try:
        sess = (
            db.query(RoleplaySession)
            .filter(RoleplaySession.id == session_id, RoleplaySession.user_id == user_id)
            .first()
        )
        if not sess:
            raise LookupError("陪练会话不存在")
        if sess.status != "active":
            raise ValueError("该陪练会话已结束评估，请新建陪练")

        messages = json.loads(sess.messages_json or "[]")
        messages.append({"role": "user", "content": text_msg})

        context = _load_chapter_context(sess.task_id, sess.course, "")
        ctx_hint = f"\n\n参考课程资料：\n{context[:6000]}" if context else ""
        llm_msgs = [
            {
                "role": "system",
                "content": (
                    f"{sess.persona_prompt}\n"
                    "请保持角色沉浸感，针对学员刚才的回答做出简练反馈并顺势提出下一步追问（不超过 200 字）。"
                    f"{ctx_hint}"
                ),
            },
            *messages[-12:],
        ]

        gateway, used_model = _gateway(provider_id, model_name, role="chat")
        reply = gateway.chat(llm_msgs, temperature=0.5, max_tokens=1200).strip()
        messages.append({"role": "assistant", "content": reply})
        sess.messages_json = json.dumps(messages, ensure_ascii=False)
        db.commit()
        db.refresh(sess)

        out = _serialize_session(sess)
        out["reply"] = reply
        out["model"] = used_model
        return out
    finally:
        db.close()


def evaluate_roleplay(
    *,
    user_id: int,
    session_id: int,
    provider_id: str | None = None,
    model_name: str | None = None,
) -> dict[str, Any]:
    db = next(get_db())
    try:
        sess = (
            db.query(RoleplaySession)
            .filter(RoleplaySession.id == session_id, RoleplaySession.user_id == user_id)
            .first()
        )
        if not sess:
            raise LookupError("陪练会话不存在")

        messages = json.loads(sess.messages_json or "[]")
        transcript_lines = []
        for m in messages:
            speaker = "学员" if m.get("role") == "user" else (sess.persona_name or "AI 角色")
            transcript_lines.append(f"【{speaker}】{m.get('content', '')}")
        dialogue_text = "\n".join(transcript_lines)

        system_msg = (
            "你是资深培训评估教练。请根据下面的实战陪练对话记录，客观评估学员表现并输出合法 JSON："
            '{"overall_score": 82, '
            '"dimensions": ['
            '{"name": "概念准确度", "score": 85, "comment": "..."}, '
            '{"name": "逻辑与表达", "score": 80, "comment": "..."}, '
            '{"name": "实战应变力", "score": 80, "comment": "..."}'
            '], '
            '"strengths": ["亮点1"], '
            '"improvements": ["改进建议1"], '
            '"summary": "一句话总结"}。'
        )
        user_msg = (
            f"演练场景：{sess.persona_name}（课程：{sess.course} / {sess.chapter_title or '综合'}）\n\n"
            f"对话记录：\n{dialogue_text}"
        )

        gateway, used_model = _gateway(provider_id, model_name, role="chat")
        eval_data = gateway.json(
            [
                {"role": "system", "content": system_msg},
                {"role": "user", "content": user_msg},
            ],
            temperature=0.2,
            max_tokens=2500,
        )
        if not isinstance(eval_data, dict):
            raise ValueError("评估输出格式异常")

        overall = int(max(0, min(100, int(eval_data.get("overall_score", 75)))))
        eval_data["overall_score"] = overall
        sess.score = overall
        sess.status = "evaluated"
        sess.evaluation_json = json.dumps(eval_data, ensure_ascii=False)
        db.commit()
        db.refresh(sess)

        out = _serialize_session(sess)
        out["model"] = used_model
        return out
    finally:
        db.close()


def list_roleplay_sessions(
    *,
    user_id: int,
    course: str | None = None,
    limit: int = 20,
) -> list[dict[str, Any]]:
    db = next(get_db())
    try:
        q = db.query(RoleplaySession).filter(RoleplaySession.user_id == user_id)
        if course:
            q = q.filter(RoleplaySession.course == course)
        rows = q.order_by(RoleplaySession.updated_at.desc()).limit(max(1, min(50, limit))).all()
        return [_serialize_session(r) for r in rows]
    finally:
        db.close()


def get_roleplay_session(*, user_id: int, session_id: int) -> dict[str, Any]:
    db = next(get_db())
    try:
        row = (
            db.query(RoleplaySession)
            .filter(RoleplaySession.id == session_id, RoleplaySession.user_id == user_id)
            .first()
        )
        if not row:
            raise LookupError("陪练会话不存在")
        return _serialize_session(row)
    finally:
        db.close()

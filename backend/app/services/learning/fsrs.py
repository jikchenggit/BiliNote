"""纯 Python 实现的 FSRS-4.5 间隔重复调度算法（零外部依赖）。"""
from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

# FSRS-4.5 默认 19 参数权重
DEFAULT_WEIGHTS: tuple[float, ...] = (
    0.4072,
    1.1829,
    3.1262,
    15.4722,
    7.2102,
    0.5316,
    1.0651,
    0.0234,
    1.616,
    0.1544,
    1.0824,
    1.9813,
    0.0953,
    0.2975,
    2.2042,
    0.2407,
    2.9466,
    0.5034,
    0.6567,
)

DESIRED_RETENTION = 0.9
DECAY = -0.5
FACTOR = 19.0 / 81.0

STATE_NEW = 0
STATE_LEARNING = 1
STATE_REVIEW = 2
STATE_RELEARNING = 3

RATING_AGAIN = 1
RATING_HARD = 2
RATING_GOOD = 3
RATING_EASY = 4
VALID_RATINGS = (RATING_AGAIN, RATING_HARD, RATING_GOOD, RATING_EASY)


@dataclass
class ScheduleResult:
    state: int
    stability: float
    difficulty: float
    elapsed_days: float
    scheduled_days: float
    reps: int
    lapses: int
    due_at: datetime
    last_review_at: datetime


def _clamp_difficulty(d: float) -> float:
    return min(10.0, max(1.0, d))


def _init_stability(rating: int, w: tuple[float, ...] = DEFAULT_WEIGHTS) -> float:
    return max(0.1, w[rating - 1])


def _init_difficulty(rating: int, w: tuple[float, ...] = DEFAULT_WEIGHTS) -> float:
    return _clamp_difficulty(w[4] - math.exp(w[5] * (rating - 1)) + 1.0)


def _forgetting_curve(elapsed_days: float, stability: float) -> float:
    if stability <= 0:
        return 0.0
    return (1.0 + FACTOR * max(0.0, elapsed_days) / stability) ** DECAY


def _next_interval_days(stability: float, retention: float = DESIRED_RETENTION) -> int:
    raw = (stability / FACTOR) * (retention ** (1.0 / DECAY) - 1.0)
    return max(1, min(36500, int(round(raw))))


def _next_difficulty(d: float, rating: int, w: tuple[float, ...] = DEFAULT_WEIGHTS) -> float:
    next_d = d - w[6] * (rating - 3)
    # 均值回归到初始难度 D0(Easy)
    d0_easy = _init_difficulty(RATING_EASY, w)
    mean_reverted = w[7] * d0_easy + (1.0 - w[7]) * next_d
    return _clamp_difficulty(mean_reverted)


def _next_recall_stability(
    d: float,
    s: float,
    r: float,
    rating: int,
    w: tuple[float, ...] = DEFAULT_WEIGHTS,
) -> float:
    hard_penalty = w[15] if rating == RATING_HARD else 1.0
    easy_bonus = w[16] if rating == RATING_EASY else 1.0
    inc = (
        math.exp(w[8])
        * (11.0 - d)
        * (max(0.1, s) ** (-w[9]))
        * (math.exp((1.0 - r) * w[10]) - 1.0)
        * hard_penalty
        * easy_bonus
    )
    return max(0.1, s * (1.0 + inc))


def _next_forget_stability(
    d: float,
    s: float,
    r: float,
    w: tuple[float, ...] = DEFAULT_WEIGHTS,
) -> float:
    return max(
        0.1,
        w[11] * (d ** (-w[12])) * (((max(0.1, s) + 1.0) ** w[13]) - 1.0) * math.exp((1.0 - r) * w[14]),
    )


def schedule_card(
    *,
    state: int,
    stability: float,
    difficulty: float,
    reps: int,
    lapses: int,
    last_review_at: datetime | None,
    now: datetime,
    rating: int,
    w: tuple[float, ...] = DEFAULT_WEIGHTS,
) -> ScheduleResult:
    """根据当前卡片状态与评分（1~4）计算下一次 FSRS 状态与到期时间。"""
    if rating not in VALID_RATINGS:
        raise ValueError(f"无效的 FSRS 评分：{rating}，必须为 1/2/3/4")

    elapsed_days = 0.0
    if last_review_at is not None:
        elapsed_days = max(0.0, (now - last_review_at).total_seconds() / 86400.0)

    next_reps = reps + 1
    next_lapses = lapses

    if state == STATE_NEW or reps == 0 or stability <= 0:
        s0 = _init_stability(rating, w)
        d0 = _init_difficulty(rating, w)
        if rating == RATING_AGAIN:
            due_at = now + timedelta(minutes=10)
            return ScheduleResult(
                state=STATE_LEARNING,
                stability=s0,
                difficulty=d0,
                elapsed_days=0.0,
                scheduled_days=0.0,
                reps=next_reps,
                lapses=next_lapses,
                due_at=due_at,
                last_review_at=now,
            )
        if rating == RATING_HARD:
            due_at = now + timedelta(hours=12)
            return ScheduleResult(
                state=STATE_LEARNING,
                stability=s0,
                difficulty=d0,
                elapsed_days=0.0,
                scheduled_days=0.5,
                reps=next_reps,
                lapses=next_lapses,
                due_at=due_at,
                last_review_at=now,
            )
        # Good / Easy 直接进入 Review，并保证 Easy >= Good
        good_days = _next_interval_days(_init_stability(RATING_GOOD, w))
        days = _next_interval_days(s0)
        if rating == RATING_EASY:
            days = max(days, good_days + 1)
        return ScheduleResult(
            state=STATE_REVIEW,
            stability=s0,
            difficulty=d0,
            elapsed_days=0.0,
            scheduled_days=float(days),
            reps=next_reps,
            lapses=next_lapses,
            due_at=now + timedelta(days=days),
            last_review_at=now,
        )

    # 非新卡（Learning / Review / Relearning）
    r = _forgetting_curve(elapsed_days, stability)
    next_d = _next_difficulty(difficulty if difficulty > 0 else 5.0, rating, w)

    if rating == RATING_AGAIN:
        next_s = _next_forget_stability(next_d, stability, r, w)
        if state == STATE_REVIEW:
            next_lapses += 1
        return ScheduleResult(
            state=STATE_RELEARNING,
            stability=next_s,
            difficulty=next_d,
            elapsed_days=elapsed_days,
            scheduled_days=0.0,
            reps=next_reps,
            lapses=next_lapses,
            due_at=now + timedelta(minutes=10),
            last_review_at=now,
        )

    hard_s = _next_recall_stability(next_d, stability, r, RATING_HARD, w)
    good_s = _next_recall_stability(next_d, stability, r, RATING_GOOD, w)
    easy_s = _next_recall_stability(next_d, stability, r, RATING_EASY, w)

    hard_days = _next_interval_days(hard_s)
    good_days = max(hard_days, _next_interval_days(good_s))
    easy_days = max(good_days + 1, _next_interval_days(easy_s))

    if rating == RATING_HARD:
        chosen_s, chosen_days = hard_s, hard_days
    elif rating == RATING_GOOD:
        chosen_s, chosen_days = good_s, good_days
    else:
        chosen_s, chosen_days = easy_s, easy_days

    return ScheduleResult(
        state=STATE_REVIEW,
        stability=chosen_s,
        difficulty=next_d,
        elapsed_days=elapsed_days,
        scheduled_days=float(chosen_days),
        reps=next_reps,
        lapses=next_lapses,
        due_at=now + timedelta(days=chosen_days),
        last_review_at=now,
    )


def format_interval(delta_seconds: float) -> str:
    """将时间间隔秒数格式化为可读中文间隔。"""
    secs = max(60, int(round(delta_seconds)))
    if secs < 3600:
        mins = max(1, secs // 60)
        return f"{mins}分钟"
    if secs < 86400:
        hours = max(1, round(secs / 3600))
        return f"{hours}小时"
    days = round(secs / 86400)
    if days < 30:
        return f"{days}天"
    if days < 365:
        months = max(1, round(days / 30))
        return f"{months}个月"
    years = max(1, round(days / 365))
    return f"{years}年"


def preview_intervals(card_state: dict[str, Any], now: datetime) -> dict[int, str]:
    """一次预览 1(重来) / 2(困难) / 3(良好) / 4(简单) 的下次复习间隔文案。"""
    out: dict[int, str] = {}
    for rating in VALID_RATINGS:
        res = schedule_card(
            state=int(card_state.get("state", STATE_NEW) or 0),
            stability=float(card_state.get("stability", 0.0) or 0.0),
            difficulty=float(card_state.get("difficulty", 0.0) or 0.0),
            reps=int(card_state.get("reps", 0) or 0),
            lapses=int(card_state.get("lapses", 0) or 0),
            last_review_at=card_state.get("last_review_at"),
            now=now,
            rating=rating,
        )
        out[rating] = format_interval((res.due_at - now).total_seconds())
    return out

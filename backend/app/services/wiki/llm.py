"""
LLM 调用网关：JSON 模式、思考块清理、健壮解析与瞬时错误重试。

对应 obsidian-llm-wiki 的 `src/core/json.ts`（parseJsonResponse）与
`src/llm-client-wrapper.ts`（统一入口 / 重试 / 思考块剥离）。

设计要点：
- **不引入独立 sidecar Key**：客户端与模型由路由层通过数据库供应商配置解析后注入；
- **JSON 模式不可靠时自动降级**：某些兼容端点不支持 `response_format`，
  捕获后改为纯文本请求并在本地解析；
- **思考块不计入答案**：DeepSeek / Qwen 等模型会返回 `<think>...</think>`，
  解析前先剥离；
- **瞬时错误重试**：429 / 5xx / 超时按指数退避重试，其余错误直接抛出。
"""
from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass
from typing import Any, Callable, Sequence

from app.utils.thinking import strip_thinking as _strip_all_forms

# `<think>...</think>` / `<thinking>...` / `<reasoning>...</reasoning>`
_FENCE_RE = re.compile(r"```(?:json|JSON)?\s*(.*?)```", re.DOTALL)

RETRYABLE_STATUS = {408, 409, 425, 429, 500, 502, 503, 504}
MAX_RETRIES = 2
RETRY_BASE_DELAY = 1.0

_THINK_OPENERS = ("<think>", "<thinking>", "<reasoning>")


def _tail_is_partial_opener(text: str) -> bool:
    """尾部是否为思考开标签的部分前缀（流式时扣住不发，防碎片泄漏）。"""
    low = text.lower()
    for opener in _THINK_OPENERS:
        for k in range(1, len(opener)):
            if low.endswith(opener[:k]):
                return True
    return False


class LlmError(RuntimeError):
    """LLM 调用失败（重试耗尽或不可重试的错误）。"""


class LlmJsonError(LlmError):
    """模型返回的内容无法解析为 JSON。"""


@dataclass
class LlmMessage:
    role: str
    content: str

    def to_dict(self) -> dict[str, str]:
        return {"role": self.role, "content": self.content}


def strip_thinking(text: str) -> str:
    """剥离模型的思考块（<think> / <thinking> / <reasoning>）。"""
    if not text:
        return ""
    # 与笔记入库同口径：成对 / 孤儿闭合前缀 / 未闭合开标签三形态统一剥离
    return _strip_all_forms(text)


def extract_json_payload(text: str) -> str:
    """
    从模型输出里取出 JSON 负载。

    处理三种常见污染：
    1. ```json ... ``` 代码围栏；
    2. 前后夹带的自然语言说明；
    3. 思考块残留。
    """
    cleaned = strip_thinking(text or "")
    if not cleaned:
        return ""

    fence = _FENCE_RE.search(cleaned)
    if fence:
        cleaned = fence.group(1).strip()

    start_obj = cleaned.find("{")
    start_arr = cleaned.find("[")
    if start_obj == -1 and start_arr == -1:
        return cleaned

    if start_obj == -1:
        end = cleaned.rfind("]")
        return cleaned[start_arr:end + 1] if end > start_arr else cleaned

    if start_arr != -1 and start_arr < start_obj:
        end = cleaned.rfind("]")
        return cleaned[start_arr:end + 1] if end > start_arr else cleaned

    # 用括号配对扫描，避免 `{"a": "}"}` 这类字符串内含右括号时被截断。
    depth = 0
    in_string = False
    escaped = False
    for i in range(start_obj, len(cleaned)):
        ch = cleaned[i]
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return cleaned[start_obj:i + 1]
    return cleaned[start_obj:]


def parse_json_response(text: str) -> Any:
    """把模型输出解析为 JSON 对象/数组，失败时抛 `LlmJsonError`。"""
    payload = extract_json_payload(text)
    if not payload:
        raise LlmJsonError("模型返回内容为空，无法解析 JSON")
    try:
        return json.loads(payload)
    except json.JSONDecodeError as exc:
        # 最后再试一次：有些模型在 JSON 里写入了全角引号或尾随逗号。
        repaired = payload.replace("“", '"').replace("”", '"').replace("，", ",")
        repaired = re.sub(r",\s*([}\]])", r"\1", repaired)
        try:
            return json.loads(repaired)
        except json.JSONDecodeError:
            raise LlmJsonError(f"模型返回内容不是合法 JSON：{exc}") from exc


def _status_code_of(exc: Exception) -> int | None:
    for attr in ("status_code", "code", "http_status"):
        value = getattr(exc, attr, None)
        if isinstance(value, int):
            return value
    response = getattr(exc, "response", None)
    if response is not None:
        value = getattr(response, "status_code", None)
        if isinstance(value, int):
            return value
    return None


def is_retryable(exc: Exception) -> bool:
    """判断异常是否属于可重试的瞬时错误。"""
    if isinstance(exc, (TimeoutError, ConnectionError)):
        return True
    # OpenAI SDK 的 APITimeoutError / APIConnectionError 不带 status_code，
    # 也不是内置 TimeoutError 子类，必须按类名识别，否则超时首次即失败不重试。
    if type(exc).__name__ in ("APITimeoutError", "APIConnectionError", "ReadTimeout", "ConnectTimeout"):
        return True
    status = _status_code_of(exc)
    if status is not None and status in RETRYABLE_STATUS:
        return True
    # 兼容端点常用 5xx 泛化错误 / 无状态码的网络错误文案
    message = str(exc).lower()
    return (
        "timeout" in message
        or "timed out" in message
        or "overloaded" in message
        or "rate limit" in message
    )


class LlmGateway:
    """
    统一的 LLM 调用入口。

    `client` 需满足 OpenAI SDK 的 `chat.completions.create(...)` 协议；
    `model` 为解析后的模型名。
    """

    def __init__(
        self,
        client: Any,
        model: str,
        *,
        max_retries: int = MAX_RETRIES,
        retry_delay: float = RETRY_BASE_DELAY,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.client = client
        self.model = model
        self.max_retries = max_retries
        self.retry_delay = retry_delay
        self._sleep = sleep
        # 记住端点不支持 response_format：首次降级后后续 JSON 调用直接走纯文本，
        # 避免每次都白付一次完整调用的延迟
        self._json_mode_unsupported = False

    # ── 底层调用 ────────────────────────────────────────────────────────────
    def _create(self, payload: dict[str, Any]) -> str:
        last_error: Exception | None = None
        for attempt in range(self.max_retries + 1):
            try:
                response = self.client.chat.completions.create(**payload)
            except Exception as exc:  # noqa: BLE001 - 需要统一归类
                last_error = exc
                if is_retryable(exc) and attempt < self.max_retries:
                    self._sleep(self.retry_delay * (2 ** attempt))
                    continue
                raise LlmError(f"调用大模型失败：{exc}") from exc
            try:
                choice = response.choices[0]
                content = choice.message.content
            except Exception as exc:  # noqa: BLE001
                raise LlmError(f"大模型返回结构异常：{exc}") from exc
            if not content:
                # 推理模型（如 MiniMax-M 系列）的思考 token 计入 max_tokens：
                # 预算被思考耗尽时 finish_reason=length 且正文为空。
                # 必须显式报错，不能返回空串让上层静默当成「无内容」。
                reasoning = getattr(choice.message, "reasoning_content", None)
                finish = getattr(choice, "finish_reason", None)
                if finish == "length" and reasoning:
                    raise LlmError(
                        "推理模型思考耗尽输出预算（finish_reason=length），正文为空；"
                        "请增大 max_tokens 或换用非推理模型"
                    )
                raise LlmError("大模型返回空正文")
            return content
        raise LlmError(f"调用大模型失败：{last_error}")

    def chat(
        self,
        messages: Sequence[dict[str, str] | LlmMessage],
        *,
        temperature: float = 0.2,
        max_tokens: int | None = None,
        json_mode: bool = False,
    ) -> str:
        """普通文本对话，返回去掉思考块后的正文。"""
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": [m.to_dict() if isinstance(m, LlmMessage) else m for m in messages],
            "temperature": temperature,
        }
        if max_tokens:
            payload["max_tokens"] = max_tokens
        if json_mode and not self._json_mode_unsupported:
            payload["response_format"] = {"type": "json_object"}
            try:
                return strip_thinking(self._create(payload))
            except LlmError as exc:
                # 端点不支持 response_format 时降级为纯文本 + 本地解析。
                if "response_format" not in str(exc) and "json_object" not in str(exc):
                    raise
                self._json_mode_unsupported = True
                payload.pop("response_format", None)
        return strip_thinking(self._create(payload))

    def chat_stream(
        self,
        messages: Sequence[dict[str, str] | LlmMessage],
        *,
        temperature: float = 0.2,
        max_tokens: int | None = None,
        on_delta: Callable[[str], None] | None = None,
    ) -> str:
        """
        流式对话：`on_delta` 收到剥离思考块后的增量正文，结束后返回完整正文。

        重试只覆盖建连阶段；流中途断开直接抛 LlmError。
        推理模型的 reasoning_content 不计入正文；内联思考块按增量剥离，
        尾部 partial 开标签前缀扣住不发，避免 "<thi" 这类碎片泄漏进答案。
        """
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": [m.to_dict() if isinstance(m, LlmMessage) else m for m in messages],
            "temperature": temperature,
            "stream": True,
        }
        if max_tokens:
            payload["max_tokens"] = max_tokens
        last_error: Exception | None = None
        stream: Any = None
        for attempt in range(self.max_retries + 1):
            try:
                stream = self.client.chat.completions.create(**payload)
                break
            except Exception as exc:  # noqa: BLE001 - 需要统一归类
                last_error = exc
                if is_retryable(exc) and attempt < self.max_retries:
                    self._sleep(self.retry_delay * (2 ** attempt))
                    continue
                raise LlmError(f"调用大模型失败：{exc}") from exc
        if stream is None:
            raise LlmError(f"调用大模型失败：{last_error}")

        accumulated = ""
        emitted = ""
        finish: str | None = None
        reasoning_seen = False
        try:
            for chunk in stream:
                choices = getattr(chunk, "choices", None)
                if not choices:
                    continue
                choice = choices[0]
                if getattr(choice, "finish_reason", None):
                    finish = choice.finish_reason
                delta = getattr(choice, "delta", None)
                if delta is None:
                    continue
                if getattr(delta, "reasoning_content", None):
                    reasoning_seen = True
                piece = getattr(delta, "content", None)
                if not piece:
                    continue
                accumulated += piece
                if on_delta is None or _tail_is_partial_opener(accumulated):
                    continue
                cleaned = strip_thinking(accumulated)
                if cleaned.startswith(emitted):
                    new_text = cleaned[len(emitted):]
                    if new_text:
                        emitted = cleaned
                        on_delta(new_text)
        except Exception as exc:  # noqa: BLE001
            raise LlmError(f"大模型流式响应中断：{exc}") from exc

        final = strip_thinking(accumulated)
        if not final:
            # 与 _create 同口径：思考耗尽预算必须显式报错，不能静默返回空串
            if finish == "length" and reasoning_seen:
                raise LlmError(
                    "推理模型思考耗尽输出预算（finish_reason=length），正文为空；"
                    "请增大 max_tokens 或换用非推理模型"
                )
            raise LlmError("大模型返回空正文")
        return final

    def json(
        self,
        messages: Sequence[dict[str, str] | LlmMessage],
        *,
        temperature: float = 0.2,
        max_tokens: int | None = None,
        default: Any = None,
    ) -> Any:
        """
        要求模型返回 JSON 并解析。

        `default` 非空时，解析失败返回 `default`（用于「可选步骤」场景，
        例如查询关键词抽取——插件里同样把它设计成 best-effort）。
        """
        try:
            raw = self.chat(messages, temperature=temperature, max_tokens=max_tokens, json_mode=True)
            return parse_json_response(raw)
        except LlmJsonError:
            if default is not None:
                return default
            raise

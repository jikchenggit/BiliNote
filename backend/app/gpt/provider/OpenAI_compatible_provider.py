from typing import Union

from app.utils.logger import get_logger
from app.utils.openai_client import build_openai_client

logging = get_logger(__name__)


def _humanize_error(exc: Exception) -> str:
    """
    把 OpenAI SDK / httpx 的异常翻译成用户能看懂的一句话。

    之前连通性测试失败只抛「API / API 地址不正确」，无论真实原因是
    Key 错误、模型不存在、网络不通还是额度不足，用户都无从判断。
    """
    name = type(exc).__name__
    status = getattr(exc, "status_code", None)

    hints = {
        "APITimeoutError": "连接超时（地址不可达或网络过慢）",
        "AuthenticationError": "API Key 无效或已过期（401）",
        "PermissionDeniedError": "该 API Key 无权访问该接口或模型（403）",
        "NotFoundError": "接口或模型不存在（404），请核对 API 地址结尾是否带 /v1、模型名是否拼对",
        "RateLimitError": "请求过于频繁或额度已用尽（429）",
        "BadRequestError": "请求被拒绝（400），通常是模型名不存在或参数不被支持",
        "APIConnectionError": "无法连接到该地址（DNS/网络/代理/证书问题）",
    }
    if name in hints:
        base = hints[name]
    elif status:
        base = f"HTTP {status}"
    elif isinstance(exc, ValueError):
        base = "配置不完整"
    else:
        base = "请求失败"

    detail = " ".join(str(exc).split())[:220]
    return f"{base}｜{detail}" if detail else base


class OpenAICompatibleProvider:
    def __init__(self, api_key: str, base_url: str, model: Union[str, None] = None):
        # build_openai_client：注入全局代理 + 校验 api_key 非空
        self.client = build_openai_client(api_key, base_url, key_label="模型供应商的 API Key")
        self.model = model

    @property
    def get_client(self):
        return self.client

    @staticmethod
    def probe_connection(api_key: str, base_url: str, model: str) -> tuple[bool, str]:
        """
        发一条最小化 chat completion 验证 key / base_url / model 三方都通。

        返回 `(是否成功, 失败原因)`。失败原因会直接展示给用户，
        所以必须包含真实信息（401 / 404 / 连接失败…），不能是笼统的「地址不正确」。

        为什么不用 client.models.list()：部分代理 / 自建网关不实现 /v1/models，
        而且 key 没有 inference 权限时 /v1/models 仍可能返回 200。用户真正跑的是
        chat.completions.create，直接测它最忠实。
        """
        try:
            client = build_openai_client(
                api_key, base_url, key_label="模型供应商的 API Key", timeout=15.0,
            )
            client.chat.completions.create(
                model=model,
                messages=[{"role": "user", "content": "ping"}],
                max_tokens=1,
                temperature=0,
            )
            logging.info(f"连通性测试成功（model={model}）")
            return True, ""
        except Exception as e:
            reason = _humanize_error(e)
            logging.warning(f"连通性测试失败（base_url={base_url}, model={model}）：{reason}")
            return False, reason

    @staticmethod
    def test_connection(api_key: str, base_url: str, model: str) -> bool:
        """兼容旧调用：只关心成败。需要失败原因时用 `probe_connection`。"""
        ok, _reason = OpenAICompatibleProvider.probe_connection(api_key, base_url, model)
        return ok

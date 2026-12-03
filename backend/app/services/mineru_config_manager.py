import json
from pathlib import Path
from typing import Any, Dict, Optional

DEFAULT_API_BASE = "https://mineru.net/api/v4"
MODEL_VERSIONS = ("vlm", "pipeline")
# 双模式：online = mineru.net 在线 API（token 计费）；local = 局域网自建 MinerU 服务（v1 协议，无配额）
MODES = ("online", "local")
DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:8080"
LOCAL_TIERS = ("flash", "basic", "standard", "advanced")


class MineruConfigManager:
    """MinerU 文档转换配置，存 JSON 文件（config/mineru.json，已 gitignore），支持设置页动态修改。

    token 只落本地配置文件，不写进代码、.env 或提交历史；
    未启用（enabled=false，或 online 模式缺 token / local 模式缺服务地址）时摄入管线回退 pypdf 本地文本提取。
    """

    def __init__(self, filepath: str = "config/mineru.json"):
        self.path = Path(filepath)
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def _read(self) -> Dict[str, Any]:
        if not self.path.exists():
            return {}
        try:
            with self.path.open("r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {}

    def _write(self, data: Dict[str, Any]):
        with self.path.open("w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)

    def get_config(self) -> Dict[str, Any]:
        data = self._read()
        version = data.get("model_version", "vlm")
        if version not in MODEL_VERSIONS:
            version = "vlm"
        mode = data.get("mode", "online")
        if mode not in MODES:
            mode = "online"
        tier = data.get("local_tier", "standard")
        if tier not in LOCAL_TIERS:
            tier = "standard"
        return {
            "enabled": bool(data.get("enabled", False)),
            "api_token": data.get("api_token", "") or "",
            "model_version": version,
            "api_base": (data.get("api_base") or DEFAULT_API_BASE).rstrip("/"),
            "mode": mode,
            "local_base_url": (data.get("local_base_url") or DEFAULT_LOCAL_BASE_URL).rstrip("/"),
            "local_tier": tier,
        }

    def update_config(
        self,
        enabled: Optional[bool] = None,
        api_token: Optional[str] = None,
        model_version: Optional[str] = None,
        mode: Optional[str] = None,
        local_base_url: Optional[str] = None,
        local_tier: Optional[str] = None,
    ) -> Dict[str, Any]:
        data = self._read()
        if enabled is not None:
            data["enabled"] = bool(enabled)
        if api_token is not None:
            data["api_token"] = api_token.strip()
        if model_version is not None:
            if model_version not in MODEL_VERSIONS:
                raise ValueError(f"model_version 只能是 {' / '.join(MODEL_VERSIONS)}")
            data["model_version"] = model_version
        if mode is not None:
            if mode not in MODES:
                raise ValueError(f"mode 只能是 {' / '.join(MODES)}")
            data["mode"] = mode
        if local_base_url is not None:
            data["local_base_url"] = local_base_url.strip().rstrip("/")
        if local_tier is not None:
            if local_tier not in LOCAL_TIERS:
                raise ValueError(f"local_tier 只能是 {' / '.join(LOCAL_TIERS)}")
            data["local_tier"] = local_tier
        self._write(data)
        return self.get_config()
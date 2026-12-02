import json
from pathlib import Path
from typing import Any, Dict, Optional

DEFAULT_API_BASE = "https://mineru.net/api/v4"
MODEL_VERSIONS = ("vlm", "pipeline")


class MineruConfigManager:
    """MinerU 在线文档转换配置，存 JSON 文件（config/mineru.json，已 gitignore），支持设置页动态修改。

    token 只落本地配置文件，不写进代码、.env 或提交历史；
    未启用（enabled=false 或 token 为空）时摄入管线回退 pypdf 本地文本提取。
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
        return {
            "enabled": bool(data.get("enabled", False)),
            "api_token": data.get("api_token", "") or "",
            "model_version": version,
            "api_base": (data.get("api_base") or DEFAULT_API_BASE).rstrip("/"),
        }

    def update_config(
        self,
        enabled: Optional[bool] = None,
        api_token: Optional[str] = None,
        model_version: Optional[str] = None,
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
        self._write(data)
        return self.get_config()
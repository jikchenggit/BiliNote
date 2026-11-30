import json
from pathlib import Path
from typing import Dict, Any

ROLES_FILE = Path("config/ai_roles.json")

DEFAULT_ROLES: Dict[str, Any] = {
    "vlm": {"provider_id": "", "model_name": ""},
    "compile": {"provider_id": "", "model_name": ""},
    "chat": {"provider_id": "", "model_name": ""},
}


class AIRolesConfigManager:
    """管理不同场景的默认模型角色分工（VLM 框选看图 / Wiki 编译 / Wiki 问答）。"""

    def __init__(self, config_file: Path = ROLES_FILE):
        self.config_file = config_file

    def get_roles(self) -> Dict[str, Dict[str, str]]:
        roles = {k: dict(v) for k, v in DEFAULT_ROLES.items()}
        if self.config_file.exists():
            try:
                saved = json.loads(self.config_file.read_text(encoding="utf-8"))
                for role in roles:
                    if isinstance(saved.get(role), dict):
                        roles[role]["provider_id"] = str(saved[role].get("provider_id") or "").strip()
                        roles[role]["model_name"] = str(saved[role].get("model_name") or "").strip()
            except Exception:
                pass
        return roles

    def update_roles(self, updates: Dict[str, Dict[str, str]]) -> Dict[str, Dict[str, str]]:
        roles = self.get_roles()
        for role in roles:
            if isinstance(updates.get(role), dict):
                roles[role]["provider_id"] = str(updates[role].get("provider_id") or "").strip()
                roles[role]["model_name"] = str(updates[role].get("model_name") or "").strip()
        self.config_file.parent.mkdir(parents=True, exist_ok=True)
        self.config_file.write_text(
            json.dumps(roles, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return roles


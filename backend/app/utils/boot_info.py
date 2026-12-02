"""进程引导标识（boot id）。

前端「重启服务」按钮不能只看 `GET /api/sys_health` 是否返回 200：
旧进程在退出前的一小段时间里仍然能正常应答，会把「即将断开」误判成「已经就绪」。
每次进程启动生成一个随机 `BOOT_ID`，由健康检查接口回传，前端比对变化即可
确定「新进程真的起来了」。同时记录启动时间，便于任务中心展示。

注意：本模块不得有任何重量级依赖，它会被 `config.py` 在模块导入期引用。
"""
from __future__ import annotations

import time
import uuid

# 每个进程启动时生成一次；同一进程内所有请求读到同一个值
BOOT_ID: str = uuid.uuid4().hex
BOOT_TIME: float = time.time()
BOOT_TIME_TEXT: str = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(BOOT_TIME))

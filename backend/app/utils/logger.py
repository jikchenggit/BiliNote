import logging
from logging.handlers import RotatingFileHandler
import os
from app.brand import env as brand_env
import sys
from pathlib import Path

# 日志目录：可用 KNOTE_LOG_DIR 覆盖（兼容旧名 BILINOTE_LOG_DIR）（服务器跑 pytest 时指向临时目录，
# 避免测试 fixture 的报错噪声混进生产 app.log）
LOG_DIR = Path(brand_env("LOG_DIR", "logs"))
LOG_DIR.mkdir(parents=True, exist_ok=True)

# 日志格式
formatter = logging.Formatter(
    fmt="%(asctime)s [%(levelname)s] %(name)s - %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)

# 控制台输出
console_handler = logging.StreamHandler(sys.stdout)
console_handler.setFormatter(formatter)

# 文件输出（按 10MB 轮转，保留 5 份历史日志，防止长期运行占满磁盘）
file_handler = RotatingFileHandler(
    LOG_DIR / "app.log",
    maxBytes=10 * 1024 * 1024,
    backupCount=5,
    encoding="utf-8",
)
file_handler.setFormatter(formatter)

# 获取日志器

def get_logger(name: str) -> logging.Logger:
    logger = logging.getLogger(name)
    if not logger.handlers:
        logger.setLevel(logging.INFO)
        logger.addHandler(console_handler)
        logger.addHandler(file_handler)
        logger.propagate = False
    return logger

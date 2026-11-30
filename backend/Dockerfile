# BASE_REGISTRY 默认走 docker.io；国内拉不到 docker.io 时可换 daocloud / 阿里云 / 自建镜像源：
#   docker-compose build --build-arg BASE_REGISTRY=docker.m.daocloud.io
# 或写到 docker-compose.yml 的 build.args / 环境变量里
ARG BASE_REGISTRY=docker.io
FROM ${BASE_REGISTRY}/library/python:3.11-slim

ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG PIP_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple

RUN rm -f /etc/apt/sources.list && \
    rm -rf /etc/apt/sources.list.d/* && \
    echo "deb https://${APT_MIRROR}/debian bookworm main contrib non-free non-free-firmware" > /etc/apt/sources.list && \
    echo "deb https://${APT_MIRROR}/debian bookworm-updates main contrib non-free non-free-firmware" >> /etc/apt/sources.list && \
    echo "deb https://${APT_MIRROR}/debian-security bookworm-security main contrib non-free non-free-firmware" >> /etc/apt/sources.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg curl && \
    rm -rf /var/lib/apt/lists/*

ENV PATH="/opt/venv/bin:/usr/bin:${PATH}"
ENV HF_ENDPOINT=https://hf-mirror.com

WORKDIR /app

# 用 uv 管理依赖。虚拟环境放在 /opt/venv，而不是 /app/.venv：
# docker-compose 会把 ./backend 绑挂到 /app，放在 /app 下会被宿主机目录盖掉。
RUN pip install --no-cache-dir -i ${PIP_INDEX} uv
ENV UV_PYTHON_DOWNLOADS=never \
    UV_LINK_MODE=copy \
    UV_DEFAULT_INDEX=${PIP_INDEX}

# 先只复制依赖声明，利用层缓存。
# 先导出锁定版本再 uv pip install，这样 PIP_INDEX 镜像源对国内网络依然生效。
COPY ./backend/pyproject.toml ./backend/uv.lock /tmp/deps/
RUN cd /tmp/deps && \
    uv venv /opt/venv && \
    uv export --frozen --no-dev --no-hashes --no-emit-project -o requirements.lock && \
    VIRTUAL_ENV=/opt/venv uv pip install -r requirements.lock && \
    rm -rf /tmp/deps

# 再复制应用代码（频繁变动不影响依赖缓存层）
COPY ./backend /app

CMD ["python", "main.py"]

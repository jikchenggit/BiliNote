---
title: BiliNote 部署笔记
aliases:
  - BiliNote Deployment Guide
  - BiliNote 本地部署
tags:
  - 部署/Docker
  - 工具/AI视频笔记
  - 项目/BiliNote
version: v2.4.4
repo: https://github.com/jikchenggit/BiliNote
date: 2026-11-30
status: ready
---

# BiliNote 部署笔记

> [!abstract] 项目简介
> **BiliNote**（当前版本 `v2.4.4`）是一款开源 AI 视频笔记生成工具，支持 Bilibili、YouTube、抖音、快手及本地视频，自动提取字幕/音频转写并调用大模型（OpenAI / DeepSeek / Qwen 等）生成结构化 Markdown 笔记，支持自动截图、原片时间戳跳转与基于 RAG 的 AI 问答。
> - 源码仓库：[jikchenggit/BiliNote（master 分支）](https://github.com/jikchenggit/BiliNote/tree/refs/heads/master)（fork 自上游 [JefferyHcool/BiliNote](https://github.com/JefferyHcool/BiliNote)）
> - 在线文档：[docs.bilinote.app](https://docs.bilinote.app/)

---

## 一、部署方式选型

| 部署方式 | 推荐场景 | 访问地址 | FFmpeg / 环境依赖 | 特点 |
| :--- | :--- | :--- | :--- | :--- |
| **Docker 预构建镜像** | 绝大多数用户 / 服务器（==最推荐==） | `http://localhost` (80) | 镜像内置 | 免本地编译，拉取 `ghcr.io` 即用，国内通常比 `docker.io` 更稳 |
| **Docker Compose (CPU)** | 需要改代码、定制配置或本地构建 | `http://localhost:3015` | 镜像内置 | 三容器架构（Nginx + Frontend + Backend），目录直接绑挂宿主机 |
| **Docker Compose (GPU)** | 拥有 NVIDIA 显卡，需本地跑 `medium`/`large-v3` Whisper | `http://localhost:3015` | 需 CUDA ≥ 12.4 + Container Toolkit | 自动检测 CUDA 加速转写，回退 CPU |
| **源码部署** | 二次开发 / Apple Silicon 使用 `mlx-whisper` | `http://localhost:3015` | 需手动安装 Python 3.11 / Node 20 / pnpm 9 / FFmpeg | 启动灵活，支持热更新 |
| **桌面客户端** | 不想折腾 Docker 的个人用户 | 本地客户端 | 内置 | [GitHub Releases](https://github.com/jikchenggit/BiliNote/releases) 下载（Windows 路径==不能含中文==） |

### 架构对比

```mermaid
flowchart LR
    subgraph Single["单镜像部署 (ghcr.io / Dockerfile.complete)"]
        direction TB
        S_SUP["Supervisor"] --> S_NGX["Nginx (:80)"]
        S_SUP --> S_BE["FastAPI Backend (:8483)"]
        S_NGX -->|静态资源| S_FE["Frontend dist"]
        S_NGX -->|/api & /static| S_BE
    end

    subgraph Compose["Docker Compose 多容器部署"]
        direction TB
        C_NGX["bilinote-nginx (:APP_PORT -> 80)"] -->|"/"| C_FE["bilinote-frontend (:80)"]
        C_NGX -->|"/api & /static"| C_BE["bilinote-backend (:8483)"]
    end
```

---

## 二、方式一：Docker 预构建镜像一键部署（推荐）

直接拉取官方 `ghcr.io` 预构建单镜像，无需克隆源码：

```bash
# 1. 拉取最新镜像
docker pull ghcr.io/jikchenggit/bilinote:latest

# 2. 启动容器（挂载 4 个持久化数据卷）
docker run -d -p 80:80 \
  -v bilinote-data:/app/backend/data \
  -v bilinote-config:/app/backend/config \
  -v bilinote-static:/app/backend/static \
  -v bilinote-models:/app/backend/models \
  --restart unless-stopped \
  --name bilinote \
  ghcr.io/jikchenggit/bilinote:latest
```

- 默认访问地址：`http://localhost`（如需更换宿主机端口，把 `-p 80:80` 改为如 `-p 8080:80`）。
- 如需覆盖默认环境变量，可追加 `-e TRANSCRIBER_TYPE=groq` 或 `--env-file .env`。

> [!danger] 挂载卷避坑（必看）
> **切勿**使用 `-v 卷名:/app/backend` 挂载整个后端目录！命名卷会在首次启动时把旧镜像代码固化进卷里，后续 `docker pull` 升级镜像会被旧代码覆盖导致「升级不生效」。务必只挂上面 4 个子目录。

> [!tip] 如何升级到新版本
> ```bash
> docker pull ghcr.io/jikchenggit/bilinote:latest
> docker rm -f bilinote
> # 使用上面相同的 docker run 命令重新启动，数据和配置自动保留
> ```

---

## 三、方式二：Docker Compose 本地构建部署

### 1. 标准 CPU 部署

```bash
git clone https://github.com/jikchenggit/BiliNote.git
cd BiliNote

# 首次部署必须创建 .env，否则 BACKEND_PORT / APP_PORT 为空会导致启动失败
cp .env.example .env

# 构建并后台启动
docker-compose up --build -d
```

启动完成后访问：`http://localhost:3015`（由 `.env` 中的 `APP_PORT` 决定）。

### 2. NVIDIA GPU 加速部署（可选）

仅用于加速本地 **Faster Whisper** 转写（Groq / 必剪 / 快手等在线转写与 GPU 无关）。后端会自动检测 CUDA，无需修改代码。

> [!info] 宿主机前提条件
> 1. NVIDIA 显卡 + 较新驱动（**CUDA ≥ 12.4**），宿主机 `nvidia-smi` 正常输出。
> 2. 已安装 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)。
>
> 验证容器能否调用 GPU：
> ```bash
> docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
> ```

**切换 / 启动 GPU 编排：**

```bash
# 若已启动 CPU 栈，先停掉（两套 compose 共用容器名，数据保留在 ./backend 不丢失）
docker-compose down

# 构建并启动 GPU 栈（首次构建包含 CUDA 基础镜像 + torch，体积较大请耐心等待）
docker-compose -f docker-compose.gpu.yml up --build -d
```

**验证 GPU 已生效：**

```bash
docker logs bilinote-backend | grep -i cuda
# 看到 "CUDA 可用，使用 GPU" 或转写时 nvidia-smi 出现 python 进程占显存即成功
```

---

## 四、方式三：源码本地部署

### 1. 环境准备

- **Python**：`3.10–3.12`（由 uv 自动管理，Docker 镜像内为 3.11）
- **uv**：Python 包与环境管理器
- **Node.js**：`20+`（Tailwind v4 / Vite 6 要求 Node 20+）
- **pnpm**：推荐 `9.15.0`（`pnpm 11+` 与 Node 20 不兼容）
- **FFmpeg**：必须安装并加入系统 `PATH`

```bash
# macOS
brew install ffmpeg

# Ubuntu / Debian
sudo apt install ffmpeg

# Windows：从 https://ffmpeg.org/download.html 下载并配置系统环境变量 PATH
```

### 2. 安装 uv

[uv](https://docs.astral.sh/uv/) 是 Astral 出品的 Python 包与环境管理器（Rust 编写，比 pip 快很多），后端依赖由它统一管理。选下面任一方式安装：

```bash
# Windows (PowerShell)
powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
# 或：winget install --id=astral-sh.uv -e   /   scoop install uv

# macOS / Linux
curl -LsSf https://astral.sh/uv/install.sh | sh
# 或（macOS）：brew install uv

# 通用：已有 Python 时
pip install uv        # 或 pipx install uv
```

安装后**重新打开终端**，验证：

```bash
uv --version          # 输出 uv x.y.z 即成功
```

> [!tip] 国内网络加速
> - uv 官方安装脚本托管在 GitHub/astral.sh，下载慢时可用 `pip install uv -i https://pypi.tuna.tsinghua.edu.cn/simple` 代替。
> - 依赖镜像：设置环境变量 `UV_DEFAULT_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple`（PowerShell：`$env:UV_DEFAULT_INDEX="..."`），或写入 `~/.config/uv/uv.toml`（Windows：`%APPDATA%\uv\uv.toml`）：
>   ```toml
>   [[index]]
>   url = "https://pypi.tuna.tsinghua.edu.cn/simple"
>   default = true
>   ```
> - Python 解释器由 uv 自动下载（来自 GitHub），网络不通时可先自行安装 Python 3.10–3.12，uv 会自动发现并使用。

> [!info] 升级 / 卸载
> `uv self update` 升级；通过 pip 安装的用 `pip install -U uv`。

### 3. 克隆与配置

```bash
git clone https://github.com/jikchenggit/BiliNote.git
cd BiliNote
cp .env.example .env
```

### 4. 启动后端（FastAPI + uv）

后端依赖由 uv 管理（`backend/pyproject.toml` + `backend/uv.lock`），无需手动建 venv / pip。

```bash
cd backend
uv sync                  # 自动创建 .venv，按 uv.lock 安装依赖（Python 3.10–3.12，缺失会自动下载）
uv run python main.py    # 默认监听 http://0.0.0.0:8483，无需手动 activate
```

> [!warning] 必须在 `backend/` 目录下执行
> `pyproject.toml` / `uv.lock` 在 `backend/` 里，不在仓库根目录。在根目录运行会报 `error: No pyproject.toml found in current directory or any parent directory`。
> 要么先 `cd backend`，要么在任意位置用 `uv sync --project backend` / `uv run --project backend python backend/main.py`。

> [!tip] uv 常用命令
> - GPU 检测依赖：`uv sync --extra gpu`；桌面端打包：`uv sync --group build`
> - 跑测试：`uv run pytest`；加依赖：`uv add <pkg>`

### 5. 启动前端（Vite + React 19）

```bash
cd BillNote_frontend
pnpm install
pnpm dev
# 默认访问 http://localhost:3015
```

> [!tip] Windows 快捷启动脚本
> 项目根目录自带 `run.bat`，会自动执行 `uv sync` 并用 `uv run` 启动后端，再启动前端并打开浏览器（不再依赖 Conda 环境）。

---

### 6. 使用本地 GPU（以 RTX 3090 为例）

本项目只有 **本地 Faster-Whisper 转写** 会用到 GPU。后端通过 `torch.cuda.is_available()` 判断：为真则用 `cuda + float16`，否则自动回退 CPU（`app/utils/env_checker.py`、`app/transcriber/whisper.py`）。所以要点只有一个：==环境里要有「带 CUDA 的 torch」==，而默认依赖里没有 torch，需要额外安装。

> [!info] 3090 的前提
> RTX 3090（Ampere，24GB 显存）完全满足要求，可放心使用 `large-v3`。需要：
> - 较新的 NVIDIA 驱动，`nvidia-smi` 能正常输出（驱动支持 CUDA ≥ 12.4）；
> - **不需要**单独安装 CUDA Toolkit，torch 的 pip 包自带 CUDA 运行库；
> - ctranslate2 4.6.0 需要 CUDA 12 + cuDNN 9，下面的步骤会由 torch 依赖一并装好。

**① 安装带 CUDA 的 torch**

先确认驱动：

```bash
nvidia-smi              # 能看到 GeForce RTX 3090 即可
```

*Linux*：PyPI 上的 torch 2.6.0 默认就是 CUDA 12.4 构建，直接装 `gpu` extra：

```bash
cd backend
uv sync --python 3.11 --extra gpu
```

*Windows*：PyPI 上的 torch 是 **CPU 版**，必须从 PyTorch 官方源装 CUDA 版，并且之后==启动要加 `--no-sync`==，否则 `uv run` 会按锁文件把它换回 CPU 版：

```powershell
cd backend
uv sync --python 3.11
uv pip install torch==2.6.0 --index-url https://download.pytorch.org/whl/cu124
uv run --no-sync python main.py
```

**② 验证 GPU 可用**

```bash
uv run --no-sync python -c "import torch; print(torch.__version__, torch.cuda.is_available(), torch.cuda.get_device_name(0))"
# 期望：2.6.0+cu124 True NVIDIA GeForce RTX 3090
```

（Linux 上不用 `--no-sync`，直接 `uv run` 即可，下同。）

**③ 在前端选择 GPU 转写**

- 「设置 → 音频转写配置」→ 引擎选 **Faster Whisper（本地）**，模型可选 `large-v3`（首次会从 `HF_ENDPOINT` 下载约 3GB）。
- 启动后端时日志出现 `CUDA 可用，使用 GPU` 即生效；转写时另开终端 `nvidia-smi` 应能看到 python 进程占用显存。

> [!warning] Linux 上 `Could not load library libcudnn*` / `libcublas.so.12 not found`
> ctranslate2 找不到 torch 自带的 CUDA 库时，需要把它们加入 `LD_LIBRARY_PATH`：
> ```bash
> export LD_LIBRARY_PATH=$(python3 - <<'EOF'
> import os, nvidia.cublas.lib, nvidia.cudnn.lib
> print(os.path.dirname(nvidia.cublas.lib.__file__) + ":" + os.path.dirname(nvidia.cudnn.lib.__file__))
> EOF
> ):$LD_LIBRARY_PATH
> ```
> 需在 `uv run python` 的同一环境里执行；用 systemd 时见下一节，直接写进 `Environment=`。

> [!note] 说明
> 以上命令基于仓库的依赖锁定（torch 2.6.0 / ctranslate2 4.6.0）整理，我没有在 3090 上实机跑过；若 `torch.cuda.is_available()` 为 `False`，优先检查驱动、是否装成了 CPU 版 torch（Windows 最常见）。

### 7. 配置 systemd 守护进程（Linux）

用 systemd 让后端开机自启、崩溃自动重启，并统一用 `journalctl` 看日志。以下假设：项目在 `/opt/BiliNote`，运行用户为 `bilinote`（可换成你自己的用户），已按上文执行过 `uv sync`。

**① 固定 Python 并安装依赖（让 venv 路径可预期）**

```bash
cd /opt/BiliNote/backend
uv sync --python 3.11 --extra gpu      # 没有 GPU 去掉 --extra gpu
ls .venv/bin/python                    # 确认存在
```

**② 创建后端服务** `/etc/systemd/system/bilinote-backend.service`

```ini
[Unit]
Description=BiliNote Backend (FastAPI)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=bilinote
Group=bilinote
WorkingDirectory=/opt/BiliNote/backend
# .env 在项目根目录；前面加 - 表示文件不存在也不报错
EnvironmentFile=-/opt/BiliNote/.env
Environment=PYTHONUNBUFFERED=1
# 直接用 venv 里的 python，运行时不依赖 uv，也不会触发重新同步
ExecStart=/opt/BiliNote/backend/.venv/bin/python main.py
# 使用 GPU 时，让 ctranslate2 找到 torch 自带的 CUDA 库（路径中的 python3.11 要和 venv 一致；无 GPU 可删掉这行）
Environment=LD_LIBRARY_PATH=/opt/BiliNote/backend/.venv/lib/python3.11/site-packages/nvidia/cublas/lib:/opt/BiliNote/backend/.venv/lib/python3.11/site-packages/nvidia/cudnn/lib
Restart=on-failure
RestartSec=5
# 模型下载 / 大视频转写耗时长，放宽停止超时
TimeoutStopSec=30
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

> [!tip] 前置准备
> ```bash
> sudo useradd -r -m -s /usr/sbin/nologin bilinote          # 创建专用用户（已有用户可跳过）
> sudo chown -R bilinote:bilinote /opt/BiliNote              # 后端要写数据库、截图、模型缓存
> sudo apt install -y ffmpeg                                 # 后端依赖 ffmpeg
> ```
> 若 `.env` 里 `FFMPEG_BIN_PATH` 留空，需保证 `ffmpeg` 在 systemd 的 PATH 中（`/usr/bin/ffmpeg` 即可）。

**③ 启用并查看状态**

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now bilinote-backend    # 开机自启并立即启动
sudo systemctl status bilinote-backend          # 状态
journalctl -u bilinote-backend -f               # 实时日志（应看到 CUDA 可用，使用 GPU）
curl http://127.0.0.1:8483/api/sys_health       # 健康检查
```

常用管理：`sudo systemctl restart bilinote-backend`、`stop`、`disable`。更新代码后：`git pull && cd backend && uv sync --python 3.11 --extra gpu && sudo systemctl restart bilinote-backend`。

**④ 前端：构建静态文件 + nginx 托管（生产推荐，无需为前端再建服务）**

```bash
cd /opt/BiliNote/BillNote_frontend
pnpm install --frozen-lockfile
DOCKER_BUILD=1 pnpm build                        # 产物在 dist/，与 Docker 镜像构建方式一致
sudo mkdir -p /var/www/bilinote && sudo cp -r dist/* /var/www/bilinote/

# 复用仓库自带的单机版 nginx 配置（/api、/static 已代理到 127.0.0.1:8483）
sudo cp /opt/BiliNote/nginx/standalone.conf /etc/nginx/conf.d/bilinote.conf
sudo sed -i 's#/usr/share/nginx/html#/var/www/bilinote#' /etc/nginx/conf.d/bilinote.conf
sudo nginx -t && sudo systemctl reload nginx
```

访问 `http://服务器IP/`。若默认站点占用 80 端口，先删除 `/etc/nginx/sites-enabled/default`，或把配置里的 `listen 80;` 改成其它端口。

> [!faq]- 服务起不来 / 反复重启怎么排查
> - `journalctl -u bilinote-backend -n 100 --no-pager` 看报错。
> - `status=203/EXEC`：`ExecStart` 路径不存在，确认 `.venv/bin/python` 已创建且运行用户有读取/执行权限。
> - `Permission denied` 写数据库或模型目录：执行 `chown -R bilinote:bilinote /opt/BiliNote`。
> - GPU 报 `libcudnn` / `libcublas` 找不到：核对 `LD_LIBRARY_PATH` 里的 `python3.11` 与 `ls .venv/lib/` 是否一致。
> - 改了 `.env` 后需 `sudo systemctl restart bilinote-backend` 才会生效。

## 五、环境变量与核心配置速查

配置文件为根目录 `.env`（由 `.env.example` 复制而来）：

| 变量名 | 默认值 | 生效时机 | 说明 |
| :--- | :--- | :--- | :--- |
| `APP_PORT` | `3015` | 运行时 | Docker Compose 对外暴露的 Nginx 端口 |
| `BACKEND_PORT` | `8483` | 运行时 | FastAPI 后端监听端口 |
| `BACKEND_HOST` | `0.0.0.0` | 运行时 | 后端监听地址，不建议修改 |
| `VITE_API_BASE_URL` | `http://127.0.0.1:8483` | ==构建时== | 开发环境前端直连后端地址；Docker 下走 Nginx 代理 |
| `VITE_SCREENSHOT_BASE_URL` | `http://127.0.0.1:8483/static/screenshots` | ==构建时== | 视频截图访问地址 |
| `TRANSCRIBER_TYPE` | `fast-whisper` | 运行时 | 转写引擎：`fast-whisper` / `bcut` / `kuaishou` / `groq` / `mlx-whisper`（仅 Apple Silicon） |
| `WHISPER_MODEL_SIZE` | `tiny` | 运行时 | 本地 Whisper 模型尺寸，默认 `tiny` (~75MB)；`medium` (~1.5GB) 及以上建议容器内存调至 `8g+` |
| `GROQ_TRANSCRIBER_MODEL` | `whisper-large-v3-turbo` | 运行时 | 使用 Groq 在线转写时的默认模型 |
| `HF_ENDPOINT` | `https://hf-mirror.com` | 运行时 | HuggingFace 模型下载源，默认走国内镜像；可改为 `https://huggingface.co` |
| `FFMPEG_BIN_PATH` | 空 | 运行时 | Docker 已内置留空即可；源码部署若未配 PATH 可填绝对路径 |
| `HTTP_PROXY` / `HTTPS_PROXY` | 空 | 运行时 | 代理兜底配置（容器访问宿主机代理可用 `http://host.docker.internal:7890`） |
| `DASHSCOPE_API_KEY` | 空 | 运行时 | 旁路二开模块（VLM 框选问答 & 演进 Wiki）使用的阿里云百炼 API Key；留空不影响原版启动 |
| `VLM_MODEL` | `qwen3-vl-plus` | 运行时 | 框选截图视觉问答模型 |
| `FAST_LLM` | `qwen-plus` | 运行时 | Wiki 导航问答与 Evolve 异步反哺模型 |
| `DEEP_LLM` | `qwen-max` | 运行时 | 课件 Ingest 编译与 Lint 全局巡检模型 |
| `WIKI_STORE_DIR` | `./data/wiki_store` | 运行时 | 自演进 Wiki 知识库落盘目录（Compose 默认挂载 `/app/data/wiki_store`） |

> [!warning] 两类重要提醒
> 1. **原版 LLM API Key 请在前端录入**：部署完成后从「模型供应商」页面添加并持久化到 SQLite；唯有**旁路二开模块**（`/api/ext/*`）从 `.env` 读取 `DASHSCOPE_API_KEY`。
> 2. **区分构建时与运行时变量**：修改 `VITE_*` 必须执行 `docker-compose build frontend && docker-compose up -d` 重新打包，仅 `restart` 不会生效；其他后端变量改完 `docker-compose up -d` 即可。

---

## 六、首次启动初始化清单

部署跑通后，按以下顺序在 Web 界面完成初始化：

- [ ] 打开 Web 页面（单镜像 `http://localhost`，Compose/源码 `http://localhost:3015`）
- [ ] 进入 **设置 → 模型供应商**：添加至少一个 LLM（OpenAI / DeepSeek / Qwen 等）并填入 API Key，测试连通性
- [ ] 进入 **设置 → 音频转写配置**：确认转写引擎（无 GPU 推荐 `fast-whisper (tiny)` 或在线 `bcut` / `groq`；有 NVIDIA GPU 可切 `medium` / `large-v3`）
- [ ] （可选）进入 **设置 → 下载配置**：
  - 如需下载 YouTube 或访问海外模型接口，配置**全局代理**（一处配置同时作用于 AI 模型、Groq、YouTube 和 HuggingFace 下载）
  - 如需稳定抓取 B 站高画质/字幕，配置或通过浏览器插件一键同步 Cookie
- [ ] 提交一个短测试视频，确认转写与笔记生成全流程畅通

---

## 七、数据持久化与重置

| 数据内容 | 单镜像（命名卷） | Docker Compose（宿主机绑挂） |
| :--- | :--- | :--- |
| SQLite 数据库（供应商 Key、历史记录） | `bilinote-data` → `/app/backend/data/bili_note.db` | `./backend/bili_note.db` |
| 转写器运行时配置 / Cookie | `bilinote-config` → `/app/backend/config` | `./backend/config/transcriber.json` |
| 笔记视频截图 | `bilinote-static` → `/app/backend/static` | `./backend/static/screenshots/` |
| Whisper 模型缓存 | `bilinote-models` → `/app/backend/models` | `./backend/models/` |
| 上传的本地视频 | 容器内 `/app/backend/uploads` | `./backend/uploads/` |
| 自演进 Wiki 知识库（`raw/`、`wiki/`） | `bilinote-data` → `/app/backend/data/wiki_store` | `./data/wiki_store/` → `/app/data/wiki_store` |

**彻底重置（Compose 模式）：**

```bash
docker-compose down
rm -f backend/bili_note.db backend/config/transcriber.json
# 如需一并清空自演进 Wiki，再执行：rm -rf data/wiki_store
```

---

## 八、旁路扩展功能配置与使用（VLM 框选问答 + 自演进 Wiki）

仓库已按低侵入旁路模式集成两项扩展能力：==1080p 视频暂停局部框选视觉问答（VLM）== 与 ==Karpathy 编译式自演进课程 Wiki==。

### 1. 配置百炼 API Key

在项目根目录 `.env` 中填入阿里云百炼密钥（支持 OpenAI 兼容协议，默认接入北京节点 `https://dashscope.aliyuncs.com/compatible-mode/v1`）：

```env
DASHSCOPE_API_KEY=sk-替换为你的阿里云百炼密钥
VLM_MODEL=qwen3-vl-plus
FAST_LLM=qwen-plus
DEEP_LLM=qwen-max
```

> [!tip] 生效与反代说明
> - 修改 `.env` 后重启后端生效：`docker-compose up -d`（systemd 部署执行 `sudo systemctl restart bilinote-backend`）。
> - 单镜像部署可在 `docker run` 时通过 `-e DASHSCOPE_API_KEY=sk-...` 传入。
> - 仓库内置 Nginx（`nginx/default.conf`、`nginx/standalone.conf`）已配置 `client_max_body_size 10G;`、`proxy_read_timeout 600s;` 及 `/uploads/` 同源反代（确保 `<video crossOrigin="anonymous">` 截图不跨域）。若外层还套了 **Lucky / 外层 Nginx** 反代，记得把外层的请求体大小限制同步调大或不限制。

### 2. 日常使用流程

1. **上传视频生成基础笔记与导图**
   - 本地课程视频可直接上传 `.mp4`（可先配合 `pyVideoTrans` 生成字幕），原版流程照常生成图文笔记与右侧 **「思维导图」**。
2. **提交课件构建初始 Wiki（Ingest）**
   - 点击笔记顶部操作栏的 **「演进 Wiki」** 按钮切换到 Wiki 视图。
   - 点击 **「上传课件(Ingest)」** 上传 `.pptx` / `.pdf` / `.md` / `.txt` 讲义；原件归档到 `wiki_store/raw/`，后台由 `qwen-max` 自动编译为带 `[[双链]]` 的词条写入 `wiki/pages/*.md` 并刷新 `index.md` 与 `log.md`。
3. **暂停框选局部画面提问（VLM + 自动演进）**
   - 在笔记详情页顶部展开 **「视频播放器 & 暂停框选视觉问答 (VLM)」**：
     - 本地上传的任务会自动加载视频；
     - 在线链接任务（B 站 / YouTube 等）也可点击右上角 **「加载本地视频」** 选择本机 `.mp4`。
   - 播放到报错界面或关键板书处，点击 **「暂停框选提问」**，鼠标拖拽框选局部区域，输入问题后提交。
   - 系统自动按原片物理分辨率裁切并携带当前时间点前后 ±30 秒字幕与相关 Wiki 词条调用 `qwen3-vl-plus` 解答；**回答会自动写入右侧「AI 问答」聊天面板并展开显示**，同时后台异步将有价值的排错经验反哺写入 Wiki 词条（Evolve）。
4. **跨章节问答与一致性质检（Lint）**
   - 在 **「演进 Wiki」** 底部输入框可直接跨章节提问（先读 `index.md` 定位词条再综合解答，并异步反哺）。
   - 定期点击 **「Lint 自检」**，由 `qwen-max` 巡检词条矛盾并补齐悬空 `[[双链]]` 页面，所有变更记录在 **「演进日志」**（`log.md`）中。

### 3. 旁路接口速查

| 方法与路径 | 说明 |
| :--- | :--- |
| `POST /api/ext/wiki/ingest` | 上传 `.pptx` / `.pdf` / `.md` / `.txt` 课件并后台编译词条 |
| `POST /api/ext/vlm/ask-frame` | 接收裁切图 Base64 + 时间戳 + 字幕上下文，调用 VLM 解答并异步反哺 Wiki |
| `GET /api/ext/wiki/overview` | 获取 `index.md`、`log.md`、词条列表与原始课件列表 |
| `GET /api/ext/wiki/page/{slug}` | 读取指定 Wiki 词条 Markdown 正文 |
| `POST /api/ext/wiki/query` | Index-First 跨章节导航问答并异步反哺 |
| `POST /api/ext/wiki/lint` | 触发全局一致性巡检与悬空词条补全 |

---

## 九、常见问题排查（FAQ）

> [!faq]- 1. 国内 `docker-compose build` 拉取基础镜像超时（`dial tcp ... i/o timeout`）
> 三种解决方案（按推荐顺序）：
> 1. **直接用预构建镜像**：放弃本地 build，改用方式一的 `docker pull ghcr.io/jikchenggit/bilinote:latest`。
> 2. **配置 Docker 镜像加速**：在 `~/.docker/daemon.json`（Linux 为 `/etc/docker/daemon.json`）添加可用加速源并重启 Docker：
>    ```json
>    {
>      "registry-mirrors": ["https://docker.m.daocloud.io"]
>    }
>    ```
> 3. **构建时指定 `BASE_REGISTRY`**：
>    ```bash
>    BASE_REGISTRY=docker.m.daocloud.io docker-compose build
>    docker-compose up -d
>    ```
>    也可写入 `.env`：`echo 'BASE_REGISTRY=docker.m.daocloud.io' >> .env`（GPU 镜像需确保所选源支持 `nvidia/cuda` 命名空间）。

> [!faq]- 2. 容器不断重启 / 状态一直显示 `unhealthy`
> 查看后端启动日志：
> ```bash
> docker logs -f bilinote-backend
> ```
> 后端正常启动会依次打印 `[startup 1/5]` 到 `[startup 5/5] 启动完成`：
> - **卡在 `[startup 3/5]`**：检查 `.env` 中 `TRANSCRIBER_TYPE` 是否写错（Linux/Docker 不能用 `mlx-whisper`，请改 `fast-whisper` 或 `groq`）。
> - **首次跑视频容器被杀（OOM）**：`docker-compose.yml` 默认 `mem_limit: 4g`。先将 `WHISPER_MODEL_SIZE` 保持为 `tiny` 跑通；若需用 `medium` 及以上模型，请把 `mem_limit` 调大至 `8g` 以上。

> [!faq]- 3. 前端打开是空白页或报错 `502 Bad Gateway`
> 通常是 Nginx 已启动但后端尚未通过健康检查。执行 `docker ps` 查看 `bilinote-backend` 是否为 `(healthy)`；若长期 `(unhealthy)`，按上方第 2 条查看后端日志排查。

> [!faq]- 4. 修改 `.env` 后配置没有生效
> - 修改 `VITE_*` 前端变量：必须重新构建前端 `docker-compose build frontend && docker-compose up -d`。
> - 修改后端变量：执行 `docker-compose up -d` 重建容器生效（单镜像版需在 `docker run` 时通过 `-e` 或 `--env-file` 传入）。

> [!faq]- 5. GPU 部署起来了但没有走显卡加速
> 依次检查：
> 1. 宿主机执行 `nvidia-smi` 确认驱动正常且 CUDA 版本 ≥ 12.4；
> 2. 运行 `docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi` 确认 NVIDIA Container Toolkit 已就绪；
> 3. 检查 `docker logs bilinote-backend` 是否有 CUDA / cuDNN 相关报错；
> 4. 确认前端「音频转写配置」中选择的是 **Faster Whisper（本地）**。


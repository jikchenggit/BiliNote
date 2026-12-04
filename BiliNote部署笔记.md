---
title: BiliNote 部署笔记
aliases:
  - BiliNote Deployment Guide
  - BiliNote 本地部署
tags:
  - 部署/Docker
  - 工具/AI视频笔记
  - 项目/BiliNote
version: v3.0.0
repo: https://github.com/jikchenggit/BiliNote
date: 2026-12-04
status: ready
---

# BiliNote 部署笔记

> [!abstract] 项目简介
> **BiliNote**（当前增强版 `v3.0.0`）是一款开源 AI 视频笔记与课程知识库学习平台，支持 Bilibili、YouTube、抖音、快手及本地视频批量导入，集成：
> - **课程 → 章节工作台**：左侧导航直接嵌套一级课程目录、分离上传暂存与一键「生成课程」、全高 1080p 视频播放、暂停框选视觉问答 (VLM)、全屏右上角悬浮跟随思维导图、**N:M 视频-课件多对多绑定**（HTTP 206 流式秒开 PDF）、**独立画布关联看板**（搜索定位 / 状态过滤 / 拖拽绑定与解绑 / 视频与课件替换）。
> - **自演进 Obsidian 风格 LLM Wiki**：按课程隔离或**全局共享**知识库（零嵌入 BM25F + PPR），PDF 课件优先经 **MinerU（在线 / 本地双模式）**转 Markdown、课件暂存/批量摄入、视频笔记自动入库、随视频进度自动打开对应 `[[双链]]` 词条、后台 job 化 Lint 巡检、矛盾人工裁定与一键导出 Obsidian `.zip`。
> - **运维与数据闭环**：全局后台任务进度中心（视频 / Wiki / 知识库 / 备份统一聚合）、消息中心（已读归档）、**视频与课件替换**（`replace-video` / `replace-pdf` 两段式预览确认 / `replace-pdf-asset` 资产级 N:M 绑定整体迁移）、知识库清理/导出/导入、3 档范围（`config` / `courses` / `all`）应用备份/还原/系统初始化、以及 Linux 一键源码部署与 systemd 运维脚本。
> - **多模型角色分工 & 角色鉴权**：内置 OpenAI / DeepSeek / Qwen / Claude / Gemini / Groq / Ollama / **MiniMax Token Plan**，支持按 VLM / Wiki 编译 / Wiki 对话分别指定模型；提供**管理者与学员分离邮箱鉴权**、批量辅助注册、学员评论与 AI 诊断分析。
> - 完整需求与架构规格：[PROJECT_REQUIREMENTS.md](./PROJECT_REQUIREMENTS.md)
> - 源码仓库：[jikchenggit/BiliNote（master 分支）](https://github.com/jikchenggit/BiliNote/tree/refs/heads/master)（fork 自上游 [JefferyHcool/BiliNote](https://github.com/JefferyHcool/BiliNote)）
> - 在线文档：[docs.bilinote.app](https://docs.bilinote.app/)

---

## 一、部署方式选型

| 部署方式 | 推荐场景 | 访问地址 | FFmpeg / 环境依赖 | 特点 |
| :--- | :--- | :--- | :--- | :--- |
| **Docker 预构建镜像** | 绝大多数用户 / 服务器（==最推荐==） | `http://localhost` (80) | 镜像内置 | 免本地编译，直接从 Docker Hub 拉取 `jikcheng/bilinote:latest` 即用 |
| **Docker Compose (CPU)** | 需要改代码、定制配置或本地构建 | `http://localhost:3015` | 镜像内置 | 三容器架构（Nginx + Frontend + Backend），目录直接绑挂宿主机 |
| **Docker Compose (GPU)** | 拥有 NVIDIA 显卡，需本地跑 `medium`/`large-v3` Whisper | `http://localhost:3015` | 需 CUDA ≥ 12.4 + Container Toolkit | 自动检测 CUDA 加速转写，回退 CPU |
| **源码部署** | 二次开发 / Apple Silicon 使用 `mlx-whisper` | `http://localhost:3015` | 需手动安装 Python 3.11 / Node 20 / pnpm 9 / FFmpeg | 启动灵活，支持热更新 |
| **桌面客户端** | 不想折腾 Docker 的个人用户 | 本地客户端 | 内置 | [GitHub Releases](https://github.com/jikchenggit/BiliNote/releases) 下载（Windows 路径==不能含中文==） |

### 架构对比

```mermaid
flowchart LR
    subgraph Single["单镜像部署 (Docker Hub / Dockerfile.complete)"]
        direction TB
        S_SUP["Supervisor"] --> S_NGX["Nginx (:80)"]
        S_SUP --> S_BE["FastAPI Backend (:8483)"]
        S_NGX -->|静态资源| S_FE["Frontend dist"]
        S_NGX -->|"/api /static /uploads"| S_BE
    end

    subgraph Compose["Docker Compose 多容器部署"]
        direction TB
        C_NGX["bilinote-nginx (:APP_PORT -> 80)"] -->|"/"| C_FE["bilinote-frontend (:80)"]
        C_NGX -->|"/api /static /uploads"| C_BE["bilinote-backend (:8483)"]
    end
```

---

## 二、方式一：Docker 预构建镜像一键部署（推荐）

直接拉取 Docker Hub 预构建单镜像，无需克隆源码：

```bash
# 1. 拉取最新镜像
docker pull jikcheng/bilinote:latest

# 2. 启动容器（挂载 4 个持久化数据卷）
docker run -d -p 80:80 \
  -v bilinote-data:/app/backend/data \
  -v bilinote-config:/app/backend/config \
  -v bilinote-static:/app/backend/static \
  -v bilinote-models:/app/backend/models \
  --restart unless-stopped \
  --name bilinote \
  jikcheng/bilinote:latest
```

- 默认访问地址：`http://localhost`（如需更换宿主机端口，把 `-p 80:80` 改为如 `-p 8080:80`）。
- 如需覆盖默认环境变量，可追加 `-e TRANSCRIBER_TYPE=groq` 或 `--env-file .env`。

> [!danger] 挂载卷避坑（必看）
> **切勿**使用 `-v 卷名:/app/backend` 挂载整个后端目录！命名卷会在首次启动时把旧镜像代码固化进卷里，后续 `docker pull` 升级镜像会被旧代码覆盖导致「升级不生效」。务必只挂上面 4 个子目录。

> [!tip] 如何升级到新版本
> ```bash
> docker pull jikcheng/bilinote:latest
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

仅用于加速本地 **Faster Whisper** 转写（Groq / 必剪 / 快手等在线转写与 GPU 无关）。仓库自带 `docker-compose.gpu.yml` 已配置好 `deploy.resources.reservations.devices` 自动透传显卡，后端会自动检测 CUDA，无需修改代码。

> [!info] 宿主机前提条件
> 1. NVIDIA 显卡 + 较新驱动（**CUDA ≥ 12.4**），宿主机 `nvidia-smi` 正常输出。
> 2. 已安装并配置好 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)（安装后执行 `sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker`）。

**使用 `docker-compose` 启动 / 切换 GPU 编排：**

```bash
# 若已启动 CPU 栈，先停掉（两套 compose 共用容器名，数据保留在 ./backend 与 ./data 不丢失）
docker-compose down

# 构建并后台启动 GPU 栈（首次构建包含 CUDA 基础镜像 + torch，体积较大请耐心等待）
docker-compose -f docker-compose.gpu.yml up --build -d
```

**验证容器内 GPU 已生效（全程使用 `docker-compose`）：**

```bash
# 1. 检查容器内能否识别到显卡
docker-compose -f docker-compose.gpu.yml exec backend nvidia-smi

# 2. 检查后端日志是否已启用 CUDA
docker-compose -f docker-compose.gpu.yml logs backend | grep -i cuda
# 看到 "CUDA 可用，使用 GPU" 或转写时 nvidia-smi 出现 python 进程占显存即成功
```

常用运维（与标准版一致，加上 `-f docker-compose.gpu.yml`）：

```bash
docker-compose -f docker-compose.gpu.yml ps          # 查看状态
docker-compose -f docker-compose.gpu.yml logs -f     # 实时日志
docker-compose -f docker-compose.gpu.yml restart     # 重启服务
docker-compose -f docker-compose.gpu.yml down        # 停止并移除容器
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

### 7. Linux 一键源码部署与 systemd 运维（推荐）

仓库内置了面向 Ubuntu / Debian 的一键部署脚本 `scripts/deploy-linux.sh`、systemd 单元模板 `scripts/bilinote-backend.service.template` 与统一运维脚本 `scripts/bilinote-ctl.sh`（默认部署路径 `/home/bilinote/BiliNote`，默认运行用户 `bilinote`）。

#### 方式 A：一键脚本部署（推荐）

```bash
# 1. 克隆仓库到默认路径（也可放在任意目录，通过 --dir 指定）
git clone https://github.com/jikchenggit/BiliNote.git /home/bilinote/BiliNote
cd /home/bilinote/BiliNote

# 2. 执行一键部署（自动检测 ffmpeg/uv/node>=20/pnpm 9.x/nginx、自动识别 NVIDIA GPU、
#    清理 .env 行内注释、构建前端至 /var/www/bilinote、安装 systemd 与 Nginx 并执行健康检查）
sudo bash scripts/deploy-linux.sh --auto-install

# 如需自定义路径、用户、端口或强制开启/关闭 GPU：
# sudo bash scripts/deploy-linux.sh --dir /home/bilinote/BiliNote --user bilinote --port 80 --gpu auto
```

#### 日常运维（`scripts/bilinote-ctl.sh`）

```bash
sudo bash scripts/bilinote-ctl.sh status      # 查看后端 systemd 与 Nginx 运行状态
sudo bash scripts/bilinote-ctl.sh health      # 检查服务、/api/sys_health 与 GPU 状态
sudo bash scripts/bilinote-ctl.sh logs -f     # 实时查看后端日志（支持透传 journalctl 参数）
sudo bash scripts/bilinote-ctl.sh restart     # 重启后端并重载 Nginx
sudo bash scripts/bilinote-ctl.sh update      # 一键 git pull + uv sync + 重建前端 + 重启验证
sudo bash scripts/bilinote-ctl.sh start|stop  # 启动 / 停止服务
sudo bash scripts/bilinote-ctl.sh uninstall   # 卸载 systemd 服务与 Nginx 配置（保留仓库与数据）
```

> [!tip] PDF / 视频流式加速已内置
> `scripts/deploy-linux.sh` 生成的 `/etc/nginx/conf.d/bilinote.conf` 已为 `/api/ext/wiki/raw/` 与 `/uploads/` 开启 `proxy_buffering off; proxy_request_buffering off;`，配合后端选择性 GZip 与 HTTP `206 Partial Content`，新窗口打开大体积 PDF 可首屏秒开。

#### 方式 B：手动配置 systemd 与 Nginx（参考）

如需完全手动部署，可参考以下步骤（默认路径 `/home/bilinote/BiliNote`，用户 `bilinote`）：

**① 固定 Python 并安装依赖（让 venv 路径可预期）**

```bash
cd /home/bilinote/BiliNote/backend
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
WorkingDirectory=/home/bilinote/BiliNote/backend
# .env 在项目根目录；前面加 - 表示文件不存在也不报错
EnvironmentFile=-/home/bilinote/BiliNote/.env
Environment=PYTHONUNBUFFERED=1
# 直接用 venv 里的 python，运行时不依赖 uv，也不会触发重新同步
ExecStart=/home/bilinote/BiliNote/backend/.venv/bin/python main.py
# 使用 GPU 时，让 ctranslate2 找到 torch 自带的 CUDA 库（路径中的 python3.11 要和 venv 一致；无 GPU 可删掉这行）
Environment=LD_LIBRARY_PATH=/home/bilinote/BiliNote/backend/.venv/lib/python3.11/site-packages/nvidia/cublas/lib:/home/bilinote/BiliNote/backend/.venv/lib/python3.11/site-packages/nvidia/cudnn/lib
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
> sudo chown -R bilinote:bilinote /home/bilinote/BiliNote              # 后端要写数据库、截图、模型缓存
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
cd /home/bilinote/BiliNote/BillNote_frontend
pnpm install --frozen-lockfile
DOCKER_BUILD=1 pnpm build                        # 产物在 dist/，与 Docker 镜像构建方式一致
sudo mkdir -p /var/www/bilinote && sudo cp -r dist/* /var/www/bilinote/

# 复用仓库自带的单机版 nginx 配置（/api、/static、/uploads 已代理到 127.0.0.1:8483）
sudo cp /home/bilinote/BiliNote/nginx/standalone.conf /etc/nginx/conf.d/bilinote.conf
sudo sed -i 's#/usr/share/nginx/html#/var/www/bilinote#' /etc/nginx/conf.d/bilinote.conf
sudo nginx -t && sudo systemctl reload nginx
```

访问 `http://服务器IP/`。若默认站点占用 80 端口，先删除 `/etc/nginx/sites-enabled/default`，或把配置里的 `listen 80;` 改成其它端口。

> [!faq]- 服务起不来 / 反复重启怎么排查
> - `journalctl -u bilinote-backend -n 100 --no-pager` 看报错。
> - `status=203/EXEC`：`ExecStart` 路径不存在，确认 `.venv/bin/python` 已创建且运行用户有读取/执行权限。
> - `Permission denied` 写数据库或模型目录：执行 `chown -R bilinote:bilinote /home/bilinote/BiliNote`。
> - GPU 报 `libcudnn` / `libcublas` 找不到：核对 `LD_LIBRARY_PATH` 里的 `python3.11` 与 `ls .venv/lib/` 是否一致。
> - 改了 `.env` 后需 `sudo systemctl restart bilinote-backend` 才会生效。
> - `ValueError: invalid literal for int() with base 10: '8483 # 后端端口'`：旧版 `.env` 把 `# 注释` 写在变量值同一行，systemd 的 `EnvironmentFile=` 不会剥离行内注释。请把注释挪到单独一行（或 `git pull` 后使用新版 `.env.example`；新版后端启动时也会自动忽略行内注释），然后 `sudo systemctl restart bilinote-backend`。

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
| `NOTE_OUTPUT_DIR` | `note_results` | 运行时 | 笔记 / 转写缓存与视频任务断点（`{task_id}.meta.json`）目录 |
| `OUT_DIR` | `./static/screenshots` | 运行时 | 截图输出目录 |
| `DATA_DIR` | `data` | 运行时 | 数据目录（`.env.example` 中的生产环境配置项） |
| `DATABASE_URL` | `sqlite:///bili_note.db` | 运行时 | SQLite 数据库路径（相对 `backend/` 工作目录） |
| `UPLOADS_DIR` | `uploads` | 运行时 | 本地视频上传目录（存储配置 `uploads_dir` 的环境变量兜底） |
| `WIKI_STORE_DIR` | `./data/wiki_store` | 运行时 | Wiki 知识库根目录（存储配置 `wiki_store_dir` 的环境变量兜底；Compose 固定挂 `/app/data/wiki_store`） |
| `ADMIN_EMAIL` | `admin@bilinote.local` | 首次启动 | 内置管理员账号邮箱（数据库尚无管理员时自动创建） |
| `ADMIN_PASSWORD` | 随机生成 | 首次启动 | 管理员初始密码；未设置时随机生成并打印在后端启动日志（仅一次） |
| `AUTH_SECRET` | 自动生成 | 运行时 | JWT 签名密钥；未设置时自动生成并持久化到数据库旁 `auth_secret.key`（权限 0600），换密钥 = 全员重新登录 |
| `TOKEN_EXPIRE_HOURS` | `168` | 运行时 | 登录 token 有效期（小时，默认 7 天） |
| `MINERU_POLL_TIMEOUT` | `1800` | 运行时 | MinerU 在线 PDF 解析轮询超时（秒） |
| `BILINOTE_SHUTDOWN_GRACE_SECONDS` | `3` | 运行时 | 优雅停机看门狗：断点落盘后等待该秒数强制结束进程，保证 Ctrl-C / `docker stop` 不卡住 |
| `BILINOTE_DISABLE_AUTO_RECOVERY` | 未设置 | 启动时 | 置 `1` 关闭启动断点自动续跑（仅排查恢复逻辑时使用） |
| `BILINOTE_LOG_DIR` | 默认日志目录 | 运行时 | 覆盖后端日志目录（跑测试时隔离生产 `app.log`） |

> [!warning] 两类重要提醒
> 1. **LLM API Key 不要写在 `.env` 里**：部署完成后在前端「设置 → 模型供应商」统一录入并持久化到 SQLite（笔记生成、AI 问答、视频框选视觉问答与演进 Wiki 共用同一套模型供应商配置）。
> 2. **区分构建时与运行时变量**：修改 `VITE_*` 必须执行 `docker-compose build frontend && docker-compose up -d` 重新打包，仅 `restart` 不会生效；其他后端变量改完 `docker-compose up -d` 即可。

---

## 六、首次启动初始化清单

部署跑通后，按以下顺序在 Web 界面完成初始化：

- [ ] 打开 Web 页面（单镜像 `http://localhost`，Compose/源码 `http://localhost:3015`）
- [ ] **管理员登录并改密**：使用首次部署管理员账号 `admin@bilinote.local` 登录；初始密码随机生成并打印在后端启动日志（Docker 用 `docker logs bilinote` 查看，仅显示一次；也可在首次启动前用环境变量 `ADMIN_PASSWORD` 指定）。登录成功后立即在 **「设置 → 学员与权限管理」** 修改管理员密码
- [ ] **配置 AI 模型供应商**：进入 **「设置 → AI 模型设置」**（居中弹窗，不打断底层视频与队列），启用至少一个供应商（支持 OpenAI / DeepSeek / Qwen / Claude / Gemini / Groq / Ollama / **MiniMax Token Plan**）并填入 API Key，点击测试连通性并保存模型
  - > MiniMax Token Plan 默认接入国内兼容端点 `https://api.minimaxi.com/v1`；国际版账号可改为 `https://api.minimax.io/v1`
- [ ] **配置存储目录与多模型分工**：进入 **「设置 → 存储与模型分工」**，核对视频/笔记/Wiki/截图存储路径，并按需为 **VLM 视频框选问答**、**Wiki 课件编译**、**Wiki 课程对话** 分别指定最合适的模型
- [ ] **确认转写引擎**：进入 **「设置 → 音频转写配置」**（无 GPU 推荐 `fast-whisper (tiny)` 或在线 `bcut` / `groq`；有 NVIDIA GPU 可切 `medium` / `large-v3`）
- [ ] **（可选）开通学员账号**：在 **「设置 → 学员与权限管理」** 批量导入学员邮箱（或让学员在登录页自行注册普通学员账号；学员端仅可见学习视图，无后台管理与删课权限）
- [ ] **（可选）启用 MinerU PDF 转换**：在 **「设置 → 存储与模型分工」** 打开 MinerU 开关并填入 API Token（在线模式默认 `https://mineru.net/api/v4`；本地自建模式默认 `http://127.0.0.1:8080`），解析版本可选 `vlm` / `pipeline`；未启用时 PDF 回退 pypdf 纯文本抽取，转换失败显式报错可重试，结果按内容哈希缓存于 `{wiki_store}/pdf_cache/`
- [ ] **（可选）选择 Wiki 知识库范围**：在 **「设置 → 存储与模型分工」** 把 `wiki_scope` 设为 `course`（按课程隔离，默认）或 `global`（全局共享根库）；切到 global 后可执行「合并存量课程库」把 `courses/*` 旧库单向合并进根库（只移动不删除，需无在途摄入任务）
- [ ] **（可选）配置代理与 Cookie**：进入 **「设置 → 下载配置」** 配置全局代理（访问 YouTube / 海外模型接口）或同步 B 站 Cookie
- [ ] 拖入 1~2 个本地视频到目标「归属课程组」，确认转写、笔记生成、自动入库 Wiki 与思维导图跟随全流程畅通

---

## 七、数据持久化与重置

| 数据内容 | 单镜像（命名卷） | Docker Compose（宿主机绑挂） |
| :--- | :--- | :--- |
| SQLite 数据库（供应商 Key、历史、用户账号与评论） | `bilinote-data` → `/app/backend/data/bili_note.db` | `./backend/bili_note.db` |
| 运行时配置（转写器 / 存储路径 / 模型角色分工 / Cookie） | `bilinote-config` → `/app/backend/config` | `./backend/config/*.json` |
| 笔记视频截图 | `bilinote-static` → `/app/backend/static` | `./backend/static/screenshots/` |
| Whisper 模型缓存 | `bilinote-models` → `/app/backend/models` | `./backend/models/` |
| 上传的本地视频 | 容器内 `/app/backend/uploads` | `./backend/uploads/` |
| 笔记缓存与视频任务断点（`{task_id}.meta.json` / `.status.json`） | 容器内 `/app/backend/note_results` | `./backend/note_results/` |
| 登录签名密钥（未设 `AUTH_SECRET` 时自动生成） | 数据库旁 `auth_secret.key`（0600） | `./backend/auth_secret.key` |
| MinerU / 模型分工 / 存储等运行时 JSON 配置 | `bilinote-config` → `/app/backend/config`（含 `mineru.json`、`ai_roles.json`、`storage.json`） | `./backend/config/*.json` |
| 自演进 Wiki 知识库（`course` 模式按课程隔离 / `global` 模式统一根库，含 `raw/`、`wiki/`） | `bilinote-data` → `/app/backend/data/wiki_store` | `./data/wiki_store/` → `/app/data/wiki_store` |
| Wiki 摄入队列 / MinerU 缓存 / 合并改名映射 | 同上知识库目录内 `_ingest_queue.json`、`pdf_cache/`、`_merge_rename_map.json` | `./data/wiki_store/` 内同名文件 |
| 应用备份存档（`.zip`） | `bilinote-data` → `/app/backend/data/backups` | `./backend/data/backups/` |

> [!tip] Web 端可视化备份、还原与清理（推荐）
> 管理员可直接在 **「设置 → 存储位置」** 中操作，所有长耗时任务均会实时汇报至左侧边栏的 **后台任务进度中心**：
> - **知识库管理**：支持清空当前课程 Wiki（可选是否清空 `raw/`）、一键清空整个知识库（同步清理磁盘文件）、导出/导入知识库 `.zip`；**`global` 全局共享模式下单课程清空会被拒绝（400）**，请改用全量清理；
> - **应用备份 / 还原 / 系统初始化**：支持按 **仅配置数据 (`config`)**、**仅课程数据 (`courses`)** 或 **全部 (`all`)** 三档范围一键打包备份、上传还原（含前端课程/章节/绑定状态自动回填）或出厂初始化。

**彻底重置（Compose 命令行模式）：**

```bash
docker-compose down
rm -f backend/bili_note.db backend/config/transcriber.json
# 如需一并清空自演进 Wiki，再执行：rm -rf data/wiki_store
```

---

## 八、常见问题排查（FAQ）

> [!faq]- 1. 国内 `docker-compose build` 拉取基础镜像超时（`dial tcp ... i/o timeout`）
> 三种解决方案（按推荐顺序）：
> 1. **直接用预构建镜像**：放弃本地 build，改用方式一的 `docker pull jikcheng/bilinote:latest`。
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
> 2. 执行 `docker-compose -f docker-compose.gpu.yml exec backend nvidia-smi` 确认容器内已穿透显卡（若报错请确认已安装 NVIDIA Container Toolkit 并重启 Docker）；
> 3. 执行 `docker-compose -f docker-compose.gpu.yml logs backend` 检查是否有 CUDA / cuDNN 相关报错（后端已内置 `ctranslate2.get_cuda_device_count() > 0` 兜底检测，即使未装可选 `torch` 也可识别显卡）；
> 4. 确认前端「音频转写配置」中选择的是 **Faster Whisper（本地）**。

> [!faq]- 6. 升级或拉取新代码后，新增接口（如 MiniMax 供应商 / 暂停任务 / 替换课件）未生效
> 后端默认以非热重载模式（`reload=False`）运行，**任何后端代码改动都必须重启后端服务才生效**（systemd 执行 `sudo systemctl restart bilinote-backend`，Compose 执行 `docker-compose restart backend`；若改了依赖还需先 `uv sync` / 重新 build）；首次重启会自动向已有 SQLite 增量补齐新增的内置模型供应商（如 `MiniMax Token Plan`），不会覆盖已有 Key。前端若以 `pnpm dev` 运行则 pull 后热更新即生效；生产静态托管需重新 `pnpm build` 并拷贝 `dist/`（`bilinote-ctl.sh update` 已一键包含）。

> [!faq]- 7. 解绑后的视频-课件关联又被自动配对「复活」？
> 已修复：手动解绑会写入「解绑墓碑」（前端 `courseStore.pdfUnbindTombstones`），自动配对只作用于「未绑定且无墓碑」的章节；同时模糊匹配已收紧为「主干相同 / 去版本号主干相同 / 归一化全等 / 归一化前缀包含且短侧 ≥ 6 字符」四级规则，不再任意子串互含，避免跨单元错绑。若确需重新自动关联，先在看板手动拖拽绑定即可。

> [!faq]- 8. 替换视频 / 课件时上传了与原文件内容相同的文件？
> 替换接口（`/api/chapter/replace-video`、`/api/chapter/replace-pdf`、`/api/chapter/replace-pdf-asset`）会先比对上传内容 sha256 与原文件，相同直接返回 `skipped: true` 并提示，不产生任务、不动绑定；global 模式下同名课件上传同样先比哈希——相同幂等跳过，不同自动改名 `{stem}__{课程slug}{suffix}` 避免跨课程覆盖。

> [!faq]- 9. 设置页「重启服务」后如何确认重启完成？中断的任务会丢吗？
> 后端每次进程启动生成新的 `boot_id`，`GET /api/sys_health` 回传；前端轮询到 `boot_id` **发生变化**才算重启完成（旧进程退出前仍会应答 200，只看状态码会误判）。重启前会先同步落盘断点：视频任务断点在 `NOTE_OUTPUT_DIR/{task_id}.meta.json`，Wiki 摄入队列在 `{WIKI_STORE_DIR}/_ingest_queue.json`，启动时自动续跑；失败任务保留记录可在任务中心按原参数重试。


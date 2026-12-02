# BiliNote 完整项目需求与架构规范（PROJECT_REQUIREMENTS.md）

> **版本**：`v3.0.0`
> **定位**：面向 AI 工程师与人类开发者的**可复现全量需求规格书**。仅凭本文档即可从零重建与当前 BiliNote 平台功能、数据结构、API 契约、前端交互及部署架构完全一致的系统。

---

## 1. 产品愿景、角色与鉴权边界

### 1.1 产品定位
BiliNote 是一款**AI 视频笔记与课程自演进知识库（LLM Wiki）学习平台**，面向技术培训、课程教学与深度学习场景。平台以**课程（Course）→ 章节（Chapter / Video Task）**为主轴，打通：
- 多平台/本地视频导入 → 自动语音转写（Faster-Whisper / Groq / BCut / MLX-Whisper）→ **AI 字幕纠偏（WebVTT）** → 结构化 Markdown 笔记与单章节交互式思维导图；
- 课件（PDF / PPTX / Markdown）与视频分离暂存 → 一键「生成课程」自动编排视频笔记、课件摄入与 **N:M 视频-课件多对多绑定**；
- 课程隔离、**零嵌入（Zero-Embedding）** Obsidian 风格自演进 LLM Wiki（`[[双链]]` 图谱 + BM25F + Monte Carlo PPR）；
- 1080p 视频播放、暂停框选画面 VLM 视觉问答、全屏右上角悬浮跟随思维导图、课程 AI 对话、学员评论与 AI 诊断；
- 全局后台任务进度中心、知识库清理/导入导出与 3 档范围（`config` / `courses` / `all`）应用备份、还原与系统初始化。

### 1.2 角色模型与鉴权边界
系统严格区分两类角色，采用邮箱 + 密码登录并签发 Bearer Token（HMAC-SHA256 签名令牌，客户端存 `bilinote-auth-storage` 并通过 `Authorization: Bearer <token>` 传递）：

| 能力域 | 管理者 (`admin`) | 学员 (`student`) |
| :--- | :---: | :---: |
| 浏览课程、章节视频、笔记、单章节思维导图、配套 PDF | ✅ | ✅ |
| 浏览课程 LLM Wiki（目录/词条/日志/只读 Lint 报告/只读编排规范） | ✅ | ✅ |
| 课程 AI 对话（`/api/ext/wiki/query`）、视频暂停框选 VLM 提问 | ✅ | ✅ |
| AI 回答 👍/👎 反馈（`chat_feedback`）、章节评论发表、个人学习进度上报 | ✅ | ✅ |
| 新建/删除/排序课程、上传视频与课件、触发「生成课程」 | ✅ | ❌ (`403`) |
| 替换视频、重命名章节、N:M 课件绑定/解绑 | ✅ | ❌ (`403`) |
| Wiki 写入（摄入/暂停/恢复/取消/重建索引/迁移旧词条/Lint 修复/编辑编排规范/问答沉淀入库/删除原始课件） | ✅ | ❌ (`403`) |
| 触发 AI 字幕修复、后台设置（模型供应商/转写/存储/模型分工/用户管理）、评论 AI 诊断 | ✅ | ❌ (`403`) |
| 知识库清空/导出/导入、应用备份/还原/系统初始化 | ✅ | ❌ (`403`) |

- **首次部署管理员**：`admin@bilinote.local`（可通过环境变量 `ADMIN_EMAIL` 覆盖；数据库启动时若无 `role='admin'` 账号则自动初始化）。初始密码不再内置默认值：未设置 `ADMIN_PASSWORD` 时随机生成并仅在后端启动日志打印一次。
- 学员可通过登录页自助注册（默认 `role='student'`），管理员可在「设置 → 学员与权限管理」批量邮箱注册、启用/禁用或调整角色。

---

## 2. 系统架构与技术栈

### 2.1 总体架构

```mermaid
flowchart TB
    Browser["Web Browser (React 19 + Vite 6 + Tailwind v4 + Zustand)"]
    Nginx["Nginx Reverse Proxy (:80 / :APP_PORT)\n- 静态资源 /var/www/bilinote\n- /api/ext/wiki/raw/ & /uploads/ proxy_buffering off"]
    FastAPI["FastAPI Backend (:8483, Python 3.10-3.12, uv)\n- Selective GZip Middleware (bypass PDF/video/zip)\n- Unified LLM Resolver (resolve_llm by role)"]
    SQLite[("SQLite: bili_note.db\nproviders, models, video_tasks,\nauth_users, course_comments,\nstudy_progress, chat_feedback")]
    FS[("Filesystem Storage\n- data/wiki_store/{course}/{raw,wiki}\n- note_results/*.json, *.status.json, *.vtt\n- uploads/ (local videos)\n- static/screenshots/\n- config/*.json\n- data/backups/*.zip")]
    Whisper["Audio Transcriber\nFaster-Whisper (CPU/CUDA)\nGroq / BCut / MLX-Whisper"]
    LLM["OpenAI-Compatible LLM / VLM\nOpenAI | DeepSeek | Qwen | Claude\nGemini | Groq | Ollama | MiniMax"]

    Browser --> Nginx
    Nginx --> FastAPI
    FastAPI --> SQLite
    FastAPI --> FS
    FastAPI --> Whisper
    FastAPI --> LLM
```

### 2.2 技术栈清单

| 层级 | 技术选型 | 关键版本与约束 |
| :--- | :--- | :--- |
| **前端框架** | React 19 + TypeScript 5.7 + Vite 6 | Node.js `>= 20`，包管理器固定 `pnpm 9.x`（`9.15.0`） |
| **样式与组件** | Tailwind CSS v4 + Radix UI + Ant Design 5 + Lucide Icons + `react-resizable-panels` | 全站统一浅色（slate/blue/violet）视觉风格 |
| **状态管理** | Zustand v5 (`persist` middleware) | 所有持久化 store 变更结构必须提供纯函数 `migrate` |
| **思维导图与 Markdown** | `markmap-lib` / `markmap-view` + `react-markdown` + `remark-gfm` + `rehype-katex` | 思维导图仅面向单章节，不设全局 Wiki 思维导图 |
| **后端框架** | FastAPI `0.116.2` + Uvicorn + SQLAlchemy 2.0 + Pydantic v2 | Python `>=3.10,<3.13`（CI 用 3.10 `compileall` 强制兼容） |
| **包与环境管理** | `uv`（`backend/pyproject.toml` + `backend/uv.lock`） | 保持 `"setuptools<81"` 以兼容 `ctranslate2` 的 `pkg_resources`；不使用 `requirements.txt` |
| **音视频与文档解析** | FFmpeg + `faster-whisper` + `yt-dlp` + `pypdf` + `PyMuPDF` + `python-pptx` | GPU 加速可选（`uv sync --extra gpu`），支持 `ctranslate2` CUDA 检测兜底 |
| **部署形态** | Docker 单镜像（Supervisor + Nginx + FastAPI）/ Docker Compose (CPU/GPU) / Linux systemd + Nginx 一键脚本 | GPU Docker 编排统一采用 `docker-compose` |

---

## 3. 核心实现原理

### 3.1 统一模型配置与角色分工（禁止 sidecar `.env` Key）
- 所有 AI 能力（笔记生成、字幕修复、VLM 框选问答、Wiki 课件编译、Wiki 对话、评论 AI 诊断）必须通过 SQLite `providers` / `models` 表与 `backend/config/ai_roles.json` 统一解析：
  `resolve_llm(provider_id=None, model_name=None, role="vlm"|"compile"|"chat")`（位于 `backend/app/services/wiki/llm.py`）。
- **严禁**从 `.env` 读取独立供应商 API Key（如 `DASHSCOPE_API_KEY`）。
- 内置供应商（OpenAI、DeepSeek、Qwen、Claude、Gemini、Groq、Ollama、**MiniMax Token Plan**）通过 `seed_default_providers()` 按 `id` 幂等增量初始化，升级不覆盖已有 Key。

### 3.2 视频处理流水线与 AI 字幕纠偏（WebVTT）
1. **下载与音频提取**：支持 Bilibili、YouTube、抖音、快手及本地上传（`/api/upload`）。优先尝试平台原生字幕，否则走 FFmpeg 提取音频 + 选定转写引擎（`fast-whisper` / `groq` / `bcut` / `kuaishou` / `mlx-whisper`）。
2. **AI 字幕纠偏与 WebVTT 缓存（`backend/app/services/subtitle_service.py`）**：
   - 转写完成后自动调用 `repair_subtitles_with_ai(task_id, segments, ...)`，按批将 ASR 分段送入 `resolve_llm(..., role="chat")`，修正同音错别字、专业术语与标点，**严格保持原始 `start`/`end` 时间戳不变**。
   - 若 LLM 未配置或调用失败，优雅回退原始转写分段，**绝不阻塞主笔记生成流程**。
   - 生成标准 `WEBVTT` 文件并缓存于 `note_results/{task_id}.vtt`；同时提供 `GET /api/task_subtitle/{task_id}.vtt`（懒生成兜底）与管理员手动触发接口 `POST /api/task_subtitle/{task_id}/repair`（接入任务中心）。
3. **笔记生成与断点续跑**：通过 `NoteGenerator` 与 `UniversalGPT`（支持分块与非多模态供应商消息降级）生成 Markdown 笔记，写入 `note_results/{task_id}.json`。
4. **轻量状态控制**：暂停/恢复/查询状态（`pause_task` / `resume_task` / `task_status`）直接原子读写 `note_results/{task_id}.status.json`，**禁止实例化 `NoteGenerator()`**，避免触发 `WhisperTranscriber` 重型模型加载。

### 3.3 1080p 视频播放、暂停框选 VLM 与全屏悬浮导图
- 本地视频经由同源 `/uploads/` 提供服务，前端 `<video crossOrigin="anonymous">` 支持在暂停时直接绘制 Canvas 框选区域（`FrameCropOverlay.tsx`），截取高清局部图像连同时间戳、上下文问题发往 `POST /api/ext/vlm/ask-frame`（使用 `role="vlm"`）。
- 全屏模式不禁用原生控件（不使用 `controlsList="nofullscreen"`），而是通过 CSS 隐藏原生全屏图标并调用容器 `requestFullscreen()`，使右上角悬浮思维导图（`MarkmapComponent`）在全屏状态下正常叠加显示并随视频播放时间戳实时高亮跟随。

### 3.4 零嵌入课程级 LLM Wiki（对齐 `GD4AI/obsidian-llm-wiki`）
- **模块化分层**：核心逻辑位于 `backend/app/services/wiki/`（`frontmatter` / `slug` / `terms` / `graph` / `store` / `prompts` / `llm` / `ingest` / `query` / `lint` / `migrate`），`backend/app/routers/wiki_ext.py` 仅做参数校验与鉴权。
- **零嵌入检索（BM25F + Monte Carlo PPR）**：不依赖 ChromaDB/ONNX/向量库，以 `[[双链]]` 作为显式知识图谱，采用五级种子级联：
  1. 词法 BM25F（`terms.py`，含中文 bigram 分词）→ `Lex+PPR`
  2. LLM 关键词扩展 → `LLM+PPR`
  3. 本地子串扫描 → `Lex++PPR`
  4. LLM 选种
  5. PPR 图扩展（`graph.py`）；全不命中时返回 `LLM+KB` 且标注 `pure_llm: true`（「非词条依据」提示）。
- **目录与规范**：
  - 原始课件只读存放于 `raw/`；
  - 词条按类型分目录存放于 `wiki/{entities,concepts,sources,contradictions,pages}`，外加 `wiki/{index.md,log.md,schema/config.md}`；
  - **Frontmatter 固定键序**：`type, created, updated, sources, tags, aliases, reviewed, contradictions, source_file, content_hash`，列表内 `[[双链]]` 一律加双引号，由代码裁定而非盲信 LLM；
  - **`index.md` 严格行格式**：`- [[entities/slug|标题]] \`aliases: A, B\` \`source: slug\` - 摘要`（不得插入其他反引号标记）；
  - **`reviewed: true` 锁定保护**：已审阅词条正文一字不改，新知识由代码追加到文末小节；
  - **逐字引用注入**：`## 来源提及` 由 `store.inject_mentions_section` 程序化写入；
  - **问答只读、显式沉淀**：`/wiki/query` 与 `/vlm/ask-frame` 不再后台静默回写 Wiki，需管理员点击「存入知识库」显式调用 `POST /api/ext/wiki/ingest-answer`（按 `content_hash` 幂等去重）；
  - **Lint 因果序**：`补别名 → 合并重复 → 修死链 → 连孤儿 → 补空页 → 重打标签`（不可调换）；
  - **旧词条迁移**：`POST /api/ext/wiki/migrate-pages` 将历史 `wiki/pages/*.md` 归位至 `entities/`、`concepts/`、`sources/`（只移动不删除，自动改写 `[[pages/x]]` 双链）。

### 3.5 分离上传暂存 → 一键「生成课程」与 N:M 视频-课件绑定
- **暂存先行**：
  - 「视频上传」仅调用 `/api/upload` 并缓存于课程暂存区 `courseStore.stagedVideos[courseId]`，不立即启动转写/笔记任务；
  - 「课件上传」仅调用 `POST /api/ext/wiki/upload-raw`（仅落盘 `raw/`，不触发 LLM 摄入）并缓存于 `courseStore.stagedCourseware[courseId]`。
- **一键「生成课程」**：
  1. 将暂存视频批量提交至 `/api/generate_note` 并归属当前课程；
  2. 将暂存课件提交至 `POST /api/ext/wiki/ingest-staged` 启动后台 Wiki 编译；
  3. 自动建立 **N:M 视频-课件映射**（前缀相似度匹配；1 份课件 + N 节视频自动一对多关联；1 节视频 + M 份课件自动多对一关联）；
  4. 清空课程暂存区并在全局后台任务中心实时展示进度。
- **N:M 绑定模型**：前端以 `chapterPdfsMap: Record<string, string[]>` 为主数据源（同步维护 `chapterPdfMap` 兼容旧版），支持单节视频切换多份 PDF 以及单份 PDF 一键批量关联多节视频。

### 3.6 选择性 GZip + HTTP 206 Range PDF 流式加载
- 根因修复：Starlette 默认 `GZipMiddleware` 会整包缓冲大体积二进制 PDF 并破坏 `Content-Length` / Range 响应，导致新窗口打开 PDF 极慢。
- 解决方案：
  1. `backend/main.py` 采用**选择性 GZip 中间件**，跳过 `/api/ext/wiki/raw/`、`/uploads/`、`/api/admin/backup/download/`、`/api/admin/kb/download/` 及二进制 `Content-Type`（`application/pdf`, `video/`, `audio/`, `application/zip`, `image/`）；
  2. `GET /api/ext/wiki/raw/{filename}` 支持标准 HTTP Byte-Range（`206 Partial Content`、`Accept-Ranges: bytes`、`ETag`、`Cache-Control: public, max-age=3600`、`Content-Disposition: inline; filename*=UTF-8''...`），浏览器 PDF 查看器首屏秒开；
  3. Nginx 在 `/api/ext/wiki/raw/` 与 `/uploads/` 上关闭代理缓冲（`proxy_buffering off; proxy_request_buffering off;`）。

### 3.7 统一后台任务进度中心
- `backend/app/services/task_center.py` 维护线程安全的内存任务注册表，并实时聚合：
  - 视频笔记任务（读取 `note_results/*.status.json`）；
  - Wiki 课件摄入任务（`wiki_ext` 任务状态）；
  - 字幕 AI 修复、知识库清空/导出/导入、应用备份/还原/初始化任务。
- 前端通过全局侧边栏入口 `BackgroundTaskCenterButton` 每 3 秒轮询 `GET /api/tasks/center`，提供按类型筛选、实时进度条、暂停/恢复/取消、ZIP 下载与移除已完成任务能力。

### 3.8 知识库清理与 3 档应用备份/还原/初始化
- **3 档作用域（`scope`）**：
  - `config`：`backend/config/*.json` + SQLite `providers`、`models`、`auth_users` 导出（`config_db.json`）；
  - `courses`：`wiki_store_dir`、`note_results_dir`、`uploads_dir`、`screenshots_dir` + SQLite `video_tasks`、`course_comments` + 前端 `client_state`（`courses`、`activeCourseId`、`taskCourseMap`、`chapterPdfsMap`、`chapterPdfMap`、`tasks`）；
  - `all`：`config` + `courses` + 完整 `bili_note.db`。
- 所有 ZIP 解压操作均强制 **Zip-Slip 路径穿越校验**；所有长耗时操作均在后台线程执行并通过 `task_center` 上报进度。

---

## 4. 完整数据模型与存储布局

### 4.1 SQLite 数据库表结构（`backend/bili_note.db`）

| 表名 | 核心字段 | 说明 |
| :--- | :--- | :--- |
| `providers` | `id (PK)`, `name`, `logo`, `type`, `api_key`, `base_url`, `enabled`, `created_at` | AI 模型供应商配置 |
| `models` | `id (PK)`, `provider_id`, `model_name`, `created_at` | 各供应商已启用的模型列表 |
| `video_tasks` | `id (PK)`, `video_id`, `platform`, `task_id (UNIQUE)`, `display_name`, `pdf_filename`, `created_at`, `updated_at` | 视频任务、自定义章节名与默认课件绑定 |
| `auth_users` | `id (PK)`, `email (UNIQUE)`, `name`, `role ('admin'\|'student')`, `password_hash`, `enabled`, `created_at` | 管理者与学员账号 |
| `course_comments` | `id (PK)`, `course`, `task_id`, `chapter_title`, `user_email`, `user_name`, `user_role`, `category`, `timestamp_sec`, `content`, `created_at` | 章节评论与时间戳反馈 |
| `study_progress` | `id (PK)`, `user_id`, `task_id`, `completed`, `progress_ratio`, `updated_at`, `UNIQUE(user_id, task_id)` | 学员章节学习进度 |
| `chat_feedback` | `id (PK)`, `user_id`, `message_id`, `session_id`, `task_id`, `course`, `rating ('up'\|'down')`, `question`, `answer`, `created_at`, `updated_at`, `UNIQUE(user_id, message_id)` | AI 问答点赞/点踩记录 |

### 4.2 配置文件与文件系统目录布局

```text
<BiliNote Root>/
├── .env                                # 运行时环境变量（不含 LLM API Key）
├── backend/
│   ├── bili_note.db                    # SQLite 主库（Docker 单镜像下挂载于 data/bili_note.db）
│   ├── config/
│   │   ├── transcriber.json            # 转写引擎与 Whisper 模型尺寸
│   │   ├── downloader.json             # 平台 Cookie 配置
│   │   ├── proxy.json                  # 全局代理配置
│   │   ├── storage.json                # 自定义存储路径（uploads/notes/wiki/screenshots）
│   │   └── ai_roles.json               # 模型角色分工（vlm / compile / chat）
│   ├── data/
│   │   ├── wiki_store/                 # 课程隔离 LLM Wiki 根目录
│   │   │   ├── raw/ & wiki/            # 默认课程 kcsm（向后兼容根路径）
│   │   │   └── {course_slug}/
│   │   │       ├── raw/                # 只读原始课件（PDF / PPTX / MD）
│   │   │       └── wiki/
│   │   │           ├── index.md        # 词条总索引
│   │   │           ├── log.md          # 知识库演进日志
│   │   │           ├── schema/config.md# 可编辑编排规范（上限 256 KB）
│   │   │           ├── entities/       # 实体词条
│   │   │           ├── concepts/       # 概念词条
│   │   │           ├── sources/        # 来源摘要页
│   │   │           ├── contradictions/ # 冲突记录页
│   │   │           └── pages/          # 历史平铺词条（支持一键迁移）
│   │   └── backups/                    # 应用备份 .zip 存档目录
│   ├── note_results/
│   │   ├── {task_id}.json              # 生成完成的笔记与转写结果
│   │   ├── {task_id}.status.json       # 轻量任务状态与进度
│   │   ├── {task_id}_transcript.json   # 原始/修复后的字幕分段
│   │   └── {task_id}.vtt               # 缓存的 WebVTT 字幕文件
│   ├── uploads/                        # 上传的本地视频文件
│   ├── static/screenshots/             # 笔记引用的视频关键帧截图
│   └── models/whisper/                 # 本地 Whisper 模型缓存
```

### 4.3 前端 Zustand 持久化 Store 规范

| Store 文件 | `localStorage` Key | 版本与迁移要求 | 核心状态 |
| :--- | :--- | :--- | :--- |
| `authStore` | `bilinote-auth-storage` | v1 | `token`, `user ({id, email, name, role})`, `getAuthHeaders()` |
| `courseStore` | `bilinote-course-storage` | **v2**（含 `migrate`） | `courses`, `activeCourseId`（默认 `kcsm`）, `taskCourseMap`, `chapterPdfsMap`（N:M）, `chapterPdfMap`（兼容）, `stagedVideos`, `stagedCourseware`, 排序配置 |
| `chatStore` | `bilinote-chat-storage` | **v3**（含 `migrate`：v1→v2→v3） | 按 `taskId` 分组的多会话列表，每会话含 `id`, `title`, `pinned?: boolean`, `createdAt`, `updatedAt`, `messages[]`（每条消息含稳定 `id`） |
| `taskStore` | `task-storage` | v1 | 章节任务列表 `tasks[]`、当前选中 `currentTaskId`、表单默认参数 |
| `configStore` | `system-store` | v1 | 界面布局偏好、导图粒度、Wiki 自动跟随/入库开关 |

---

## 5. 完整 REST API 规范

> 鉴权标注：`[Public]` 免登录、`[Auth]` 需有效登录 Token、`[Admin]` 需 `role === 'admin'`（`Depends(require_admin_dep)`）。

### 5.1 认证、用户管理、评论与学习进度（`auth_comments.py`）
- `POST /api/auth/login` `[Public]` — 邮箱密码登录，返回 `{token, user}`
- `POST /api/auth/register` `[Public]` — 学员自助注册
- `GET /api/auth/me` `[Auth]` — 获取当前登录用户信息
- `POST /api/auth/change-password` `[Auth]` — 修改当前用户密码
- `GET /api/auth/users` `[Admin]` — 列出所有用户
- `POST /api/auth/users/batch-register` `[Admin]` — 批量邮箱辅助注册学员
- `PATCH /api/auth/users/{user_id}` `[Admin]` — 修改用户角色/启用状态/重置密码
- `DELETE /api/auth/users/{user_id}` `[Admin]` — 删除用户
- `GET /api/comments` `[Auth]` — 按课程/章节查询评论
- `POST /api/comments` `[Auth]` — 发表章节评论（可附带视频时间戳 `timestamp_sec`）
- `DELETE /api/comments/{comment_id}` `[Auth/Admin]` — 删除本人或任意（管理员）评论
- `POST /api/comments/ai-analyze` `[Admin]` — 调用 LLM 汇总诊断课程与平台评论
- `POST /api/study-progress/report` `[Auth]` — 上报视频播放进度与完成状态
- `GET /api/study-progress` `[Auth]` — 查询当前用户学习进度
- `GET /api/study-progress/all` `[Admin]` — 查询全员学习进度统计

### 5.2 视频笔记、转写、AI 字幕与章节管理（`note.py`, `chapter_manage.py`）
- `POST /api/upload` `[Admin]` — 上传本地视频至 `uploads/`，返回访问 URL 与文件名
- `POST /api/generate_note` `[Admin]` — 提交视频笔记生成任务（异步触发转写 → AI 字幕纠偏 → 笔记生成）
- `GET /api/task_status/{task_id}` `[Public/Auth]` — 轻量读取任务状态与进度（读 `.status.json`）
- `POST /api/pause_task/{task_id}` / `POST /api/resume_task/{task_id}` `[Admin]` — 单任务暂停/恢复
- `POST /api/pause_all_tasks` / `POST /api/resume_all_tasks` `[Admin]` — 批量暂停/恢复所有任务
- `POST /api/delete_task` `[Admin]` — 删除任务记录
- `GET /api/task_subtitle/{task_id}.vtt` `[Public/Auth]` — 获取 `text/vtt; charset=utf-8` 字幕（不存在时懒生成）
- `POST /api/task_subtitle/{task_id}/repair` `[Admin]` — 后台触发 AI 字幕修复（接入任务中心）
- `GET /api/image_proxy` `[Public]` — 外部视频封面图片代理
- `POST /api/chapter/bind` / `POST /api/chapter/batch-bind` / `POST /api/chapter/unbind` / `GET /api/chapter/bindings` — 章节与课件绑定管理
- `POST /api/chapter/rename` / `POST /api/chapter/replace-video` / `GET /api/chapter/{task_id}` `[Admin/Auth]` — 章节重命名与替换视频

### 5.3 课程 LLM Wiki、VLM 框选问答与对话反馈（`wiki_ext.py`, `chat_feedback.py`）
- `POST /api/ext/wiki/upload-raw` `[Admin]` — **仅上传暂存**原始课件到 `raw/`，不触发 Wiki 编译
- `POST /api/ext/wiki/ingest-staged` `[Admin]` — 批量触发已暂存课件的后台 LLM Wiki 摄入
- `POST /api/ext/wiki/ingest` `[Admin]` — 上传并立即摄入课件
- `POST /api/ext/wiki/ingest-note` `[Admin]` — 将视频生成笔记摄入所属课程 Wiki
- `GET /api/ext/wiki/jobs` `[Auth]` — 查询 Wiki 摄入任务状态列表
- `POST /api/ext/wiki/jobs/{job_id}/{pause|resume|cancel}` `[Admin]` — 控制摄入任务
- `GET /api/ext/wiki/overview` `[Auth]` — 获取课程 Wiki 目录树、索引项、统计与原始课件列表
- `GET /api/ext/wiki/page/{slug:path}` `[Auth]` — 读取词条内容、frontmatter、入链/出链
- `GET /api/ext/wiki/raw/{filename}` `[Public/Auth]` — 原始 PDF/PPTX 流式访问（支持 HTTP `206 Partial Content`、`ETag`、RFC 5987 中文文件名、跳过 GZip）
- `GET /api/ext/wiki/raw-text/{filename}` `[Auth]` — 提取原始课件纯文本
- `DELETE /api/ext/wiki/raw/{filename}` `[Admin]` — 删除原始课件
- `POST /api/ext/wiki/query` `[Auth]` — 只读课程 Wiki 问答（BM25F + PPR 五级级联，不自动回写）
- `POST /api/ext/vlm/ask-frame` `[Auth]` — 视频暂停框选画面 VLM 视觉问答（只读，不自动回写）
- `POST /api/ext/wiki/ingest-answer` `[Admin]` — 将优质 AI 问答显式沉淀入库（按 `content_hash` 幂等去重）
- `GET /api/ext/wiki/lint/report` `[Auth]` — 0-Token 只读 Wiki 健康巡检报告
- `POST /api/ext/wiki/lint` `[Admin]` — 按因果序执行 Wiki 智能修复
- `POST /api/ext/wiki/regenerate-index` `[Admin]` — 重建 `index.md`
- `POST /api/ext/wiki/migrate-pages` `[Admin]` — 迁移旧版 `wiki/pages/*.md` 至分类目录
- `GET /api/ext/wiki/schema` `[Auth]` / `PUT /api/ext/wiki/schema` `[Admin]` / `POST /api/ext/wiki/schema/reset` `[Admin]` — 编排规范读写与重置
- `GET /api/ext/wiki/graph` `[Auth]` — 知识图谱节点与边数据
- `GET /api/ext/wiki/export-zip` `[Auth]` — 导出 Obsidian `.zip`（RFC 5987 中文头）
- `POST /api/ext/chat/feedback` / `GET /api/ext/chat/feedback` / `DELETE /api/ext/chat/feedback/{message_id}` `[Auth]` — AI 对话 👍/👎 反馈

### 5.4 模型供应商、转写、代理与系统配置（`provider.py`, `model.py`, `config.py`）
- `GET /api/get_all_providers` / `POST /api/add_provider` / `POST /api/update_provider` / `POST /api/connect_test`
- `GET /api/model_list` / `GET /api/model_list/{provider_id}` / `POST /api/models` / `GET /api/models/delete/{model_id}` / `GET /api/model_enable/{provider_id}`
- `GET|POST /api/transcriber_config`、`GET|POST /api/whisper_models`、`DELETE /api/whisper_models/{name}`、`GET /api/transcriber_models_status`、`POST /api/transcriber_download`
- `GET|POST /api/proxy_config`、`GET /api/get_downloader_cookie/{platform}`、`POST /api/update_downloader_cookie`
- `GET|POST /api/storage_paths`、`GET|POST /api/ai_roles`
- `GET /api/sys_health`、`GET /api/sys_check`、`GET /api/deploy_status`

### 5.5 全局后台任务进度中心（`tasks_center.py`）
- `GET /api/tasks/center` `[Auth]` — 返回 `{tasks: [{id, kind, title, course, stage, status, progress, message, download_url?, created_at, updated_at, extra?}], active_count}`，聚合 `video` / `wiki` / `subtitle` / `kb` / `backup` / `system` 全部任务
- `POST /api/tasks/center/{job_id}/dismiss` `[Auth]` — 从任务中心列表移除已结束任务

### 5.6 知识库管理与全量应用备份/还原/初始化（`backup.py`，全部 `[Admin]`）
- `POST /api/admin/wiki/clear` — 清空指定课程或全部课程的 `wiki/`（可选 `include_raw: true` 同时清空 `raw/`）并重建空索引
- `POST /api/admin/kb/clear` — 需 `{confirm: "CLEAR_ALL_KB"}`，彻底清空 `wiki_store`、`uploads`、`note_results`、`screenshots` 磁盘文件及 `video_tasks` 表
- `POST /api/admin/kb/export` — 后台打包知识库为 `.zip`（返回 `{job_id}`）；通过 `GET /api/admin/kb/download/{job_id}` 下载
- `POST /api/admin/kb/import` — 上传 `.zip` 后台导入知识库（Zip-Slip 校验 + 进度回报）
- `POST /api/admin/backup/create` — 按 `{scope: "config"|"courses"|"all", client_state?}` 后台打包备份（含 `manifest.json`），返回 `{job_id}`
- `GET /api/admin/backup/download/{job_id}` — 下载备份 `.zip`（RFC 5987，跳过 GZip）
- `GET /api/admin/backup/list` — 列出 `data/backups/` 下历史备份文件
- `POST /api/admin/backup/restore` — 上传 `.zip` + `scope` 后台还原文件与数据库，完成后在 `job.extra.client_state` 返回前端状态快照供无缝回填
- `POST /api/admin/system/init` — 需 `{scope: "courses"|"config"|"all", confirm: "INIT_SYSTEM"}`，按范围出厂初始化并重建默认管理员与内置模型供应商

---

## 6. 前端 UI 与交互规范

### 6.1 整体布局与左侧导航（`HomeLayout.tsx` + `NoteHistory.tsx`）
- **左侧工作台导航栏**：
  - 「课程与章节」菜单项下方直接嵌套展示**一级课程目录**（如 `KCSM`、`KCA` 等），带彩色图标、章节数量徽标、激活高亮；点击课程即切换 `activeCourseId` 并展开该课程的章节抽屉。
  - 管理者在课程列表处直接拥有 `+ 新建课程`、排序切换、上下微调与删除课程操作。
  - 底部固定挂载 **`<BackgroundTaskCenterButton />`**（显示活跃任务计数徽标，点击滑出全局后台任务进度抽屉）、系统设置与账号/角色入口。
- **章节抽屉（`NoteHistory.tsx`）**：聚焦当前激活课程的章节列表，含学习进度条、搜索、自然数字/时间/手动拖拽排序、跨课程移动以及兼容 N:M 的配套课件数量徽标。

### 6.2 课程内容生产表单（`NoteForm.tsx`）
- 明确拆分为 **「视频上传 / 视频链接」** 与 **「课件上传」** 两个独立区域，均带实时上传进度条与已暂存文件列表（支持单项删除）。
- 上传视频仅落盘并暂存，上传课件仅调用 `/api/ext/wiki/upload-raw` 暂存，**均不自动启动生成**。
- 主操作按钮为 **「生成课程」**，点击后一次性编排暂存视频笔记、暂存课件 Wiki 摄入及 N:M 自动绑定；同时保留单独处理视频或单独摄入课件的快捷选项。

### 6.3 课程学习工作区（可拖拽分屏）
- 拖动 `ResizableHandle` 时对左右面板施加 `pointer-events-none select-none`，防止 PDF `<iframe>` 吞掉鼠标事件。
- **视频播放器（`VideoCropPlayer.tsx`）**：自动挂载 `<track kind="subtitles" src="/api/task_subtitle/{taskId}.vtt" />`，顶部栏提供 `CC 字幕: 开/关` 切换、管理员专属 `✨ AI修复字幕` 按钮、暂停框选 VLM 提问与「全屏+导图」按钮。
- **配套讲义标签页（`ChapterPdfTab.tsx`）**：支持单节视频绑定多份 PDF（顶部标签胶囊切换 + `+ 关联/上传更多课件` + 单项解绑）、**「批量关联到多节视频」**（一对多绑定）、内嵌 `#view=FitH&navpanes=0` 自适应宽度、新窗口秒开（HTTP 206 流式加载）与下载。
- **课程知识库标签页（`KarpathyWikiTab.tsx`）**：按 `entities/`、`concepts/`、`sources/`、`contradictions/`、`pages/`、`raw/` 分类树浏览，展示 Obsidian 风格属性头、`reviewed: true` 锁定标识、双向链接底栏、0-Token Lint 仪表盘与智能修复、编排规范在线编辑、旧词条一键迁移与 Obsidian `.zip` 导出；不保留独立提问入口。

### 6.4 右侧 AI 对话面板（`ChatPanel.tsx`）
- 共用 `WikiMarkdown` 渲染组件（AI 正文 13px），展示检索模式徽标（`Lex+PPR` / `LLM+PPR` / `LLM+KB` + 非词条依据提示）、可点击引用词条、👍/👎 反馈按钮与管理员专属「存入知识库」按钮。
- **长对话右侧悬浮导览条**：当用户提问数 `≥ 2` 时，聊天滚动区右侧边缘显示 5 枚紧凑圆形按钮（置顶 / 上一条 / 对话目录 / 下一条 / 置底）；鼠标悬浮自动滑出「对话目录」卡片（带 150ms 移出防抖），点击问题平滑滚动定位并高亮。
- **时间分组历史会话列表**：头部提供「历史会话 + 新建会话」，按 **已置顶 / 今天 / 近 7 天 / 近 2 周 / 近 1 个月 / 更早** 分组渲染，悬浮单行显示置顶（`Pin`）与删除（`Trash2`）操作。

### 6.5 弹窗式系统设置与数据管理（`SettingPage/Storage.tsx`）
- `Index.tsx` 保持 `HomePage` 挂载，`/settings/*` 以居中模态弹窗呈现并提供明确返回键，切换设置不中断底层视频播放与后台任务。
- 「存储位置与模型分工」页除路径与 `vlm`/`compile`/`chat` 模型分工外，新增：
  - **知识库管理**：清空当前课程 Wiki（可选含 `raw/`）、一键清空整个知识库（二次确认词校验）、导出/导入知识库 `.zip`；
  - **应用备份、还原与系统初始化**：3 档范围选择（`配置数据` / `课程数据` / `配置 + 课程全部`）、一键备份 + 历史备份下载列表、上传备份还原（自动回填前端 store）、系统初始化。

---

## 7. 部署、CI/CD 与非功能约束

### 7.1 支持的部署模式
1. **Docker 预构建单镜像**：`jikcheng/bilinote:latest`（Supervisor + Nginx + FastAPI），持久化挂载 `data`、`config`、`static`、`models` 四个子目录卷（**禁止**挂载整个 `/app/backend`）。
2. **Docker Compose（CPU / GPU）**：`docker-compose.yml` 与 `docker-compose.gpu.yml`，GPU 启动与运维统一采用 `docker-compose` 命令。
3. **Linux 源码一键部署（systemd + Nginx）**：
   - `scripts/deploy-linux.sh`（默认 `--dir /home/bilinote/BiliNote --user bilinote --port 80 --gpu auto`）自动检测前置依赖、清理 `.env` 行内注释、执行 `uv sync --python 3.11 [--extra gpu]`、构建前端至 `/var/www/bilinote`、渲染 `scripts/bilinote-backend.service.template` 并配置 Nginx（含 `proxy_buffering off`）与健康检查；
   - `scripts/bilinote-ctl.sh` 提供 `start | stop | restart | status | logs | update | health | uninstall` 统一运维入口。

### 7.2 工程与防坑红线
- **Python 3.10 语法兼容**：f-string `{...}` 表达式内禁止使用反斜杠或同种引号嵌套，CI 通过 `.github/workflows/backend-check.yml` 在 Python 3.10 上执行 `compileall` 校验。
- **中文下载响应头**：所有 `FileResponse` / `StreamingResponse` 下载文件名必须采用 RFC 5987：`filename*=UTF-8''{quote(name)}`。
- **局域网 HTTP 剪贴板兜底**：所有复制操作在 `navigator.clipboard` 不可用时必须回退至 `textarea + document.execCommand('copy')`。
- **同名文件重传**：所有 `<input type="file">` 的 `onChange` 末尾必须重置 `e.target.value = ''`。
- **Docker 构建镜像源分离**：`Dockerfile.complete` 默认使用国内清华源；`.github/workflows/docker-build.yml` 通过 `build-args` 切回海外官方源，且不在顶层 `env:` 引用 `${{ secrets.* }}`。

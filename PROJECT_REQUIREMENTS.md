# BiliNote 完整项目需求与架构规范（PROJECT_REQUIREMENTS.md）

> **版本**：`v3.0.0`（对齐 `master` HEAD，2026-12-04）
> **定位**：面向 AI 工程师与人类开发者的**可复现全量需求规格书**。仅凭本文档即可从零重建与当前 BiliNote 平台功能、数据结构、API 契约、前端交互及部署架构完全一致的系统。
> **编写准则**：本文所有断言均以当前仓库代码为唯一出处，关键处标注源码文件路径；无法从代码确认的实现细节标注「待确认」，不臆造功能、接口或参数。

---

## 1. 产品愿景、角色与鉴权边界

### 1.1 产品定位
BiliNote 是一款 **AI 视频笔记与课程自演进知识库（LLM Wiki）学习平台**，面向技术培训、课程教学与深度学习场景。平台以 **课程（Course）→ 章节（Chapter / Video Task）** 为主轴，打通：
- 多平台/本地视频导入 → 自动语音转写（Faster-Whisper / Groq / BCut / 快手在线 / MLX-Whisper）→ 结构化 Markdown 笔记与**单章节**交互式思维导图；
- 课件（PDF / PPTX / Markdown / TXT）与视频分离暂存 → 一键「生成课程」自动编排视频笔记、课件摄入与 **N:M 视频-课件多对多绑定**；
- 课程隔离或全局共享、**零嵌入（Zero-Embedding）** Obsidian 风格自演进 LLM Wiki（`[[双链]]` 图谱 + BM25F + Monte Carlo PPR）；
- 1080p 视频播放、暂停框选画面 VLM 视觉问答、全屏右上角悬浮跟随思维导图、课程 AI 对话、学员评论与 AI 诊断；
- **视频/课件替换与更新**（`replace-video` / `replace-pdf` 两段式 / `replace-pdf-asset` 资产级）、**关联看板**（独立画布、搜索定位、状态过滤、编辑态解绑）；
- 全局后台任务进度中心、消息中心（含归档）、知识库清理/导入导出与 3 档范围（`config` / `courses` / `all`）应用备份、还原与系统初始化。

> [!note] 已移除能力
> 早期版本的「AI 字幕纠偏（WebVTT）」（`subtitle_service.py`、`/api/task_subtitle/*` 路由、`note_results/*.vtt`）已于 commit `053f3aa`（2026-12-02）整体删除，当前代码不存在该链路，本文不再描述。

### 1.2 角色模型与鉴权边界
系统严格区分两类角色，采用邮箱 + 密码登录并签发 Bearer Token（HMAC-SHA256 签名令牌，客户端存 `bilinote-auth-storage`，通过 `Authorization: Bearer <token>` 传递）。鉴权依赖见 `backend/app/routers/auth_comments.py`：`require_login_dep`（登录即可）与 `require_admin_dep`（`role === 'admin'`）。

| 能力域 | 管理者 (`admin`) | 学员 (`student`) |
| :--- | :---: | :---: |
| 浏览课程、章节视频、笔记、单章节思维导图、配套 PDF | ✅ | ✅ |
| 浏览课程 LLM Wiki（目录/词条/日志/只读 Lint 报告/只读编排规范/图谱） | ✅ | ✅ |
| 课程 AI 对话（`/api/ext/wiki/query`）、视频暂停框选 VLM 提问（`/api/ext/vlm/ask-frame`） | ✅ | ✅ |
| AI 回答 👍/👎 反馈（`chat_feedback`）、章节评论发表、个人学习进度上报 | ✅ | ✅ |
| 查看后台任务中心（`GET /api/tasks/center`）、消息中心 | ✅ | ✅ |
| 新建/删除/排序课程、上传视频与课件、触发「生成课程」 | ✅ | ❌ (`403`) |
| 替换视频/课件、重命名章节、N:M 课件绑定/解绑、看板编辑态 | ✅ | ❌ (`403`) |
| Wiki 写入（摄入/暂停/恢复/取消/重试/重建索引/迁移旧词条/合并课程/Lint 修复/编辑编排规范/问答沉淀入库/矛盾裁定/删除原始课件/导出 ZIP） | ✅ | ❌ (`403`) |
| 后台设置（模型供应商/转写/存储/模型分工/MinerU/用户管理）、评论 AI 诊断 | ✅ | ❌ (`403`) |
| 任务中心移除任务（`dismiss`）、知识库清空/导出/导入、应用备份/还原/系统初始化/重启服务 | ✅ | ❌ (`403`) |

- **鉴权以数据库角色为准**：`get_current_user` 验签后用 token 里的 `uid` 回查 `auth_users` 的 `role`/`enabled`，**不信任 token payload 里的 `role`**（给管理员 uid 签 `role=student` 的 token 依然是管理员）。学员越权测试必须走 `/api/auth/register` 注册真实学员账号。
- **首次部署管理员**：`admin@bilinote.local`（可由环境变量 `ADMIN_EMAIL` 覆盖；启动时若无 `role='admin'` 账号则自动初始化）。初始密码无内置默认值：未设 `ADMIN_PASSWORD` 时随机生成并仅在后端启动日志打印一次。
- 学员可登录页自助注册（默认 `role='student'`）；管理员可在「设置 → 学员与权限管理」批量邮箱注册、启用/禁用、调整角色、重置密码或删除。
- **路由层无鉴权 dep 的端点**（`[Public]`）：`/api/ext/wiki/query`、`/api/ext/vlm/ask-frame`、`/api/task_status/{task_id}`、`/api/image_proxy`、`/api/model_list`、`/api/model_list/{provider_id}`、`/api/model_enable/{provider_id}`、`/api/sys_health`、`/api/sys_check`、`/api/deploy_status`，以及全部 Wiki 只读浏览端点（见 §5.3）。

---

## 2. 系统架构与技术栈

### 2.1 总体架构

```mermaid
flowchart TB
    Browser["Web Browser (React 19 + Vite 6 + Tailwind v4 + Zustand)"]
    Nginx["Nginx Reverse Proxy (:80 / :APP_PORT)\n- 静态资源 /var/www/bilinote\n- /api/ext/wiki/raw/ & /uploads/ proxy_buffering off"]
    FastAPI["FastAPI Backend (:8483, Python 3.10-3.12, uv)\n- Selective GZip Middleware (bypass PDF/video/zip)\n- Unified LLM Resolver (resolve_llm by role)\n- BOOT_ID + 启动断点续跑"]
    SQLite[("SQLite: bili_note.db\nproviders, models, video_tasks,\nauth_users, course_comments,\nstudy_progress, chat_feedback")]
    FS[("Filesystem Storage\n- data/wiki_store/{course}/{raw,wiki}\n- note_results/*.json, *.status.json, *.meta.json\n- uploads/ (local videos)\n- static/screenshots/\n- config/*.json\n- data/backups/*.zip")]
    Whisper["Audio Transcriber\nFaster-Whisper (CPU/CUDA)\nGroq / BCut / Kuaishou / MLX-Whisper"]
    LLM["OpenAI-Compatible LLM / VLM\nOpenAI | DeepSeek | Qwen | Claude\nGemini | Groq | Ollama | MiniMax"]
    MinerU["MinerU PDF→Markdown\n在线 API (mineru.net) / 本地服务"]

    Browser --> Nginx
    Nginx --> FastAPI
    FastAPI --> SQLite
    FastAPI --> FS
    FastAPI --> Whisper
    FastAPI --> LLM
    FastAPI --> MinerU
```

- **路由注册唯一出处**：`backend/app/__init__.py`。`note` / `provider` / `model` / `config` / `chat` 五个 router 统一加 `prefix="/api"`；`wiki_ext`（自带 `/api/ext`）、`chat_feedback`（`/api/ext`）、`auth_comments`（`/api`）、`chapter_manage`（`/api/chapter`）、`tasks_center`（`/api/tasks`）、`backup`（`/api/admin`）使用各自带的前缀。
- **进程入口**：`backend/main.py`（Uvicorn `reload=False`），挂载选择性 GZip 中间件、生成 `BOOT_ID`、lifespan 启动钩子执行断点续跑、优雅停机看门狗。

### 2.2 技术栈清单

| 层级 | 技术选型 | 关键版本与约束 |
| :--- | :--- | :--- |
| **前端框架** | React 19 + TypeScript 5.7 + Vite 6 | Node.js `>= 20`，包管理器固定 `pnpm 9.x`（部署脚本用 `9.15.0`） |
| **样式与组件** | Tailwind CSS v4 + Radix UI + Ant Design 5 + Lucide Icons + `react-resizable-panels` | 全站统一浅色（slate/blue/violet）视觉风格 |
| **状态管理** | Zustand v5（`persist` middleware） | 所有持久化 store 变更结构必须提供纯函数 `migrate`；`taskStore` 用 `idb-keyval` 存 IndexedDB |
| **思维导图与 Markdown** | `markmap-lib` / `markmap-view` + `react-markdown` + `remark-gfm` + `rehype-katex` | 思维导图仅面向单章节，不设全局 Wiki 思维导图 |
| **后端框架** | FastAPI + Uvicorn + SQLAlchemy 2.0 + Pydantic v2 | Python `>=3.10,<3.13`（CI 用 3.10 `compileall` 强制兼容） |
| **包与环境管理** | `uv`（`backend/pyproject.toml` + `backend/uv.lock`） | 保持 `"setuptools<81"` 以兼容 `ctranslate2` 的 `pkg_resources`；不使用 `requirements.txt` |
| **音视频与文档解析** | FFmpeg + `faster-whisper` + `yt-dlp` + `pypdf` + `PyMuPDF` + `python-pptx` + MinerU | GPU 加速可选（`uv sync --extra gpu`），`ctranslate2.get_cuda_device_count()` 检测兜底 |
| **部署形态** | Docker 单镜像（Supervisor + Nginx + FastAPI）/ Docker Compose（CPU/GPU）/ Linux systemd + Nginx 一键脚本 | GPU Docker 编排统一采用 `docker-compose` |

> 桌面端 `BillNote_extension`（Tauri）版本独立维护（`tauri.conf.json` 当前 `2.4.5`），与 Web 端 `v3.0.0` 不同步，详见 `RELEASING.md`。

---

## 3. 核心实现原理与不变量

### 3.1 统一模型配置与角色分工（禁止 sidecar `.env` Key）
- 所有 AI 能力（笔记生成、VLM 框选问答、Wiki 课件编译、Wiki 对话、评论 AI 诊断）必须通过 SQLite `providers` / `models` 表与 `backend/config/ai_roles.json` 统一解析：
  `resolve_llm(provider_id=None, model_name=None, role="vlm"|"compile"|"chat")`（位于 `backend/app/services/wiki/llm.py`）。
- **严禁**从 `.env` 读取独立供应商 API Key（如 `DASHSCOPE_API_KEY`）。
- 内置供应商（OpenAI、DeepSeek、Qwen、Claude、Gemini、Groq、Ollama、MiniMax 等）通过 `seed_default_providers()` 按 `id` 幂等增量初始化，升级不覆盖已有 Key、不漏新厂商。
- **推理模型空响应必须显式报错**：MiniMax-M 等推理模型思考 token 计入 `max_tokens`，预算耗尽时 `finish_reason=length` 且正文为空，`llm.py::_create` 识别后抛 `LlmError`；主抽取调用不设 `default={}`，JSON 解析失败让任务显式失败。抽取/建页/问答 `max_tokens` 预留双倍余量（16000）。
- **超时与重试**：`resolve_llm` 的 OpenAI 客户端 `timeout=600`、SDK `max_retries=0`；`APITimeoutError`/`APIConnectionError` 无 `status_code` 且非内置 `TimeoutError` 子类，`llm.py::is_retryable` 按类名 + 文案（含 `timed out`）识别为可重试，重试由 `LlmGateway` 统一控制。

### 3.2 视频处理流水线（无字幕纠偏环节）
1. **下载与音频提取**：支持 Bilibili、YouTube、抖音、快手及本地上传（`/api/upload`）。优先尝试平台原生字幕/预抓字幕（`prefetched_transcript`），否则 FFmpeg 提取音频 + 选定转写引擎（`fast-whisper` / `groq` / `bcut` / `kuaishou` / `mlx-whisper`）。
2. **笔记生成与断点续跑**：通过 `NoteGenerator` 与 `UniversalGPT`（支持分块与非多模态供应商消息降级）生成 Markdown 笔记，写入 `note_results/{task_id}.json`。空转写（`chunks`/`partials` 均空）与空分段合并必须显式抛可读错误，不得让 `_merge_partials` 抛 `IndexError`；`universal_gpt._content_of` 对空正文显式报错。
3. **轻量状态控制**：暂停/恢复/查询状态（`pause_task` / `resume_task` / `task_status`）直接原子读写 `note_results/{task_id}.status.json`，**禁止实例化 `NoteGenerator()`**，避免触发 `WhisperTranscriber` 重型模型加载。
4. **笔记 format 语义**：`VideoRequest` 的 `link`/`screenshot` 布尔只影响下载策略；笔记里的链接/截图替换由独立的 `format: list[str]`（含 `'link'`/`'screenshot'`）驱动。`style` 是 `str = None`，Pydantic v2 下显式传 `null` 会 422（前端 zod nonempty 保证不传）。
5. **日志**：`app/services/note.py` 的 logger 必须用 `get_logger`（带 `app.log` 文件 handler）；`routers/note.py::_run_note_task_worker` 在 `generate()` 返回 None 时保留状态文件里服务层已写的真实错误，不得用「未生成有效笔记内容」覆盖。

### 3.3 1080p 视频播放、暂停框选 VLM 与全屏悬浮导图
- 本地视频经同源 `/uploads/` 提供服务，前端 `<video crossOrigin="anonymous">` 支持暂停时 Canvas 框选区域（`FrameCropOverlay.tsx`），截取高清局部图像连同时间戳、上下文问题发往 `POST /api/ext/vlm/ask-frame`（`role="vlm"`）。
- 全屏模式**不使用** `controlsList="nofullscreen"`（Chrome 会显示置灰坏按钮），而是 CSS 隐藏原生全屏图标并调用容器 `requestFullscreen()`，使右上角悬浮思维导图（`MarkmapComponent`）在全屏下正常叠加并随播放时间戳实时高亮跟随。

### 3.4 零嵌入课程级 LLM Wiki（对齐 `GD4AI/obsidian-llm-wiki`）
- **模块化分层**：核心逻辑位于 `backend/app/services/wiki/`（`frontmatter` / `slug` / `terms` / `graph` / `store` / `prompts` / `llm` / `ingest` / `query` / `lint` / `migrate` / `replace` / `ledger` / `mineru` / `contradiction`），`backend/app/routers/wiki_ext.py` 仅做参数校验与鉴权。
- **零嵌入检索（BM25F + Monte Carlo PPR）**：不依赖 ChromaDB/ONNX/向量库，以 `[[双链]]` 作为显式知识图谱。问答五级种子级联（`query.py`，返回 `arm` 标签 + `pure_llm` 标志）：
  1. 词法 BM25F（`terms.py`，含中文 bigram 分词）→ `Lex+PPR`
  2. LLM 关键词扩展 → `LLM+PPR`（`llm_augmented=true`）
  3. 本地子串扫描 → `Lex++PPR`
  4. LLM 选种
  5. PPR 图扩展（`graph.py`）；全不命中（FALLBACK）→ `LLM+KB` 且 `pure_llm=true`（「非词条依据」提示，不注入任何词条正文）。
  > BM25F 字段权重与 PPR 蒙特卡洛采样次数等算法内部常量：待确认（以 `terms.py` / `graph.py` 实现为准）。
- **目录与规范**：
  - 原始课件只读存放于 `raw/`；词条按类型分目录存放于 `wiki/{entities,concepts,sources,contradictions,pages}`，外加 `wiki/{index.md,log.md,schema/config.md}`；
  - **Frontmatter 固定键序**：`type, created, updated, sources, tags, aliases, reviewed, contradictions, source_file, content_hash`；列表内 `[[双链]]` 一律加双引号；frontmatter 由代码裁定，模型输出只作参考；
  - **`index.md` 严格行格式**：`- [[entities/slug|标题]] \`aliases: A, B\` \`source: slug\` - 摘要`（行内不得插入其它反引号标记，否则 `parse_index_pages` 匹配不到）；
  - **`reviewed: true` 只追加不覆盖**：已审阅词条正文一字不改，新信息由代码追加到文末小节；
  - **逐字引用程序化注入**：`## 来源提及` 由 `store.inject_mentions_section` 写入，模型无法伪造引用格式；
  - **问答只读、显式沉淀**：`/wiki/query` 与 `/vlm/ask-frame` 不后台静默回写；管理员点「存入知识库」显式调用 `POST /api/ext/wiki/ingest-answer`（按来源页 `content_hash` 幂等去重）；
  - **Lint 因果序**：`补别名 → 合并重复 → 修死链 → 连孤儿 → 补空页 → 重打标签`（不可调换）；Lint 后台 job 化，阶段 `scan → dedup → phase0~5 → finalize`；
  - **旧词条迁移**：`POST /api/ext/wiki/migrate-pages` 将历史 `wiki/pages/*.md` 归位至 `entities/`、`concepts/`、`sources/`（frontmatter `type` 优先，其次 LLM 批量分类，最后保守归概念；只移动不删除，目标同名跳过，`[[pages/x]]` 双链自动改写，收尾重建 index + 写 log）；
  - **矛盾人工裁定**：`POST /api/ext/wiki/contradiction/resolve`（`services/wiki/contradiction.py`）：`record` 把结论写入矛盾页「## 解决建议」并标 `reviewed: true` 留档；`resolve` 额外删页并从全库词条 frontmatter `contradictions:` 移除引用（正文双链降级纯文本防死链）；可选 `page_edits` 同步修正涉及词条正文（一律标 reviewed）；收尾重建 index + 写 `CONTRADICTION-RESOLVE` 审计。Lint 只扫描报告矛盾标记，不自动消解。
- **PDF 课件先经 MinerU 转换**：`parse_courseware` 对 PDF 优先走 MinerU（`services/wiki/mineru.py`）转 Markdown 再摄入；启用开关/token/解析版本/模式在设置页「存储与模型分工」配置（`MineruConfigManager` → `config/mineru.json`，已 gitignore，不进代码/.env/提交历史）；未启用回退 pypdf；转换失败显式失败可重试，不静默降级；结果按内容哈希缓存 `{store}/pdf_cache/{sha256}.md`。
- **全局共享开关 `wiki_scope`**（`storage_config_manager`，枚举 `course`|`global`，默认 `course`）：`global` 时 `wiki_ext.py::_wiki_paths` 忽略 course 参数统一指向根库（`get_wiki_store(base, "kcsm")`），所有 wiki 端点经此漏斗自然全局化；`_get_course_lock` 统一返回 `__global__` 单锁串行化跨课程写入；`get_wiki_store` 本身不改，开关可逆。

### 3.5 分离上传暂存 → 一键「生成课程」与 N:M 视频-课件绑定
- **暂存先行**：
  - 「视频上传」仅调用 `/api/upload` 落盘并缓存于 `courseStore.stagedVideos[courseId]`，不立即启动转写/笔记；
  - 「课件上传」仅调用 `POST /api/ext/wiki/upload-raw`（仅落盘 `raw/`，不触发摄入）并缓存于 `courseStore.stagedCourseware[courseId]`。
- **一键「生成课程」**：① 暂存视频批量提交 `/api/generate_note` 并归属当前课程；② 暂存课件提交 `POST /api/ext/wiki/ingest-staged` 启动后台编译；③ 自动建立 N:M 映射（`/api/chapter/batch-bind`，规则见 §3.10）；④ 清空暂存区并在任务中心实时展示进度。
- **N:M 绑定模型**：前端以 `chapterPdfsMap: Record<string, string[]>` 为主数据源（同步维护 `chapterPdfMap` 兼容旧版），支持单节视频绑定多份 PDF 与单份 PDF 批量关联多节视频。后端 `video_tasks.pdf_filename` 为单值兼容字段，N:M 真值在前端 store + `GET /api/chapter/bindings` 水合。

### 3.6 选择性 GZip + HTTP 206 Range PDF 流式加载
- `backend/main.py` 采用**选择性 GZip 中间件**，跳过 `/api/ext/wiki/raw/`、`/uploads/`、`/api/admin/backup/download/`、`/api/admin/kb/download/` 及二进制 `Content-Type`（`application/pdf`、`video/`、`audio/`、`application/zip`、`image/`）。
- `GET /api/ext/wiki/raw/{filename}` 支持标准 HTTP Byte-Range（`206 Partial Content`、`Accept-Ranges: bytes`、`ETag`、`Cache-Control`、`Content-Disposition: inline; filename*=UTF-8''...`），浏览器 PDF 查看器首屏秒开。
- Nginx 在 `/api/ext/wiki/raw/` 与 `/uploads/` 上关闭代理缓冲（`proxy_buffering off; proxy_request_buffering off;`）。

### 3.7 统一后台任务进度中心
- `backend/app/services/task_center.py` 维护线程安全的内存任务注册表，实时聚合：视频笔记任务（读 `note_results/*.status.json`，`kind="video"`）、Wiki 课件摄入任务（`kind="wiki"`）、知识库清空/导出/导入（`kind="kb"`）、应用备份/还原/初始化（`kind="backup"`/`"system"`）。
- 视频阶段→进度映射 `_VIDEO_STAGE_PROGRESS`（后端）与前端 `src/utils/taskProgress.ts::VIDEO_STAGE_PROGRESS` **必须同步**：`PENDING=5 / PARSING=15 / DOWNLOADING=30 / TRANSCRIBING=55 / SUMMARIZING=80 / FORMATTING=90 / SAVING=95 / PAUSED=50 / SUCCESS=100 / FAILED=100`。
- 前端通过侧边栏 `BackgroundTaskCenterButton` 每 3 秒轮询 `GET /api/tasks/center`，提供按类型筛选、实时进度条、暂停/恢复/取消/重试、ZIP 下载与移除已完成任务（`dismiss`，仅管理员）。

### 3.8 知识库清理与 3 档应用备份/还原/初始化
- **3 档作用域（`scope`，`VALID_SCOPES=(config,courses,all)`）**：
  - `config`：`backend/config/*.json` + SQLite `providers`/`models`/`auth_users` 导出（`config_db.json`）；
  - `courses`：`wiki_store_dir`/`note_results_dir`/`uploads_dir`/`screenshots_dir` + SQLite `video_tasks`/`course_comments` + 前端 `client_state`（`courses`/`activeCourseId`/`taskCourseMap`/`chapterPdfsMap`/`chapterPdfMap`/`tasks`）；
  - `all`：`config` + `courses` + 完整 `bili_note.db`。
- 所有 ZIP 解压强制 **Zip-Slip 路径穿越校验**；清理操作真实删除磁盘文件；长耗时操作后台线程执行并经 `task_center` 上报。
- **global 模式清理边界**：`run_wiki_clear` 单课程清空被拒绝（路由 400 / service `ValueError`，提示改用全量清理）；`clear_all_courses` 不变；知识库导出/还原的 course 分支在 global 模式统一指向根库。

### 3.9 视频/课件替换与资产处置（`chapter_manage.py` + `services/wiki/replace.py`）
三个替换端点均在 `/api/chapter` 前缀下、仅管理员，**同内容 sha256 判定口径统一**：上传字节与磁盘当前文件 `hashlib.sha256(...).hexdigest()` 相同 → 直接返回 `{skipped:true, identical:true}`，不动任何资产、不重摄入。

- **`replace-video`（单章节视频替换）**：`Form(task_id)` + `File(file)`。在途守卫（§3.10）→ 同哈希跳过 → 落盘 `uploads/{safe_name}` → `insert_video_task(new_stem,"local",task_id)` 幂等 upsert + `update_display_name` → 若已有 `.status.json` 则**追加** `video_replaced_at`（无状态文件不凭空造，避免幽灵任务）。**旧视频文件保留，不自动重新生成笔记**。返回 `{task_id, video_url, filename, display_name, video_replaced_at}`。
- **`replace-pdf`（单章节课件替换，两段式）**：`Form(task_id, file, course="kcsm", provider_id?, model_name?, video_context="", confirm=False)`；白名单 `.pptx/.pdf/.md/.txt`。
  - `confirm=False`（dry_run）：返回 `{dry_run:true, new_name, old_raw, old_source_slugs, other_refs, will_delete_old_raw}`；`new_name` 由 `predict_raw_name` 不落盘预测（与 `_save_raw_file` 同口径）；`other_refs` 排除即将被标 superseded 的旧来源页。
  - `confirm=True`（执行）：在途守卫 → 旧 raw 队列 busy（`stage != failed`）则 409 → **先 `resolve_llm(role="compile")` 验证模型可用再动资产** → `_save_raw_file` 落盘 → `update_pdf_filename` 改绑定 → 建 job 并随队列落盘 `replace_cleanup={old_raw,new_raw,task_id,course}` → `bg.add_task` 后台摄入。**提交失败回滚绑定**（旧 raw/旧来源页未动，旧资产无损）。同名替换（`cleanup is None`）走 `force=True` 重摄入刷新词条。
- **`replace-pdf-asset`（资产级课件替换，N:M 整体迁移）**：`Form(old_filename, file, course="kcsm", provider_id?, model_name?)`。旧 raw 不存在 → 404；同哈希跳过；旧 raw 队列 busy → 409；对**所有**绑定旧课件的章节逐一在途守卫；`resolve_llm` 预验 → `_save_raw_file` → `remap_pdf_filenames({old:saved})` 迁移全部绑定 → 建 job（`replace_cleanup.task_id=None`）→ 后台摄入。**提交失败反向 `remap_pdf_filenames({saved:old})` 回滚**。返回 `{skipped:false, old_raw, pdf_filename, job_id, migrated_bindings, replace_cleanup}`。
- **收尾清理不变量（`perform_replace_cleanup`，摄入 `done` 分支调用，cleanup 随队列落盘故重启续跑不丢）**：
  1. `mark_sources_superseded`：旧来源页 frontmatter 追加 `superseded` 标签 + `superseded_by` 双链（新来源页已生成 → `[[新页rel_path|new_raw]]`，否则退化 `raw/{new_raw}`），**正文一字不动**；
  2. `raw_reference_report` 复查旧 raw 全部引用：`db_bindings`（排除被替换章节自身）+ 非 superseded `source_pages` + `queue_jobs`；
  3. **三类引用全空才 `unlink` 旧 raw**，否则保留并写 `kept_reason`；
  4. **绝不触碰 `note_results` 与实体/概念词条正文**。
- **重命名（`rename`）**：同步重命名磁盘文件并改写全部引用（`rewrite_raw_references` 只替换完整 `raw/<旧名>` token，不做裸文件名全文替换；`rewrite_queue_raw_paths` 改写队列 `raw_path`/`filename`；其他章节绑定、来源页 `source_file`、视频 DB `video_id`），目标同名 409 不静默覆盖，在途守卫，收尾重建 index。

### 3.10 自动配对规则与解绑墓碑
- **在途守卫 `_ensure_not_in_flight`**：`_TERMINAL_TASK_STATUSES = {"SUCCESS","FAILED","FAILD"}`；任务状态非终态（含 `PAUSED`）→ 409；存在 `{task_id}.meta.json` 断点记录 → 409。
- **`match_pdf_for_video` 四级匹配（从严格到宽松，命中即返回）**：
  1. 主干完全相同（`_stem` 去扩展名）；
  2. 主干去版本号后相同（`_strip_version`，正则 `[-_ ]?[vV]\d+(\.\d+)*$`）；
  3. 归一化后完全相同（`_normalize`：去扩展名 → 去版本号 → 去 `[\s\-_—–·]+` 分隔符 → 小写）；
  4. 归一化后**前缀包含且短侧 ≥ 6 字符**（`longer.startswith(shorter)`）——允许课件名带额外后缀，但**禁止任意子串互含**（短标题如「简介」「安装」会跨单元误配）。
- **`batch-bind` 视频名优先级**：`video_names[idx]`（前端显式传入）> `display_name` > `video_id`；候选课件 = 前端传入 `pdf_filenames` ∪ `raw/` 目录实存文件，`sorted` 后逐一匹配。返回 `{matched, unmatched_tasks, total_matched}`。
- **解绑墓碑 `pdfUnbindTombstones: Record<string, boolean>`**（`courseStore`）：用户显式解绑过的章节，自动关联**不得复活**这些章节；手动重新绑定即清除墓碑。配合 `GET /api/chapter/bindings` 返回的 `known_task_ids`（含无绑定章节），前端据此区分「本地残留绑定」与「在本设备解绑过」。

### 3.11 中断恢复与优雅停机（崩溃 / Ctrl-C / 重启）
- **统一策略：断点落盘 + 启动续跑**。长耗时任务开跑前把重跑所需全部参数写盘，进程被 `kill -9`/OOM/Ctrl-C 打断后由启动钩子捞回。
- **视频断点**：`note_results/{task_id}.meta.json`（`note.py::_save_video_task_meta`）在投递线程池**之前**写入；成功保存笔记或终态时删除。`recover_unfinished_video_tasks()` 在 lifespan 扫描：终态或已有 `{task_id}.json` → 清理 meta；`PAUSED` → 保持暂停；其余 → 重写 `PENDING` 重新入队。
- **幽灵任务收敛**：状态停在 `DOWNLOADING/TRANSCRIBING/...` 但**无 meta** 的历史任务，启动统一改 `FAILED` 并提示「断点缺失，请重新发起」。
- **课件 Wiki 队列**：`{WIKI_STORE_DIR}/_ingest_queue.json` 持久化摄入参数；成功/取消移除条目，**失败保留（`stage=failed`）供 `POST /api/ext/wiki/jobs/{id}/retry` 按原参数重试**；停机时非终态重置 `queued`（`paused`/`failed` 保留），启动 `recover_unfinished_wiki_jobs()` 重投非终态（failed 恢复为可重试失败任务，不自动续跑），`raw_path` 已不存在的记录直接丢弃。**队列状态字段是 `stage` 不是 `status`**；失败真因随队列落盘（`_update_wiki_queue_stage(..., error=str(e))`），恢复回填内存 job 的 `error`/`message`，retry 清空 `error`。
- **优雅停机**：`main.py::_shutdown_gracefully()` 顺序固定「保存断点 → `task_serial_executor.shutdown(cancel_futures=True)` + `shutdown_wiki_ingest_executor()` → 启动停机看门狗」；看门狗在 `BILINOTE_SHUTDOWN_GRACE_SECONDS`（默认 3s）后 `os._exit(0)`。
- **重启服务按钮**：`POST /api/admin/system/restart`（管理员）先同步落盘断点，再延迟 0.8s 结束进程，按托管方式分流（supervisord/Docker `os._exit(0)`、systemd `os._exit(1)` 触发 `Restart=on-failure`、standalone `_spawn_replacement()`）；无法识别启动命令返回 400。**禁止在此链路实例化 `NoteGenerator()`**。
- **就绪判定用 boot_id**：`app/utils/boot_info.py` 每次启动生成 `BOOT_ID`，`GET /api/sys_health` 回传；前端 `restartBackendService()` 必须轮询到 `boot_id` **变化**才算重启完成。
- **调试开关**：`BILINOTE_DISABLE_AUTO_RECOVERY=1` 关闭启动自动恢复。

---

## 4. 完整数据模型与存储布局

### 4.1 SQLite 数据库表结构（`backend/bili_note.db`）

> SQLAlchemy 模型位于 `backend/app/db/models/`（`providers.py` / `models.py` / `video_tasks.py` / `chat_feedback.py`）；`auth_users` / `course_comments` / `study_progress` 由 `auth_comments.py` 用原生 `sqlite3` `CREATE TABLE IF NOT EXISTS` 建表。`_db_path()` = `DATABASE_URL` 或默认 `sqlite:///bili_note.db`。

| 表名 | 字段（类型 / 约束） | 说明 |
| :--- | :--- | :--- |
| `providers` | `id (String PK)`, `name (String NOT NULL)`, `logo (String NOT NULL)`, `type (String NOT NULL)`, `api_key (String NOT NULL)`, `base_url (String NOT NULL)`, `enabled (Integer default 1)`, `created_at (DateTime server_default now)` | AI 模型供应商配置 |
| `models` | `id (Integer PK autoincrement)`, `provider_id (Integer NOT NULL)`, `model_name (String NOT NULL)`, `created_at (DateTime)` | 各供应商已启用模型 |
| `video_tasks` | `id (Integer PK)`, `video_id (String NOT NULL)`, `platform (String NOT NULL)`, `task_id (String UNIQUE NOT NULL)`, `display_name (String NULL)`, `pdf_filename (String NULL)`, `created_at`, `updated_at (onupdate now)` | 视频任务、章节显示名与默认课件绑定 |
| `auth_users` | `id (INTEGER PK AUTOINCREMENT)`, `email (TEXT UNIQUE NOT NULL)`, `name (TEXT NOT NULL)`, `role (TEXT NOT NULL DEFAULT 'student')`, `password_hash (TEXT NOT NULL)`, `enabled (INTEGER NOT NULL DEFAULT 1)`, `created_at (TEXT NOT NULL)` | 管理者与学员账号 |
| `course_comments` | `id`, `course (TEXT DEFAULT 'KCSM')`, `task_id (TEXT DEFAULT '')`, `chapter_title (TEXT DEFAULT '')`, `user_email (TEXT NOT NULL)`, `user_name (TEXT NOT NULL)`, `user_role (TEXT DEFAULT 'student')`, `category (TEXT DEFAULT '课程内容')`, `timestamp_sec (REAL)`, `content (TEXT NOT NULL)`, `created_at (TEXT NOT NULL)` | 章节评论与时间戳反馈 |
| `study_progress` | `id`, `user_id (INTEGER NOT NULL)`, `task_id (TEXT NOT NULL)`, `completed (INTEGER DEFAULT 0)`, `progress_ratio (REAL DEFAULT 0)`, `updated_at (TEXT NOT NULL)`, `UNIQUE(user_id, task_id)` | 学员章节学习进度 |
| `chat_feedback` | `id (Integer PK)`, `user_id (Integer NOT NULL index)`, `message_id (String(96) NOT NULL index)`, `session_id (String(96) NULL index)`, `task_id (String(96) NULL index)`, `course (String(128) NULL)`, `rating (String(8) NOT NULL, 'up'\|'down')`, `question (Text)`, `answer (Text)`, `created_at`, `updated_at`, `UNIQUE(user_id, message_id)` | AI 问答点赞/点踩（同用户+同消息 upsert 一条） |

- **令牌签名密钥**：`AUTH_SECRET` 环境变量，或 `_db_path().parent/auth_secret.key`（权限 `0600`）；`TOKEN_EXPIRE_HOURS` 默认 168。

### 4.2 配置文件与文件系统目录布局

```text
<BiliNote Root>/
├── .env                                # 运行时环境变量（不含 LLM API Key）
├── backend/
│   ├── bili_note.db                    # SQLite 主库（Docker 单镜像挂载于 data/bili_note.db）
│   ├── config/
│   │   ├── transcriber.json            # 转写引擎与 Whisper 模型尺寸
│   │   ├── downloader.json             # 平台 Cookie 配置
│   │   ├── proxy.json                  # 全局代理配置
│   │   ├── storage.json                # 存储路径 + wiki_scope（course|global）
│   │   ├── ai_roles.json               # 模型角色分工（vlm / compile / chat）
│   │   └── mineru.json                 # MinerU 开关/token/版本/模式（gitignore，不进提交历史）
│   ├── data/
│   │   ├── wiki_store/                 # LLM Wiki 根目录（WIKI_STORE_DIR，默认 ./data/wiki_store）
│   │   │   ├── raw/ & wiki/            # 默认课程 kcsm（向后兼容根路径）
│   │   │   ├── _ingest_queue.json      # 课件摄入持久化队列（stage 字段）
│   │   │   ├── _merge_rename_map.json  # 合并课程改名映射（global 模式）
│   │   │   ├── pdf_cache/{sha256}.md   # MinerU 转换结果按内容哈希缓存
│   │   │   └── {course_slug}/
│   │   │       ├── raw/                # 只读原始课件（PDF / PPTX / MD / TXT）
│   │   │       └── wiki/
│   │   │           ├── index.md        # 词条总索引（严格行格式）
│   │   │           ├── log.md          # 知识库演进日志
│   │   │           ├── schema/config.md# 可编辑编排规范（上限 256 KB）
│   │   │           ├── entities/       # 实体词条
│   │   │           ├── concepts/       # 概念词条
│   │   │           ├── sources/        # 来源摘要页（含 superseded 标记）
│   │   │           ├── contradictions/ # 冲突记录页
│   │   │           └── pages/          # 历史平铺词条（支持一键迁移）
│   │   └── backups/                    # 应用备份 .zip 存档目录
│   ├── note_results/
│   │   ├── {task_id}.json              # 生成完成的笔记与转写结果
│   │   ├── {task_id}.status.json       # 轻量任务状态与进度（含 video_replaced_at 追加标记）
│   │   └── {task_id}.meta.json         # 断点续跑元数据（投递前写、终态删）
│   ├── uploads/                        # 上传的本地视频文件（UPLOADS_DIR）
│   ├── static/screenshots/             # 笔记引用的视频关键帧截图
│   └── models/whisper/                 # 本地 Whisper 模型缓存
```

- **`storage.json` 字段**：`uploads_dir`（`UPLOADS_DIR` || `uploads`）、`note_output_dir`（`NOTE_OUTPUT_DIR` || `note_results`）、`wiki_store_dir`（`WIKI_STORE_DIR` || `./data/wiki_store`）、`screenshots_dir`、`wiki_scope`（`course`|`global`，默认 `course`）。
- **`mineru.json` 字段**：`enabled`、`api_token`、`model_version`（`vlm`|`pipeline`）、`api_base`（默认 `https://mineru.net/api/v4`）、`mode`（`online`|`local`）、`local_base_url`（默认 `http://127.0.0.1:8080`）；`GET /api/mineru_config` 额外回传 `available_versions`（`MODEL_VERSIONS`）与 `available_tiers`（`LOCAL_TIERS`）；轮询超时 `MINERU_POLL_TIMEOUT`（默认 1800）。
- **`ai_roles.json`**：`{vlm, compile, chat}` 各 `{provider_id, model_name}`。

### 4.3 前端 Zustand 持久化 Store 规范

> 改结构必须写纯函数 `migrate`，否则用户历史丢失。`taskStore` 存 **IndexedDB**（`idb-keyval`，DB `keyval-store` / store `keyval` / key `task-storage`），其余存 `localStorage`。`createJSONStorage` 期望 **JSON 字符串**（自动化注入种子须 `put(JSON.stringify(state), 'task-storage')`）。

| Store 文件 | 持久化 Key | 版本与迁移 | 核心状态 |
| :--- | :--- | :--- | :--- |
| `authStore` | `bilinote-auth-storage` | 无 version（仅 `name`） | `token`, `user ({id,email,name,role})`, `getAuthHeaders()` |
| `courseStore` | `bilinote-course-storage` | **v2**（`migrateCourseStateV1`） | `courses`, `activeCourseId`（默认 `kcsm`）, `taskCourseMap`, `chapterPdfsMap`（N:M）, `chapterPdfMap`（兼容）, `pdfUnbindTombstones`, `stagedVideos`, `stagedCourseware`, `autoIngestToWiki`（默认开）, `courseSortMode`, `chapterSortMode`, `manualChapterOrder` |
| `chatStore` | `bilinote-chat-storage` | **v4**（v1→v2→v3→v4 纯函数链） | 按 `taskId` 分组多会话；每会话 `id/title/taskId/courseId/pinned/createdAt/updatedAt/messages[]`（消息含稳定 `id`）；**v4 新增会话级 `systemPrompt`/`providerId`/`modelName`**（空=跟随角色分工） |
| `taskStore` | `task-storage`（IndexedDB） | **v3**（v0→v1 清洗 think 块；v1→v2 `queueClearedAt`；v2→v3 `videoReplacedAt`） | 章节任务列表 `tasks[]`、`currentTaskId`、表单默认参数、`transcript` |
| `notificationStore` | `bilinote-notifications-storage` | **v2**（`migrateNotificationStateV1ToV2`） | `items[]`（`kind: video\|wiki`、`dedupeKey`）、`archived[]`（全部已读后整批归档，`MAX_ARCHIVED=200`）；dedupe 只针对未归档条目 |
| `configStore` | `system-store` | 见源码（界面偏好） | 界面布局偏好、导图粒度、Wiki 自动跟随/入库开关 |

### 4.4 摄入队列、台账与任务中心数据结构
- **摄入队列条目（`_ingest_queue.json` / 内存 job）**：`{id, filename, text, provider_id, model_name, video_context, course, source_tags[], force, raw_path, stage, error?, replace_cleanup?}`；`stage ∈ {queued, parsing, compiling, analyzing, organizing, writing, done, failed, paused, cancelled}`（状态字段名为 `stage`）。`replace_cleanup={old_raw,new_raw,task_id,course}` 随队列落盘。
- **摄入台账（`services/wiki/ledger.py::build_ingest_ledger`）**：返回 `{course, items}`；课件条目 `{kind, name, course（course:* 标签，无标签回退空串）, status（done/failed/运行 stage/not_ingested）, source_page, error, touched_pages, updated, skipped, skip_reason}`；`RUNNING_STAGES={queued,parsing,compiling,analyzing,organizing,paused}`；视频笔记按 `source_file` 或 slug 同源回配（`match_key`），global 模式 `all_courses=True` 时按课程+文件名消歧，jobs 历史种子按 `content_hash` 去重。
- **任务中心条目（`GET /api/tasks/center`）**：`{id, kind, title, course, stage, status, progress, message, download_url?, created_at, updated_at, extra?}` + `active_count`；`kind ∈ {video, wiki, kb, backup, system}`。
- **Lint 阶段进度（`wiki_ext._LINT_PHASE_PROGRESS`）**：`phase0=30 / phase1=42 / phase2=55 / phase3=66 / phase4=78 / phase5=88`；前端 `taskProgress.ts::LINT_STAGE_ORDER=[scan,dedup,phase0..5,finalize]`、`WIKI_INGEST_STAGE_ORDER=[parsing,analyzing,writing,organizing,done]` 与后端 stage 序列同步。

---

## 5. 完整 REST API 规范

> 鉴权标注：`[Public]` 路由层无鉴权 dep、`[Auth]` `require_login_dep`、`[Admin]` `require_admin_dep`。响应统一 `R.success(data,msg)` / `R.error(msg)` 包裹（`{code,msg,data}` 结构，具体码值以 `app/utils/response.py` 为准：待确认）。`Form` = `multipart/form-data` 字段，`File` = 上传文件，未标注者为 JSON body（Pydantic 模型）。

### 5.1 认证、用户管理、评论与学习进度（`auth_comments.py`，前缀 `/api`）
- `POST /api/auth/login` `[Public]` — 邮箱密码登录，返回 `{token, user}`
- `POST /api/auth/register` `[Public]` — 学员自助注册（固定 `role='student'`）
- `GET /api/auth/me` `[Auth]` — 当前登录用户信息
- `POST /api/auth/change-password` `[Auth]` — 修改当前用户密码
- `GET /api/auth/users` `[Admin]` — 列出所有用户
- `POST /api/auth/users/batch-register` `[Admin]` — 批量邮箱辅助注册学员
- `PATCH /api/auth/users/{user_id}` `[Admin]` — 修改角色/启用状态/重置密码
- `DELETE /api/auth/users/{user_id}` `[Admin]` — 删除用户
- `GET /api/comments` `[Auth]` — 按课程/章节查询评论
- `POST /api/comments` `[Auth]` — 发表章节评论（可附 `timestamp_sec`）
- `DELETE /api/comments/{comment_id}` `[Auth/Admin]` — 删除本人或任意（管理员）评论
- `POST /api/comments/ai-analyze` `[Admin]` — LLM 汇总诊断课程与平台评论
- `POST /api/study-progress/report` `[Auth]` — 上报播放进度与完成状态
- `GET /api/study-progress` `[Auth]` — 当前用户学习进度
- `GET /api/study-progress/all` `[Admin]` — 全员学习进度统计

### 5.2 视频笔记与章节管理（`note.py` 前缀 `/api`；`chapter_manage.py` 前缀 `/api/chapter`）
- `POST /api/upload` `[Admin]` `File(file)` — 上传本地视频至 `uploads/`，返回访问 URL 与文件名（非法文件名 400）
- `POST /api/generate_note` `[Admin]` JSON `VideoRequest` — 提交笔记生成任务（本地源文件缺失前置校验直接 `R.error`，不入队）
- `GET /api/task_status/{task_id}` `[Public]` — 轻量读 `.status.json`（优先）/`.json`
- `POST /api/pause_task/{task_id}` / `resume_task/{task_id}` `[Admin]` — 单任务暂停/恢复（恢复时若有 meta 从断点重投）
- `POST /api/pause_all_tasks` / `resume_all_tasks` `[Admin]` JSON `BatchTaskControlReq?`（`task_ids[]`）— 批量暂停/恢复（兼扫 `NOTE_OUTPUT_DIR` 状态文件）
- `POST /api/delete_task` `[Admin]` JSON `DeleteTaskRequest`（`task_id?`）— 删除任务记录与磁盘产物
- `GET /api/image_proxy?url=` `[Public]` — 外部视频封面图片代理（带 Bilibili Referer）
- `POST /api/chapter/bind` `[Admin]` JSON `{task_id, pdf_filename}` — 单章节绑定课件
- `POST /api/chapter/batch-bind` `[Admin]` JSON `{task_ids[], pdf_filenames[], course="kcsm", video_names?[]}` — 自动配对（§3.10），返回 `{matched, unmatched_tasks, total_matched}`
- `POST /api/chapter/unbind` `[Admin]` JSON `{task_id}` — 解绑（不动任务本身）
- `GET /api/chapter/bindings` `[Public]` — 返回 `{bindings: list_pdf_bindings(), known_task_ids: list_known_task_ids()}` 供前端水合
- `GET /api/chapter/{task_id}` `[Public]` — 章节显示名与 PDF 绑定（不存在 404）
- `POST /api/chapter/rename` `[Admin]` JSON `{task_id, new_name, course="kcsm"}` — 重命名 + 改写全部引用（目标同名 409、在途 409）
- `POST /api/chapter/replace-video` `[Admin]` `Form(task_id)` + `File(file)` — 视频替换（§3.9）
- `POST /api/chapter/replace-pdf` `[Admin]` `Form(task_id, course?, provider_id?, model_name?, video_context?, confirm?)` + `File(file)` — 课件两段式替换（§3.9）
- `POST /api/chapter/replace-pdf-asset` `[Admin]` `Form(old_filename, course?, provider_id?, model_name?)` + `File(file)` — 资产级替换（§3.9）

> **`VideoRequest` 字段**（`note.py`）：`video_url:str`, `platform:str`, `quality:DownloadQuality`, `screenshot:bool=False`, `link:bool=False`, `model_name:str`, `provider_id:str`, `task_id:str?=None`, `format:list=[]`, `style:str=None`, `extras:str?=None`, `video_understanding:bool=False`, `video_interval:int=0`, `grid_size:list=[]`, `prefetched_transcript:dict?=None`。

### 5.3 课程 LLM Wiki、VLM 框选问答与对话反馈（`wiki_ext.py` / `chat_feedback.py`，前缀 `/api/ext`）
- `POST /wiki/upload-raw` `[Admin]` `File(files[])` + `Form(course="kcsm")` — 仅暂存课件到 `raw/`，返回 `{uploaded[], course}`（global 同名先比 sha256：相同幂等跳过，不同落 `{stem}__{课程slug}{suffix}`，再冲突追加序号）
- `POST /wiki/ingest-staged` `[Admin]` JSON `{course, filenames[]≥1, provider_id?, model_name?, video_context="", force=False}` — 批量触发暂存课件后台摄入（先 `resolve_llm(role="compile")`）
- `POST /wiki/ingest` `[Admin]` `File(files[])` + `Form(provider_id?, model_name?, video_context?, course?)` — 上传并立即摄入
- `POST /wiki/ingest-note` `[Admin]` JSON `{title="当前视频笔记", content≥10, provider_id?, model_name?, course}` — 视频笔记摄入（label=`视频笔记-{title}`，`source_tags=["video-note"]`）
- `GET /wiki/jobs?course=` `[Public]` — 摄入任务列表（global 返回全部课程），`{jobs: items[:10]}`
- `POST /wiki/jobs/{job_id}/pause|resume|cancel|retry` `[Admin]` — 控制摄入任务（retry 复用落盘队列原参数，清空 error）
- `DELETE /wiki/raw/{filename}?course=&force=` `[Admin]` — 删除原始课件；global 模式先查跨课程引用（来源页 `source_file` + `video_tasks.pdf_filename`），有引用 409 + `{message, references}`，`force=true` 强删
- `POST /vlm/ask-frame` `[Public]` JSON `FrameAskReq` — 框选画面 VLM 问答（`role="vlm"`，只读不回写）
- `POST /wiki/query` `[Public]` JSON `WikiQueryReq` — 只读课程问答（五级级联，不自动回写）
- `POST /wiki/ingest-answer` `[Admin]` JSON `WikiIngestAnswerReq` — 问答显式沉淀（按 `content_hash` 幂等），返回 `{saved, skipped, reason, created, updated, source_page, model}`
- `GET /wiki/scope` `[Public]` — `{wiki_scope}`（course|global）
- `GET /wiki/merge-rename-map` `[Public]` — `{rename_map}`（旧 raw 名 → `{new, course}`，供前端本地绑定水合重映射）
- `GET /wiki/overview?course=` `[Public]` — 目录树、索引项、词条清单、原始课件清单、审计日志
- `GET /wiki/page?path=` / `GET /wiki/page/{slug:path}` `[Public]` — 词条内容、frontmatter、入链/出链
- `GET /wiki/raw/{filename}` `[Public]` — 原始 PDF/PPTX 流式（HTTP 206、ETag、RFC 5987 中文头、跳过 GZip）
- `GET /wiki/raw-text/{filename}` `[Public]` — 提取原始课件纯文本
- `GET /wiki/ingest-ledger?course=&all_courses=` `[Public]` — 摄入台账（§4.4）
- `GET /wiki/graph?course=` `[Public]` — 知识图谱节点与边
- `GET /wiki/lint/report?course=` `[Public]` — 0-Token 只读健康巡检报告
- `POST /wiki/lint` `[Admin]` JSON `WikiLintReq` — 后台 job 化因果序修复，返回 `job_id`（运行中防重入 400，可幂等重跑）
- `POST /wiki/regenerate-index?course=` `[Admin]` — 重建 `index.md`
- `POST /wiki/migrate-pages` `[Admin]` JSON `WikiMigrateReq`（含 `dry_run`）— 迁移旧 `pages/*.md`
- `POST /wiki/merge-courses` `[Admin]` JSON `{dry_run}` — 存量课程库合并进根库（实跑需 global 模式且无在途摄入，否则 400；`kind="kb"` job；只移动不删除，单向门）
- `POST /wiki/contradiction/resolve` `[Admin]` JSON `WikiContradictionResolveReq` — 矛盾人工裁定（§3.4）
- `GET /wiki/schema` `[Public]` / `PUT /wiki/schema` `[Admin]` / `POST /wiki/schema/reset` `[Admin]` — 编排规范读写与重置（原样落盘，上限 256 KB）
- `GET /wiki/export-zip?course=&include_raw=True` `[Admin]` — 导出 Obsidian `.zip`（RFC 5987 中文头，跳过 GZip）
- `POST /chat/feedback` / `GET /chat/feedback` / `DELETE /chat/feedback/{message_id}` `[Auth]` — AI 对话 👍/👎（`rating` 字符串 `"up"`/`"down"`，Pydantic pattern 校验，传数字 422）

> **请求模型字段**（`wiki_ext.py`）：
> - `WikiQueryReq`：`question≥2`, `provider_id?`, `model_name?`, `note_context=""`, `course="kcsm"`, `include_citations=True`, `system_prompt=""`, `model_override=False`（True 时请求 provider/model 优先于 ai_roles chat）。
> - `FrameAskReq`：`lesson_title=""`, `timestamp_sec=0.0`, `subtitle_context=""`, `cropped_image_b64`（必填）, `question≥2`, `provider_id?`, `model_name?`, `course="kcsm"`。
> - `WikiIngestAnswerReq`：`question≥2`, `answer≥2`, `title=""`, `provider_id?`, `model_name?`, `course="kcsm"`。
> - `WikiContradictionResolveReq`：`course="kcsm"`, `page`, `resolution`, `action="record"|"resolve"`, `page_edits: [{path, body}]`。
> - `WikiNoteIngestReq`：`title="当前视频笔记"`, `content≥10`, `provider_id?`, `model_name?`, `course`。

### 5.4 模型供应商、转写、代理、MinerU 与系统配置（`provider.py` / `model.py` / `config.py`，前缀 `/api`）
- `provider.py`（全 `[Admin]`）：`POST /add_provider`、`GET /get_all_providers`、`GET /get_provider_by_id/{id}`、`POST /update_provider`、`POST /connect_test`。（`get_provider_by_name` 已注释，不存在）
- `model.py`：`GET /model_list` `[Public]`、`GET /model_list/{provider_id}` `[Public]`、`GET /model_enable/{provider_id}` `[Public]`、`POST /models` `[Admin]`、`GET /models/delete/{model_id}` `[Admin]`
- `config.py`（除三个健康端点外全 `[Admin]`）：
  - `GET /get_downloader_cookie/{platform}`、`POST /update_downloader_cookie`
  - `GET|POST /transcriber_config`、`GET|POST /whisper_models`、`DELETE /whisper_models/{name}`、`GET /transcriber_models_status`、`POST /transcriber_download`
  - `GET|POST /proxy_config`（回传 `effective` 实际生效代理）
  - `GET|POST /mineru_config`、`POST /mineru_config/test`（`GET` 回传 `available_versions`/`available_tiers`；test 失败 `R.error`）
  - `GET|POST /storage_paths`、`GET|POST /ai_roles`
  - `GET /sys_health` `[Public]`（结构化健康，回传 `boot_id`，子项 `ok|missing|error`）、`GET /sys_check` `[Public]`（轻量存活）、`GET /deploy_status` `[Public]`（部署监控，子项 try 包裹不 500）

### 5.5 全局后台任务进度中心（`tasks_center.py`，前缀 `/api/tasks`）
- `GET /api/tasks/center` `[Auth]` — 返回 `{tasks:[...], active_count}`，聚合 `video`/`wiki`/`kb`/`backup`/`system`（学员 401 时前端看板静默降级为本机任务状态）
- `POST /api/tasks/center/{job_id}/dismiss` `[Admin]` — 从列表移除已结束任务

### 5.6 知识库管理与全量应用备份/还原/初始化（`backup.py`，前缀 `/api/admin`，全部 `[Admin]`）
- `POST /wiki/clear` — 清空指定课程或全部课程 `wiki/`（可选 `include_raw:true`）并重建空索引；global 模式单课程清空 400
- `POST /kb/clear` — 需 `{confirm:"CLEAR_ALL_KB"}`，彻底清空 `wiki_store`/`uploads`/`note_results`/`screenshots` 磁盘文件及 `video_tasks` 表
- `POST /kb/export` — 后台打包知识库 `.zip`（返回 `{job_id}`）；`GET /kb/download/{job_id}` 下载
- `POST /kb/import` — 上传 `.zip` 后台导入（Zip-Slip 校验 + 进度回报）
- `POST /backup/create` — 按 `{scope:"config"|"courses"|"all", client_state?}` 后台打包（含 `manifest.json`），返回 `{job_id}`
- `GET /backup/download/{job_id}` — 下载备份 `.zip`（RFC 5987，跳过 GZip）
- `GET /backup/list` — 列出 `data/backups/` 历史备份
- `DELETE /backup/file/{filename}` — 删除指定历史备份文件
- `POST /backup/restore` — 上传 `.zip` + `scope` 后台还原文件与数据库，完成后 `job.extra.client_state` 返回前端状态快照供无缝回填
- `POST /system/init` — 需 `{scope:"courses"|"config"|"all", confirm:"INIT_SYSTEM"}`，按范围出厂初始化并重建默认管理员与内置供应商
- `POST /system/restart` — 重启后端服务（§3.11，先落盘断点再延迟结束进程，按托管方式分流）

### 5.7 旧版 RAG 对话（`chat.py`，前缀 `/api`，全 `[Admin]`，保留兼容）
- `POST /api/chat/index`、`GET /api/chat/status`、`POST /api/chat/ask` — 旧 ChromaDB 向量检索链路。**课程问答现走 `/api/ext/wiki/query`（零嵌入），不切回此链路**（国内环境拉取 AWS S3 ONNX 模型易卡死）。

---

## 6. 前端 UI 与交互规范

### 6.1 整体布局与左侧导航（`src/layouts/HomeLayout.tsx`）
- **顶级菜单项**（`handleNavItemClick(key, action)`，200ms 定时器区分单/双击，**双击任意顶级菜单把整个左侧导航收成图标栏** `toggleNav()`，再双击展开；200ms 是刻意手势判定窗口）：
  - `workspace`「学习工作区」、`courses`「课程与章节」（下方嵌套一级课程目录，可整组折叠，状态存 `bilinote-nav-course-group-collapsed`，菜单右侧箭头控制）；
  - `wiki`「知识库」→ `WikiKnowledgePanel` 全屏独立面板（`HomePage` 保持挂载）；
  - `board`「关联看板」（位于「知识库」下方）→ `CourseBindingBoard` 独立弹层（`z-[60]`，压在 Wiki `z-50` 之上）；`onClick` 设 `boardCourse = active || courses[0]?.name || 'kcsm'`。
- 「新建章节」嵌套在每个课程条目下（`handleCreateChapter(courseId)` 先选中课程再开表单，保证归属）；「新建课程」独立一行（管理员快捷操作），两者不并排。
- 底部固定 **`<BackgroundTaskCenterButton />`**（唯一任务入口，含原批量队列，活跃计数徽标）+ 用户菜单（消息中心全员可见 / 系统设置仅管理员）+ 退出。
- 跨组件打开事件：`bilinote-open-wiki-panel`、`bilinote-open-board`。
- **章节抽屉（`NoteHistory.tsx`）**：当前课程章节列表，含学习进度条、搜索、自然数字/时间/手动拖拽排序、跨课程移动、N:M 配套课件数量徽标，以及既有「替换视频/替换课件」入口（仅管理员）。

### 6.2 课程内容生产表单（`NoteForm.tsx`）
- 拆分「视频上传 / 视频链接」与「课件上传」两独立区域，均带实时进度条与已暂存文件列表（支持单项删除）。
- 上传视频仅落盘暂存、上传课件仅 `upload-raw` 暂存，**均不自动启动生成**；主操作「生成课程」一次性编排视频笔记 + 课件摄入 + N:M 自动绑定，保留单独处理视频/单独摄入课件快捷选项。
- 所有 `<input type="file">` 的 `onChange` 末尾必须 `e.target.value = ''`（否则删除后重传同名文件不触发）。

### 6.3 课程学习工作区（可拖拽分屏）
- 拖动 `ResizableHandle` 时给左右面板加 `pointer-events-none select-none`，防 PDF `<iframe>` 吞鼠标事件。
- **视频播放器（`VideoCropPlayer.tsx`）**：暂停框选 VLM 提问、「全屏+导图」按钮；全屏用容器 `requestFullscreen()` + CSS 隐藏原生全屏图标（**无字幕 track / AI 修复字幕按钮**，该能力已移除）。
- **配套讲义标签页（`ChapterPdfTab.tsx`）**：单节视频绑定多份 PDF（顶部标签胶囊切换 + `+ 关联/上传更多课件` + 单项解绑）、「批量关联到多节视频」、内嵌 `#view=FitH&navpanes=0` 自适应宽度、新窗口秒开（HTTP 206）与下载。
- **课程知识库标签页（`KarpathyWikiTab.tsx`）**：`mode='companion'`（默认章节伴随）| `'manage'`（管理 UI 仅管理员）；按 `entities/concepts/sources/contradictions/pages/raw` 分类树浏览，Obsidian 属性头、`reviewed:true` 锁定标识、双向链接底栏、0-Token Lint 仪表盘与智能修复、编排规范在线编辑、旧词条一键迁移、矛盾裁定面板（`ContradictionResolvePanel.tsx`，仅管理员）、Obsidian `.zip` 导出；台账/看板仅 `admin + manage`；不保留独立提问入口。覆盖型浮层用实色令牌（`bg-muted`/`bg-card`），不用半透明（避免底层正文叠影）。

### 6.4 右侧 AI 对话面板（`ChatPanel.tsx`）
- 共用 `WikiMarkdown` 渲染（H2 紫条、引用紫边、代码深底，AI 正文 13px），展示检索模式徽标（`Lex+PPR`/`LLM+PPR`/`Lex++PPR`/`LLM+KB` + 非词条依据提示）、可点击引用词条、👍/👎 反馈、管理员「存入知识库」按钮。
- **会话级模型分工**：`providerId = session.providerId || task.formData.provider_id`；`modelOverride = Boolean(session.providerId && session.modelName)`；请求带 `include_citations:false`、`system_prompt = session.systemPrompt`。
- **长对话右侧悬浮导览条**：提问数 ≥ 2 时滚动区右缘显示 5 枚圆形按钮（置顶/上一条/对话目录/下一条/置底），悬浮滑出目录卡片（150ms 移出防抖），点击问题平滑滚动定位高亮（依赖消息稳定 `id`）。
- **时间分组历史会话**：头部「历史会话 + 新建会话」，按 已置顶/今天/近 7 天/近 2 周/近 1 个月/更早 分组，悬浮单行显示置顶（`Pin`）与删除（`Trash2`）。

### 6.5 弹窗式系统设置与数据管理（`SettingPage/Storage.tsx`）
- `Index.tsx` 保持 `HomePage` 挂载，`/settings/*` 以居中模态弹窗呈现并提供明确返回键，切换设置不中断底层视频播放与后台队列。
- 「存储位置与模型分工」页含路径、`vlm`/`compile`/`chat` 分工、**MinerU 配置（开关/token/版本/模式/连接测试）**、`wiki_scope` 全局共享开关，以及：
  - **知识库管理**：清空当前课程 Wiki（可选含 `raw/`）、一键清空整个知识库（二次确认词）、导出/导入 `.zip`；
  - **应用备份/还原/系统初始化**：3 档范围、一键备份 + 历史下载列表（含单删）、上传还原（自动回填前端 store）、系统初始化、重启后端服务。

### 6.6 关联看板（`src/components/ext/CourseBindingBoard.tsx`，独立画布）
- **数据源**：绑定主数据仍为 `courseStore.chapterPdfsMap`，落库复用 `bind`/`unbind`；实时进度读 `GET /api/tasks/center`（学员 401 静默降级本机状态）；失败节点展示后端持久化 `error`，可跳转来源词条或任务中心（携带定位信息自动切页签、滚动高亮）。
- **节点/连线与布局**：左视频节点（列 `x=40`）、右课件节点（列 `x=620`），行距 `ROW_GAP=70`、顶距 `TOP_PAD=56`，连线表 N:M 绑定；两列各按对侧相连节点索引均值做 **3 趟重心（barycenter）排序**减少交叉；用户拖拽过的位置按课程存 `localStorage`（`posStorageKey(course)`）并覆盖自动布局。`view={x,y,k}` 平移缩放，节点可拖拽（`nodeDragRef`，位移 > 3px 判为拖动）。
- **只读 vs 编辑态**：默认只读「查看 + 定位」；管理员可开「编辑关联」模式（`editMode && isAdmin`，紫条视觉提示）：视频节点拖到课件节点建绑定、点击连线二次确认解除（`confirmUnbind`）、详情面板勾选多选。
- **搜索定位 + 状态过滤**（仅视图态，不持久化）：`query` 关键词命中节点保留、未命中淡出（`dimmedIds`）；`Enter` 或「定位」按钮触发 `locateFirstMatch()` → `centerOnNode(id)`（节点中心对齐容器中心，沿用当前缩放）+ 选中；无命中 toast「无命中节点：请调整关键词或过滤条件」。`statusFilter ∈ {'all'(全部),'isolated'(孤立),'failed'(失败),'active'(进行中),'replaced'(已替换)}`，各带计数徽标。
- **快捷键**（`window.keydown`，输入框/TEXTAREA/SELECT/contentEditable/IME `isComposing` 忽略）：`Esc` 清选中连线/节点与确认条；`Delete`/`Backspace`（仅 `editMode && isAdmin && selectedEdge`）`preventDefault` 后直接 `doUnbind(edge.videoId, edge.pdfId)`。
- **指针捕获修复**：画布容器 `onPointerDown` 先 `if ((e.target).closest('button, input, select, a')) return`——交互元素不平移不 `setPointerCapture`，否则「解除绑定/取消」按钮的 click 被指针捕获吞掉失效。
- **右侧节点详情面板**：展示节点状态/绑定/进度；**「替换视频/替换课件」按钮仅管理员可见**（`isAdmin`），`video_replaced` 徽标；替换走 §3.9 端点，同哈希跳过 toast 提示；台账终态但任务中心无记录时支持看板内直接重新提交（`selectedCleaned`）。

### 6.7 任务中心与消息中心
- **任务中心**（`BackgroundTaskCenterButton` 滑出抽屉）：每 3 秒轮询，按 `kind` 筛选、实时进度条（统一从 `taskProgress.ts` 取标签/百分比/配色，不在组件写私有映射）、暂停/恢复/取消/重试、ZIP 下载、移除已完成（`dismiss`，管理员）；Lint 任务展示因果序阶段清单 + 进度条。
- **消息中心**（`notificationStore`）：`kind: video|wiki` 通知，全部已读后整批移入 `archived`（上限 200），「归档」页可回查/单删/清空；dedupe 只针对未归档条目，任务重试后再次完成会重新通知。
- **层叠/合并**：Wiki 面板（`z-50`）与关联看板（`z-[60]`）独立弹层；任务中心统一聚合原批量队列，不再保留独立批量任务入口。

---

## 7. 部署、CI/CD 与非功能约束

### 7.1 支持的部署模式
1. **Docker 预构建单镜像**：`jikcheng/bilinote:latest`（Supervisor + Nginx + FastAPI），持久化挂载 `data`/`config`/`static`/`models` 四子目录卷（**禁止**挂载整个 `/app/backend`）。
2. **Docker Compose（CPU/GPU）**：`docker-compose.yml`（三容器：backend `./backend:/app` + `./data/wiki_store:/app/data/wiki_store`，mem 4g，healthcheck `/api/sys_health`；frontend expose 80，512m；nginx `${APP_PORT}:80`，256m）与 `docker-compose.gpu.yml`；GPU 启动运维统一 `docker-compose`。
3. **Linux 源码一键部署（systemd + Nginx）**：
   - `scripts/deploy-linux.sh`（`--dir/--user/--port/--gpu/--auto-install/--skip-frontend/--skip-nginx`，默认 `/home/bilinote/BiliNote`、`bilinote`、`80`、`auto`；`WEB_ROOT=/var/www/bilinote`、`NGINX_CONF=/etc/nginx/conf.d/bilinote.conf`、`pnpm@9.15.0`，7 步）：检测依赖、清理 `.env` 行内注释、`uv sync --python 3.11 [--extra gpu]`、构建前端、渲染 `scripts/bilinote-backend.service.template`（占位符 `__USER__/__GROUP__/__APP_DIR__/__LD_LIBRARY_PATH__`，`ExecStart=.venv/bin/python main.py`，`Restart=on-failure`/`RestartSec=5`/`TimeoutStopSec=30`/`LimitNOFILE=65535`）、配置 Nginx（`proxy_buffering off`）与健康检查；
   - `scripts/bilinote-ctl.sh`：`start | stop | restart | status | logs | update | health | uninstall` 统一运维入口。
   - **后端代码改动后必须重启后端服务才生效**（`systemctl restart` 或 `bilinote-ctl.sh restart` 或设置页重启按钮）；前端 vite dev 模式 `git pull` 即生效，生产构建需重新 `pnpm build`。

### 7.2 工程与防坑红线
- **Python 3.10 语法兼容**：f-string `{...}` 表达式内禁止反斜杠或同种引号嵌套（PEP 701 要到 3.12）；先把含 `\n`/同种引号的表达式算成变量再插值。CI `.github/workflows/backend-check.yml` 用 3.10 `compileall` 兜底；本地自查 `uv run --python 3.10 --no-project python -m compileall -q app tests main.py`。
- **中文下载响应头**：所有 `FileResponse`/`StreamingResponse` 用 RFC 5987 `filename*=UTF-8''{quote(name)}`，避免 `latin-1` `UnicodeEncodeError`。
- **局域网 HTTP 剪贴板兜底**：`navigator.clipboard` 不可用时回退 `textarea + document.execCommand('copy')`。
- **同名文件重传**：`<input type="file">` `onChange` 末尾重置 `e.target.value=''`。
- **Docker 构建镜像源分离**：`Dockerfile.complete` 默认清华源；`.github/workflows/docker-build.yml` 经 `build-args` 传 `PIP_INDEX=https://pypi.org/simple`、`APT_MIRROR=deb.debian.org`（不在顶层 `env:` 引用 `${{ secrets.* }}`）。
- **Windows PowerShell 5.1 工具链**：修改代码/脚本一律用编辑器文件工具，不走 PS 文本管道（`Get-Content -Raw` 按 GBK 解码无 BOM UTF-8 会乱码）；语句分隔用 `;` 不用 `&&`；含引号的远端 Python 写成脚本文件上传执行。
- **前端「无新增报错」用基线对比**：`pnpm build` 只跑 `vite build`（不含 tsc）；验证改动用 `git worktree add --detach <父提交>` + 软链 `node_modules`，两边各跑 `pnpm exec tsc -b` 与 `pnpm lint`，归一化行列号后 `comm` 对比错误集合。
- **日志目录可隔离**：`BILINOTE_LOG_DIR` 覆盖日志目录；服务器跑 pytest 设 `BILINOTE_LOG_DIR=/tmp/bn_test_logs` 防污染生产 `app.log`；`importlib.reload(logger)` 的测试须在 finally 恢复原 env 再 reload。

---

## 8. 验收清单与回归测试

> 后端测试位于 `backend/tests/`（47 个文件），运行用 `uv run --frozen`（服务器 `.venv/bin/pytest`），并设 `BILINOTE_LOG_DIR=/tmp/bn_test_logs`。下列验收步骤均可执行，括号内为对应回归测试文件。

### 8.1 角色与鉴权
- [ ] 管理员登录可见全部管理入口；学员注册（`/api/auth/register`）后访问写入类接口返回 403；给管理员 uid 签 `role=student` token 仍按管理员放行（`test_wiki_auth.py`）。
- [ ] `GET /api/tasks/center` 学员可读、`dismiss` 学员 403；`/wiki/export-zip` 学员 403。

### 8.2 视频笔记与中断恢复
- [ ] 本地/平台视频生成笔记成功落 `{task_id}.json`；暂停/恢复/批量控制只读写 `.status.json` 不加载重型模型（`test_status_and_llm_resolution.py`）。
- [ ] `kill -9` 后重启：有 meta 的非终态任务重新入队、`PAUSED` 保持、无 meta 的幽灵任务收敛 `FAILED`（`test_interrupt_recovery.py`）。
- [ ] 空转写/空正文显式报可读错误；推理模型空响应抛 `LlmError`（`test_note_thinking_strip.py`、`test_note_dedup.py`、`test_universal_gpt_content_format.py`）。

### 8.3 章节绑定、替换与看板
- [ ] `batch-bind` 四级匹配正确、短标题（<6 字符）不跨单元误配；解绑墓碑防自动关联复活（`test_chapter_bindings.py`）。
- [ ] `replace-video`/`replace-pdf`（dry_run→confirm）/`replace-pdf-asset`：同哈希 `skipped`、在途 409、旧 raw 队列 busy 409、提交失败回滚绑定、收尾 superseded + 无引用才删旧 raw（`test_chapter_replace.py`）。
- [ ] 看板搜索 Enter 居中首命中、状态过滤五档、`Delete`/`Backspace` 解绑选中连线、`Esc` 清选中、确认条按钮不被指针捕获吞掉（前端手工验收）。

### 8.4 LLM Wiki 摄入、检索与维护
- [ ] PDF 经 MinerU 转 Markdown 再摄入、未启用回退 pypdf、失败显式可重试、哈希缓存命中（`test_mineru.py`）。
- [ ] 五级种子级联返回正确 `arm`（`Lex+PPR`/`LLM+PPR`/`Lex++PPR`/`LLM+KB`）与 `pure_llm`（`test_wiki_pipeline.py`、`test_wiki_services.py`）。
- [ ] frontmatter 键序/双链引号、index 行格式、逐字引用注入、reviewed 只追加（`test_wiki_verbatim_mentions.py`、`test_wiki_slug_bytes.py`、`test_wiki_llm_strip.py`）。
- [ ] 摄入队列失败保留可 retry、停机重置 queued、raw 缺失丢弃、error 随队列落盘（`test_wiki_jobs_history.py`、`test_interrupt_recovery.py`）。
- [ ] 台账课程标签/状态/同源回配（`test_wiki_ledger.py`、`test_wiki_ledger_match.py`）。
- [ ] global 共享开关、单课程清空拒绝、merge-courses 改名映射与双链改写（`test_wiki_shared_scope.py`、`test_wiki_migrate.py`）。
- [ ] 矛盾裁定 record/resolve + page_edits + 审计（`test_wiki_contradiction_resolve.py`）。

### 8.5 配置、备份与反馈
- [ ] `ai_roles` 读写与 `resolve_llm` 角色解析（`test_config_ai_roles.py`、`test_model_fallback.py`）。
- [ ] 3 档备份/还原/初始化、Zip-Slip 校验、备份单删、global 清理边界（`test_backup_delete.py`）。
- [ ] `chat_feedback` upsert（同用户+同消息一条）、`rating` 字符串校验传数字 422（`test_chat_feedback.py`）。
- [ ] 平台增强（URL 归一化、yt-dlp 重试、YouTube 元信息、Bilibili 弹幕补丁、简繁转换）（`test_platform_enhancements.py`、`test_url_normalize.py`、`test_ydl_retry_*.py`、`test_youtube_metadata_only.py`、`test_bilibili_dm_patch.py`、`test_zh_hans.py`）。

### 8.6 部署与健康
- [ ] `GET /api/sys_check` 存活、`GET /api/sys_health` 回传 `boot_id`；重启服务后前端轮询到 `boot_id` 变化才判完成。
- [ ] PDF 新窗口秒开（206 + 跳过 GZip + Nginx `proxy_buffering off`）；中文文件名下载无 `UnicodeEncodeError`。
- [ ] Python 3.10 `compileall` 通过；前端改动相对父提交无新增 tsc/eslint 错误。
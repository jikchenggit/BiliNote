# Changelog

本项目所有重要变更记录于此。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

> 说明：本 fork（jikchenggit/BiliNote）仅在 `master` 分支演进，**未打 git tag**；`2.5.0` / `3.0.0` 版本号与 README 对齐，日期取主线提交落地日。每条变更标注影响范围（前端 / 后端 / 测试 / 部署 / 文档）与对应 commit。

## [Unreleased]

### Changed

- **品牌全局改名 BiliNote → Knote**：UI 文案/标题/favicon、systemd 单元（knote-backend/knote-frontend）、运维脚本与文档同步；应用图标换 KingbaseES 官方红色 K 字形（官方 .ai 矢量提取）。
- **数据层迁移（兼容期）**：SQLite 默认名 `knote.db`（启动期硬链接迁移自 `bili_note.db`，回滚零丢失）；localStorage 新键 `knote-*`（双写兼容旧键）；环境变量 `KNOTE_*` 优先回退 `BILINOTE_*`；备份包新前缀 `knote_backup_*`/`knote_kb_*`（list/delete/下载/还原兼容旧前缀）。**下一版本清理兼容层**（LS 双写、env 回退、旧 DB 目录项、旧单元文件）。
- 新部署默认管理员邮箱 `admin@knote.local`（存量账号不变）。
- **关于页本地化**（前端）：上游链接按用户要求替换为本项目 `jikchenggit/BiliNote`（brand.ts 新增 REPO_URL 单源）；删除上游体验站/桌面版下载按钮、裂图截图段与上游作者社区二维码段；简介/功能卡改为本项目实态；快速开始修正 clone 地址/目录名/端口 3015；License 段保留一行上游 MIT 致谢（src 内唯一保留的上游链接，grep 闸放行项）；同步 BackendInitDialog issues 与 Onboarding 扩展链接。

### Added

- **主题三档切换（浅色/深色/跟随系统）**（前端）：用户菜单顶部三档分段控件（next-themes class 策略、`knote-theme` 键登记 + index.html 内联防闪脚本）；全站统一深色采用 additive-only dark: 变体（指向语义令牌，浅色像素零回归）；思维导图/看板/Markdown/antd 聊天等特殊面 CSS 变量或局部桥接换肤；修正 .dark 下 primary-light/primary-foreground 令牌缺陷；PDF 纸面恒白为接受的产品限制。
- **备份列表内容分类徽章**（后端/前端）：每条历史备份显示「配置/课程/Wiki/笔记/上传文件」徽章，从 zip 中央目录只读派生（不解压，旧前缀包兼容）；坏包按范围推断兜底并标记 contents_inferred；(mtime_ns,size) 进程内缓存，删除/外部清理自动逐出；备份创建/还原/下载/删除路径零改动。
- **自定义个人资料**：登录用户可改用户名、选 12 个内置预设头像或上传自定义头像（≤2MB，png/jpeg/webp，客户端压缩 256px WebP）；`PATCH /api/auth/profile`、`POST /api/auth/avatar`、`GET /api/auth/profile`；头像内容哈希文件名 + immutable 缓存。

## [3.0.0] - 2026-12-04

主线（2026-12-03 ~ 12-04）：视频/课件替换与资产级绑定迁移、独立画布关联看板、全局共享 Wiki 与 MinerU 双模式、矛盾裁定与会话级模型。

### Added

- **视频/课件替换三端点**（后端/前端，`da01e1c` / `2c593df` / `a66a834`）：`POST /api/chapter/replace-video`（DB 一致性 + 在途守卫，旧视频文件保留）、`POST /api/chapter/replace-pdf`（dry_run 预览 / confirm 执行两段式，旧来源页标 `superseded`，复查「DB 绑定 + 非 superseded 来源页 + 摄入队列」全无引用才删旧 raw）、`POST /api/chapter/replace-pdf-asset`（资产级：N:M 绑定全量迁移 + 旧来源安全清理）；上传内容 sha256 与原文件相同直接返回 `skipped: true`；dry_run 的 `will_delete_old_raw` 排除将被 superseded 的旧来源页（`2c593df`）。
- **看板替换入口与快捷操作**（前端，`a66a834`）：关联看板右侧节点详情面板「替换视频 / 替换课件」按钮（仅管理员）；`Delete`/`Backspace` 直接解绑选中连线、`Esc` 取消选中；关键词搜索定位（命中居中、未命中淡出）与状态过滤（全部 / 孤立 / 失败 / 进行中 / 已替换）。
- **关联看板独立画布化与导航入口**（前端，`2d1d6b0` / `98fdbef` / `06c62fb`）：N:M 关联看板独立全屏画布（层叠压过 Wiki 面板），入口迁至左侧导航「知识库」下方并移除 Wiki 工具栏按钮；编辑态拖拽绑定与重复上传三链路幂等跳过（`987ba2f`）。
- **解绑墓碑与匹配收紧**（前端/后端，`a864baa`）：手动解绑写入 `courseStore.pdfUnbindTombstones`，自动配对只作用于「未绑定且无墓碑」章节；模糊匹配收紧为「主干 / 去版本号 / 归一化全等 / 归一化前缀包含且短侧 ≥ 6 字符」四级规则，修复跨单元错绑与解绑后自动关联「复活」。
- **全局共享 Wiki 与存量库合并**（后端/前端，`499286a`）：存储开关 `wiki_scope`（`course`|`global`），global 模式全部 wiki 端点指向根库并统一单锁串行；`POST /api/ext/wiki/merge-courses` 单向合并（只移动不删除、幂等可重跑），改名映射 `_merge_rename_map.json` 透出供前端绑定水合重映射；删课件跨课程引用保护（409 + 引用清单，`force=true` 强删）。
- **MinerU 本地自建双模式**（后端，`fcd8f1b` / `2ac2188`）：`mineru.json` 新增 `mode`（online|local）与 `local_base_url`，适配本地 MinerU 4.3+ task-first 协议并 404 回退旧 uploads 流程。
- **矛盾人工裁定与 Lint 后台 job**（后端/前端，`8a98c37`）：`POST /api/ext/wiki/contradiction/resolve`（record 留档 / resolve 消解，可选 `page_edits` 同步修正）；`POST /wiki/lint` 返回 `job_id`，按因果序阶段（scan → dedup → phase0~5 → finalize）上报任务中心。
- **会话级模型与自定义指令**（前端/后端，`309034f` / `08c7a10`）：chatStore v4（会话新增 `systemPrompt` / `providerId` / `modelName`，纯函数 migrate）；`/wiki/query` 支持 `system_prompt` 追加与 `model_override` 显式覆盖 chat 角色配置。
- **知识库独立面板**（前端，`44b5e7b`）：导航「知识库」全屏独立面板，章节 Wiki 标签页瘦身为 companion 伴随模式（管理 UI 仅管理员）。
- **任务中心统一入口与历史清理**（前端，`49655e3` / `bfe78d5` / `b6dc9a3`）：批量视频队列并入单一任务中心入口；历史任务多选清理；通知点击始终定位对应任务。
- **备份删除与服务重启覆盖前后端**（后端/前端，`ed273cf`）：历史备份存档支持删除；「重启服务」覆盖前后端进程，前端就绪以 `boot_id` 变化判定。
- **终态摄入台账落盘**（后端，`f0d7199`）：重启后成功/失败列表不丢，首次自溯源页补齐。
- **消息中心失败通知**（前端，`6279530`）：视频生成 / 课件摄入 / 笔记入库失败红色呈现，点击定位任务中心重试。
- **转写结果统一繁转简**（后端，`49d5d22`）：opencc t2s，存量缓存一次性回源刷新。

### Fixed

- **解绑/取消按钮失效**（前端，`a66a834`）：画布容器指针捕获吞掉按钮点击，`onPointerDown` 对 `button/input/select/a` 目标直接放行。
- **自动入库对账**（前端，`671b3d8`）：mark-on-success + 在途去重 + 台账对账回填。
- **任务中心 dismiss 权限**（前端，`fae7097`）：单行忽略按钮仅管理员可见（服务端已 403 拦截）。
- **学员端权限边界**（前端，`b191baf`）：管理面板对学员隐藏摄入台账 / 关联看板按钮。
- **MinerU 暂停/取消与超时**（后端，`a935faf` / `612dfb5`）：轮询注入 on_poll 暂停钩子，进度回调不再覆盖 paused；轮询超时 900s → 1800s，可经 `MINERU_POLL_TIMEOUT` 调整。
- **超长文件名 Errno 36**（后端，`a8acae7`）：矛盾页 / 词条文件名按 UTF-8 字节截断 180。
- **think 思考块同口径剥离**（后端/前端，`60faa67` / `7e7d443` / `f50b196`）：摄入入口兜底清洗、入库前、断点续跑与浏览器缓存 rehydrate 均剥离，防 think 入 Wiki。
- **台账归属与定位**（后端/前端，`741c83f` / `acc9de6` / `da884a7`）：match_key 按 slug 同源回配、course key 归一（kcsm vs KCSM）、空白归一。
- **任务中心排序稳定**（前端，`1653a27` / `eb99e67`）：按状态组排序（进行中 > 排队 > 暂停 > 失败 > 终态），活跃组同权，暂停/继续不再跨组跳动。
- **九项 UX 修复与状态过滤**（前端，`b177309` / `95f3c69` / `18e2aac`）：模型保存/删除即时刷新、lint 进度刷新回填、摄入/巡检共享阶段步进器、Wiki 面板右抽屉、任务中心状态过滤语义色 pills、去冗余计数徽标。
- **本地视频去重口径**（后端，`a85b9d9`）：改用原始文件名 `raw_info.file_name`，旧结果 stem 退化兼容。
- **刷新页面 Errno 5**（后端，`a247fce`）：死 pty 标准流探针重定向 + 裸 print 转 logger。
- **重启前端环境回放**（后端，`7dec5c9`）：回放原进程环境，避免继承后端 `VITE_*` 指向本机。

### Internal

- **测试隔离**（测试，`91bed9d`）：backup_service 的 StorageConfigManager 进 isolated_env，修复宿主机 `wiki_scope=global` 泄漏进单课程清空守卫测试。

## [2.5.0] - 2026-12-02

主线（2026-11-30 ~ 12-02）：课程工作台、课程级 LLM Wiki、角色鉴权、后台任务中心与中断恢复基础、uv 工程化与 Linux 一键部署。

### Added

- **课程 → 章节工作台**（前端/后端，`40fd5a5` / `b3fc0f6` / `81070c6` / `2b17b44`）：HomeLayout 左侧导航、NoteForm 章节管理、章节课件绑定落库与按文件名自动关联、章节排序权限、自动连播与安全加固。
- **课程级自演进 Obsidian 风格 LLM Wiki**（前端/后端，`82467d2` / `5212126` / `a53a97e`）：零嵌入 BM25F + PPR 检索、`[[双链]]`、index/log、课件摄入与视频笔记入库、一键导出 Obsidian `.zip`；KarpathyWikiTab 与聊天反馈落库。
- **VLM 暂停框选视觉问答**（前端/后端，`8212f3f` / `7c2a6eb`）：FrameCropOverlay 框选 + `POST /api/ext/vlm/ask-frame`。
- **管理者/学员分离鉴权与评论 AI 诊断**（前端/后端，`1baa0e6` / `40fd5a5`）：邮箱登录、学员自助注册、批量辅助注册；鉴权以数据库角色为准。
- **后台任务中心与通知系统**（前端/后端，`1715af0` / `053f3aa` / `33bf496`）：`GET /api/tasks/center` 统一聚合与存储管理设置；任务中心多选 + 一键暂停/恢复（`7851f77`）、源文件缺失前置校验与一键清理失败（`0fbb812`）。
- **MinerU 在线 PDF 转换**（后端，`e9d557b`）：PDF 课件经 MinerU 在线 API 转 Markdown 再摄入，推理模型空响应显式报错，结果按内容哈希缓存。
- **中断恢复与失败真因落盘**（后端，`8f9fd03` / `9401e1e` / `826c695` / `7fcfd6b`）：摄入失败真因随队列落盘并重启回填；重试断点丢失按文件名从 raw/ 重建参数；空转写/空分段显式报错替代 IndexError；失败真因不被通用消息覆盖。
- **Linux 一键部署脚本**（部署，`fc911a3` / `2b17b44`）：`scripts/deploy-linux.sh`、systemd 单元模板与 `scripts/bilinote-ctl.sh`。
- **uv 依赖管理与 CI**（部署/测试，`00aea87` / `a6e3ad1` / `526935f`）：后端迁移 uv（`pyproject.toml` + `uv.lock`），GitHub Actions Docker / 桌面端构建工作流与后端单元测试。

### Changed

- **LLM 客户端超时与重试**（后端，`b80b8bc`）：Wiki `resolve_llm` 客户端超时提至 600s，SDK 超时/连接异常纳入可重试判定（重试由 LlmGateway 统一控制）。
- **并发与队列语义**（后端，`9cc767d` / `a4817a6`）：恢复端点不再抢写「进行中」，暂停等待释放并发名额，修复继续摄入后迟迟不开始。
- **全站视觉令牌统一**（前端，`8fdfd69` / `5ce0666` / `be45584`）：控件状态 / 进度条加粗 + aria / 窄面板横向裁切修复 / 代码复制局域网剪贴板兜底。

### Removed

- **AI 字幕自动纠偏（WebVTT）实验链路**（后端/前端，`053f3aa`）：删除 `subtitle_service.py` 与相关路由，播放器不再挂载 AI 修复字幕 `<track>`。

### Internal

- **日志目录隔离**（测试，`0dae7a4`）：`BILINOTE_LOG_DIR` 覆盖测试恢复外层 env，保持服务器测试日志隔离。
- **AGENTS 防坑约定**（文档，`7be0622` / `c5b2379`）：队列 stage/error 落盘、鉴权 DB 角色、taskStore IndexedDB、浮层不透明背景、PS 工具链等。

## [2.4.5] - 2026-08-25

上游 JefferyHcool/BiliNote 发布（本仓库未同步对应 tag）；桌面端 `tauri.conf.json` 版本在 `8fbac5b` 升至 2.4.5。

### Fixed

- **yt-dlp 零重试**（后端，`58ec74f`）：未设 retries 时网络抖动一次任务即失败。
- **YouTube "Requested format is not available"**（后端，`3e579b1`）：修复笔记生成失败。
- **Whisper 模型选择**（后端，`e5849ca` / `456ee60`）：尊重显式模型选择、修复选择缓存。
- **视频链接缺协议头**（前端，`7591166`）：自动补 `https://` 而非直接拒绝。
- **必剪转写实例复用**（后端，`944985f`）：上传状态残留与并发竞争。
- **B 站链接规范化**（后端，`b85d7bc`）：含 BV 号的任意链接（稍后再看/收藏夹/追踪参数）。
- **DeepSeek 模型列表为空 & whisper 下载不走代理**（后端，`bebf2e8`，#417）。

### Security

- **requests 升级 2.32.4**（后端，`f0090f9`）：修复 CVE-2024-47081（GHSA-9hjg-9r4m-mvj7）。

### Internal

- **测试补充**（测试，`a8ae70a` / `9eb0fc8` / `5f51b34`）：Whisper 模型持久化选择、yt-dlp 重试预算、YouTube metadata 可重试运行。
- **发版准备**（部署，`8fbac5b`）：桌面端版本号注入 2.4.5。

## [2.4.4] - 2026-06-23

### Security

- **升级 Starlette 0.46.1 → 0.47.2 修复 CVE-2025-54121**（[GHSA-2c2j-9gv5-cj73](https://github.com/advisories/GHSA-2c2j-9gv5-cj73)，#411）：旧版在解析 multipart 表单中的大文件时，`SpooledTemporaryFile` 从内存溢写到磁盘的 rollover 在事件循环线程内**同步执行**，攻击者可借大文件上传阻塞事件循环造成拒绝服务（DoS）。新版把该写入移到线程池。FastAPI 同步升级 0.115.12 → 0.116.2（其 starlette 约束由 `<0.47.0` 放宽，以容纳修复版本），与现有 pydantic / anyio / python-multipart 均兼容。

## [2.4.3] - 2026-06-23

### Fixed

- **Whisper `large-v3-turbo` 模型无法下载**（#402）：内置映射指向的 `Systran/faster-whisper-large-v3-turbo` 仓库已从 HuggingFace 下架（返回 401/404），点击下载会静默失败、状态一直显示「未下载」。改用社区维护的 CT2 转换版 `deepdml/faster-whisper-large-v3-turbo-ct2`（直链可达、含 `model.bin`，与 faster-whisper 的 `large-v3-turbo` 等价）。
- **模型下载失败时前端无任何提示**（#402 衍生）：`/transcriber_models_status` 此前只回传 `downloading`/`downloaded`，后台下载失败状态被丢弃。现新增 `model_download_state` 统一维护下载状态与失败原因，状态接口新增 `failed` 字段并透传 `error`；前端模型列表展示「下载失败」徽标 + 错误详情，按钮变为「重试」，并对新出现的失败弹出提示。

## [2.4.2] - 2026-06-17

### Fixed

- **Docker 部署打开显示 nginx 欢迎页**：`nginx/default.conf` 被 docker-compose（多容器）与 `Dockerfile.complete`（单镜像）共用，但两种模式对 `location /` 的需求相反（多容器需反代独立的 frontend 容器，单镜像需直接服务本地静态文件），导致其中一种部署方式总会回退到 nginx 默认欢迎页。现拆分为两份配置：`nginx/default.conf`（compose，反代 frontend 容器）与新增的 `nginx/standalone.conf`（单镜像，静态前端 + 本地 backend 代理）；`Dockerfile.complete` 改用后者并删除 Debian 默认站点，两种部署方式均恢复正常。

## [2.4.1] - 2026-06-17

### Added

- **YouTube Shorts 链接支持**：后端 URL 校验与 video id 提取支持 `youtube.com/shorts/<id>` 形态，Shorts 链接可正常提交生成笔记（#381）。

### Fixed

- **B 站 412（wbi/playurl 风控）**：B 站 `x/player/wbi/playurl` 网关新增 `dm_img_list`/`dm_img_str`/`dm_cover_img_str`/`dm_img_inter` + `web_location` 风控校验，缺失即返回 HTTP 412。多数视频网页内嵌 playinfo、yt-dlp 不调此 API；而网页不内嵌 playinfo、必须走 API 的视频（如 BV1X9L16oEgB）会撞上风控，刷新 cookie 无效、yt-dlp（含最新版）上游尚未适配。现于 wbi 签名前注入哑值 dm_img 风控参数（形态对齐 yt-dlp 自身 arc/search 用法）恢复 200（#410）。
- **B 站分 P 视频字幕取错集**：分 P 视频提交 `?p=N` 时，字幕优先链路未透传 p 参数，始终取第 1 集 cid，导致笔记内容与实际下载的 p=N 音频不一致。现从 `data.pages[N-1]` 取对应分 P 的 cid（#409）。

## [2.4.0] - 2026-06-07

### Added

- **可配置 Whisper 模型**：转写设置支持自定义 Whisper 模型与名称映射，可指定自定义 HuggingFace repo 或本地路径（新增 `backend/app/transcriber/whisper_models.py` + 测试），转写设置页可选择 / 配置模型。
- **关注公众号获取交流群**：关于页群二维码改为公众号二维码，关注公众号后回复「交流群」即可获取最新群二维码，避免群码过期失效。

### Fixed

- **浏览器扩展**：修复标题显示异常，优化脑图（Markmap）导出。

### Docs

- **GPU/CUDA 部署**：README 补全 GPU/CUDA 部署说明。

## [2.3.4] - 2026-05-27

### Added

- **一对一搭建服务二维码**：新增「BiliNote AI 笔记系统一对一搭建服务」二维码（README + 关于页），扫码加微信、备注「搭建服务」即可咨询。

## [2.3.3] - 2026-05-22

### Fixed

- **预构建 Docker 镜像数据持久化**：文档的 `docker run` 只挂了 `data/`（媒体缓存），而 SQLite 数据库（LLM 供应商配置 + 笔记历史）和笔记文件不在该卷下，导致删除 / 升级容器时丢失配置与历史。现将数据库重定向到 `/app/backend/data/bili_note.db`、笔记到 `data/note_results`（随 data 卷持久化）；README 更新为挂载 `data` / `config` / `static` / `models` 四个数据卷，并提示**勿**挂整个 `/app/backend`（命名卷会固化镜像内代码，导致 `docker pull` 升级不生效）。`docker-compose` 路径本就正确（`./backend:/app` 整目录绑挂），未受影响。

## [2.3.2] - 2026-05-22

### Fixed

- **后端启动崩溃（Docker）**：`python:3.11-slim` 基础镜像升级到 Debian 13 / glibc 2.41 后，`ctranslate2` 4.5.0 预编译库带「可执行栈」标记被 glibc 拒绝加载（`cannot enable executable stack ... Invalid argument`）。由于 `from faster_whisper import WhisperModel` 在顶层 import，import 失败直接拖垮整个后端启动 → 容器反复重启。升级 `ctranslate2` 4.5.0→4.6.0（wheel 加入 `noexecstack` 链接标志，从二进制层根治）
- **whisper 模型误报「离线模式找不到模型」**：下载（modelscope 自定义目录）与加载（faster-whisper HF cache）布局不一致导致命不中缓存。统一为下载 / 加载 / 完整性检测 / 损坏自愈都走 HF cache 布局，并向后兼容老 modelscope 目录
- **桌面端构建产物版本恒为 2.0.0**：Release 工作流在 `pnpm tauri build` 前从 git tag 注入版本号到 `tauri.conf.json`，使产物版本与 Release 版本对齐

## [2.3.1] - 2026-05-22

### Changed

- **更新微信交流群二维码**：旧二维码即将失效，替换 README 中 5 个交流群（群 1-5）的入群二维码。

## [2.3.0] - 2026-05-14

主线：一波部署与运行时韧性专项——Docker / 桌面端 / 在线引擎三端的"装不上、起不来、跑一半挂"问题集中清理，并新增全局代理与转写模型就绪门禁。

### Added

- **全局代理**：新增 `ProxyConfigManager`（`config/proxy.json` 持久化 + `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 环境变量兜底）。一处配置同时作用于 LLM API、转写 API（Groq 等）、yt-dlp 视频下载、youtube-transcript-api 字幕拉取。前端「设置 → 下载配置」页新增代理卡片，会显示当前实际生效值（含 env 兜底来源提示）
- **转写模型就绪门禁**：`/generate_note` 在排队前检查本地转写引擎（fast-whisper / mlx-whisper）的模型是否已下载完整，未就绪直接拦截并返回 `reason=transcriber_model_not_ready`，不再让任务静默卡在首次大文件下载；前端引导用户去「音频转写配置」页下载
- **桌面端后端健康监控韧性**：Tauri 侧 spawn sidecar 后以 HTTP 探针轮询 `/api/sys_check` 判就绪并 emit `backend-ready`；`RunEvent::Exit` 钩子在 app 退出前 kill sidecar，杜绝孤儿进程占用 8483 端口；启动失败对话框展示原因 + 最近 stderr + 一键重启 / 复制日志
- `/sys_health` 重构为结构化健康响应 `{backend, ffmpeg, db, whisper_model}`；部署监控页显示 Whisper 模型本地下载状态
- 所有 Dockerfile 新增 `BASE_REGISTRY` build-arg，国内拉不到 docker.io 时可换 daocloud 等镜像源

### Fixed

- **whisper 模型损坏自愈**：`model.bin` 截断 / 损坏导致 `Unable to open file 'model.bin'` 死循环——加载失败时删除损坏目录、重新下载、重试一次；mlx-whisper 同样按 `config.json` 判定完整性
- **空 API Key 天书报错**：空 key 会让 httpx 拼出非法 header `Bearer ` 并抛 `LocalProtocolError: Illegal header value b'Bearer '`。新增 `build_openai_client` 在入口校验，给出「xxx 的 API Key 未配置」的清晰提示
- **新模型 temperature 不兼容**：OpenAI o1 / o3 / gpt-5 系列拒绝自定义 `temperature`，命中后就地去掉该参数重试，不消耗重试预算
- **桌面端「后端加载中」死循环**：`useCheckBackend` 重写——60s 总超时取代 `while(true)` 无限轮询，订阅 Tauri `backend-ready` / `backend-terminated` / `backend-startup-timeout` 事件；裸 `fetch` 探测避免启动期 toast 叠堆
- **CORS 漏配桌面端 origin**：补全 `tauri://localhost` / `https://tauri.localhost`，修桌面端 fetch 拿到 200 却被浏览器 CORS 拒绝读响应（表现为"连不上后端"但后端日志全 200）
- `/api/api/sys_health` 双 `/api` 前缀导致健康检查 404
- `docker-compose` 的 `restart: on-failure:3` 改为 `unless-stopped`，避免短暂崩溃后容器被永久打死；GPU compose 补齐 `healthcheck` / `restart` / `mem_limit`
- `Dockerfile.complete` 的 supervisord 用 `%(ENV_*)s` 透传环境变量给 backend 子进程（此前只白名单 2 个，`docker run -e` 配的变量后端看不到）
- `.env.example`：修正 `VITE_API_BASE_URL` 端口（8000→8483）、`WHISPER_MODEL_SIZE`（medium→tiny，首次启动不被 ~1.5GB 下载卡住）
- Onboarding：第 1 步后端连通检测改为自动重试 + Tauri 事件触发 + 手动重检按钮；第 2 步撞预置供应商名时改为更新已存在供应商而非报错
- 模型供应商列表卡片整行可点击切换（此前仅 icon 区域响应）
- `connect_test` 改用真实 chat completion 探测而非 `/v1/models`（后者在 key 无 inference 权限 / 供应商不实现该端点时会误判）

### Internal

- `backend/main.py` lifespan 拆为 `[startup 1/5]…[startup 5/5]` 分段日志，启动期异常可一眼定位死在哪一步
- `request.ts` 新增 `suppressToast` 配置位，预期内的失败（如 onboarding 撞名重试）不弹全局红 toast
- `CLAUDE.md` 勘误：移除不存在的 `app/messaging/` / `app/i18n/` / `worker_registry.py` 描述，修正 `events/` 路径，补 `pytest` / 前端 `typecheck` 命令

## [2.2.3] - 2026-05-09

### Fixed

- 前端 vite build 在 Docker / Tauri CI 中失败：`Rollup failed to resolve import '@tauri-apps/api/event'`。v2.2.0 加的 P1/P2 桌面端组件用了 `await import('@tauri-apps/api/event')` 与 `'@tauri-apps/api/core'`，但 `@tauri-apps/api` 只是 `@tauri-apps/plugin-shell` 的间接依赖，没在 `BillNote_frontend/package.json` 直接声明，Rollup 在 production build 时静态分析报"无法解析"
  - `BillNote_frontend/package.json`：把 `@tauri-apps/api` 加为直接依赖（`^2.10.1`，与 lockfile 中已有的 transitive 版本一致）
  - 本地 `DOCKER_BUILD=1 pnpm run build` 复现 + 验证修复

## [2.2.2] - 2026-05-09

补 v2.2.1 漏掉的 Tauri 桌面端 build 修复。

### Fixed

- 桌面端 Tauri 构建失败：v2.2.1 的 hotfix 只修了 Docker 镜像构建里的 pnpm 版本，`main.yml` 的 `pnpm/action-setup@v4 with: version: 'latest'` 没改，于是桌面端 build 仍然在 `Install frontend dependencies` 步报 `ERR_UNKNOWN_BUILTIN_MODULE: No such built-in module: node:sqlite`（pnpm 11 要求 Node 22+，但 main.yml 用的 node 20）。pin 到 `9.15.0`，与 Docker 侧一致。

## [2.2.1] - 2026-05-09

补 v2.2.0 ghcr.io 镜像构建失败。

### Fixed

- Docker 镜像构建失败：`v2.2.0` tag 触发的 ghcr.io 推送在 frontend-builder 第 5/7 步 `pnpm install --frozen-lockfile` 报 `ERR_UNKNOWN_BUILTIN_MODULE`。根因：`corepack prepare pnpm@latest` 拉到了 pnpm 11.0.9，而 pnpm 11 要求 Node 22+，跟我们的 `node:20-alpine` 不兼容。
  - `Dockerfile.complete` 与 `BillNote_frontend/Dockerfile` 的 pnpm 版本 pin 到 `9.15.0`（lockfile 由 pnpm 9 生成，匹配 Node 20）

## [2.2.0] - 2026-05-09

主线：浏览器插件功能与 web 端 NoteForm 完整对齐；桌面客户端 UX 与错误恢复一波重炼。

### Added — 浏览器插件

- 笔记选项与 web 端 NoteForm 完整对齐：
  - `style` 由自由文本改成 9 个预设下拉（minimal / detailed / academic / tutorial / xiaohongshu / life_journal / task_oriented / business / meeting_minutes），与 backend `prompt_builder.note_styles` 严格匹配（之前自由文本不命中 enum 等于没传——隐性 bug）
  - `format` 完整 4 个 checkbox（toc / link / screenshot / summary，原来只有 screenshot/link）
  - `extras` 文本框：拼接到 prompt 末尾的 ad-hoc 提示
- 多模态视频理解：`video_understanding` 开关 + `video_interval`（1-30 秒）+ `grid_size`（[r,c]，1-10），抽帧拼图喂视觉模型，提示需选视觉模型才生效

### Added — 桌面客户端

- **首启 4 步引导**（`/onboarding`）：后端连通性自检 → LLM 供应商 + 模型 → 转写引擎选择（默认推荐 Groq）→ Cookie 同步说明。完成后 `localStorage('bilinote-onboarded')` 标记，纯 web 端不打扰
- **Sidecar 健康度面板**：右下角浮动状态点（绿/黄/红，5s 轮询 `/sys_health`），点开抽屉看最近 200 行后端日志、一键重启后端（新增 Tauri command `restart_backend_sidecar`）、复制日志
- **启动期路径诊断**：Tauri `setup` 中检测安装路径含非 ASCII / 含空格 / 父目录不可写时，emit `backend-warning` 让前端顶端横幅显式告警，主动暴露 README 长期文字警告但无防御的"中文路径"等坑

### Changed

- Whisper 默认模型 size 从 `medium`（~1.5GB）改为 `tiny`（~75MB）：新装用户没主动设置时不再卡在首次大模型下载；高精度可在「音频转写配置」页主动切
- 切到 `fast-whisper` / `mlx-whisper` 且当前 size 未下载时，「音频转写配置」页保存前 confirm 体积提示，并推荐改用在线引擎
- Tauri sidecar 启动逻辑抽出 `spawn_backend_sidecar()`；child handle 存进 `SidecarHandle` state 以支持后续 restart
- sidecar stdout/stderr emit 时不再用 `format!("'{}'", ...)` 包引号，原文直传（前端 hook 兼容旧格式兜底剥引号）

### Fixed

- WhisperTranscriber 在半成品模型目录上死循环报 `Unable to open file 'model.bin'`：判定从「目录存在」改为「`model.bin` 落盘」，半成品目录会被识别并重新下载（PR `fix/backend-deploy-resilience`）
- `/api/deploy_status` 在没装 torch 的部署上 `ModuleNotFoundError: No module named 'torch'` 500：torch 改 try/except，未装时返回 `{available: false, torch_installed: false}`；transcriber 配置 + ffmpeg 也都裹 try，单项失败不再打死整个监控页（同上 PR）
- `routers/config._check_whisper_model_exists` 同步改用 `model.bin` 判定，避免「已下载」状态在监控页误报

## [2.1.4] - 2026-05-07

CI 工程化修复，无运行时行为变化。

### Internal

- 桌面端 Tauri 构建矩阵去掉 Linux（`ubuntu-22.04 / x86_64-unknown-linux-gnu`）。Linux 桌面端构建持续 17m+，且无对应分发渠道；Linux 用户继续可以走 Docker 镜像 (`ghcr.io/jefferyhcool/bilinote`)
- commitlint workflow 去掉无效的 `firstParent` input（wagoid/commitlint-github-action@v6 不支持，被忽略并打 warn）
- 规范 release merge commit 标题：`chore(release): vX.Y.Z`（合 master）/ `chore(release): merge release/X.Y.Z back into develop`（回灌 develop），让 commitlint 能正确识别。`RELEASING.md` §3 与 `CONTRIBUTING.md` §6.3 同步更新

## [2.1.3] - 2026-05-07

### Fixed

- DeepSeek 等非多模态供应商被 400 拒绝（issue #282）：`UniversalGPT.create_messages` 与 `_build_merge_messages` 此前**无条件**把 content 拼成 OpenAI 多模态数组 `[{"type":"text",...}]`，DeepSeek `deepseek-chat` 等模型不识别 `image_url` 变体直接报 `invalid_request_error`。`GPTFactory.from_config` 一律实例化 `UniversalGPT`，所以问题覆盖**所有**通过模型设置页接入的非多模态供应商，不止 DeepSeek。
  - 现按 `video_img_urls` 是否非空切换 content 形态：有图保留多模态数组（视觉模型不退化），无图退回 string。合并阶段历来不带图，统一改 string。
  - 与同包内 `deepseek_gpt.py` / `openai_gpt.py` / `qwen_gpt.py` 的 message builder 行为对齐。
  - 新增 `backend/tests/test_universal_gpt_content_format.py` 6 个 case 回归覆盖（含 `image_url` 字面 not-in JSON 断言）。

感谢 @voidborne-d 的修复（#345）。

## [2.1.2] - 2026-05-07

补 v2.1.1 上 ghcr.io 镜像构建失败的坑。

### Fixed

- Docker 镜像构建失败：v2.1.1 tag 触发的 ghcr.io 推送在 frontend-builder 第 7/7 步 `pnpm run build` 挂掉（vite `loadConfigFromBundledFile` 加载 `@tailwindcss/vite` plugin 时 1.5s 内异常退出）。
  - `Dockerfile.complete` 与 `BillNote_frontend/Dockerfile` 升 `node:18-alpine` → `node:20-alpine`：Tailwind v4 已不再支持 Node 18，Vite 6 也推荐 Node 20+
  - `Dockerfile.complete` 的 frontend 阶段同时复制 `pnpm-lock.yaml` 并改用 `--frozen-lockfile`，杜绝每次构建重解析 semver 拉到比本地新的 native dep
  - `BillNote_frontend/pnpm-lock.yaml` 强制入库（之前一直未提交，导致 CI / 本地依赖图持续漂移）
- README 联系社区段补上微信群二维码（之前只写"年会恢复更新以后放出最新社区地址"）

## [2.1.1] - 2026-05-07

工程化与文档收尾，无运行时行为变化。

### Added

- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — 贡献指南，落地简化 Git Flow（master + develop + 短生命周期分支）+ 提交规范 + 合并规范
- [`RELEASING.md`](./RELEASING.md) — 发版手册（Release Manager 视角），含 release/* 流程 + 各商店人工上传步骤 + 自动发布所需 secrets
- `.github/ISSUE_TEMPLATE/{config,bug_report,feature_request}.yml` — 表单形式的 issue 模板，按工作区分类
- `.github/pull_request_template.md` — PR 模板，把 CONTRIBUTING §5.2 落成 checklist
- `.commitlintrc.json` + `.github/workflows/commitlint.yml` — commitlint CI（PR + push develop/master 时校验，自定义 type 白名单，兼容中文 subject）
- `.github/workflows/release-extension.yml` — `v*` tag push 时自动构建插件 .zip / .xpi / .crx 并挂到对应 GitHub Release（商店自动发布以注释形式预留）

### Changed

- 关于页二维码改为 `import @/assets/wechat.png`，不再依赖腾讯云 COS CDN，更新只需替换文件 + 跑构建
- 群聊 QR 替换为最新版本（`doc/wechat.png` + `BillNote_frontend/src/assets/wechat.png`）

### Removed

- 关于页 QQ 群联系方式（号 785367111，已不再活跃维护）
- 旧版 `.md` 格式 issue 模板（被新 yml 表单模板取代）

## [2.1.0] - 2026-05-07

本次发布的主线是**浏览器插件**和 **B 站字幕优先链路**。配合一些后端 / 前端体验修复。

### Added — 浏览器插件 (`BillNote_extension/`)

全新 Chrome / Edge / Firefox MV3 扩展。Vue 3 + Vite + UnoCSS，骨架基于 vitesse-webext。

- **入口四件套**
  - 工具栏 popup：识别当前 tab → 一键提交，紧凑展示标题 + 封面 + 进度
  - 视频页悬浮按钮：仅在支持平台注入，点击即触发任务
  - 右键菜单"用 BiliNote 总结此视频"：限定 4 个支持域名
  - 侧边栏（side panel）：详情视图 + 三模式切换
- **侧边栏三视图**
  - Markdown：渲染笔记，复制 / 下载 .md
  - 思维导图：基于 markmap-lib + markmap-view 的可缩放 mind map
  - AI 问答：复用后端 RAG `/chat/index`、`/chat/status`、`/chat/ask` 三件套，自动索引 + 多轮历史
- **设置页五大块**（搬入 web 端全部配置能力，今后插件即配置中心）
  - 通用：后端地址、连通性测试、默认供应商 / 模型 / 画质 / 截图 / 跳转 / 风格
  - 模型供应商：完整 CRUD、启用切换、连接测试、模型增删
  - 音频转写配置：fast-whisper / mlx-whisper / Groq / 必剪 / 快手 切换、Whisper 模型大小、本地下载状态、触发下载
  - 下载配置：每平台 cookie 显示、浏览器一键同步、手动粘贴
  - 部署监控：后端 / FFmpeg / CUDA / Whisper 状态总览
- **浏览器 cookie 直通**：`chrome.cookies.getAll` 一键把 `.bilibili.com` 等域 cookie 同步到后端 `/api/update_downloader_cookie`
- **B 站字幕浏览器抓取**：插件直接调 player API 拿字幕，借 host_permissions 自动带本地登录态 cookie，绕过 CORS；随提交以 `prefetched_transcript` 字段附给后端，后端跳过 `download_subtitles` + 音频转写，直接进 GPT 总结

### Added — 后端

- `BilibiliSubtitleFetcher`（`app/downloaders/bilibili_subtitle.py`）：直接调 B 站 player API 拿字幕，作为非插件场景下 yt-dlp 路径的更可靠替代
- `VideoRequest.prefetched_transcript` 字段：客户端预取的字幕直接落到 `<task_id>_transcript.json`，NoteGenerator cache-hit 自动复用

### Added — 前端 Web

- Zustand persist 迁移到 IndexedDB（#318）

### Changed

- 后端 CORS：从静态 origin 列表改为 regex，兼容 `chrome-extension://`、`moz-extension://`、`localhost`、`tauri.localhost`
- mlx-whisper 仓库 ID 改用 `MLX_MODEL_MAP`：`whisper-{size}-mlx` 命名（`large-v3-turbo` 例外），不再 hardcode 出 404
- BilibiliDownloader 从 `CookieConfigManager` 读取 cookie 并注入 yt-dlp cookiefile（#333）
- CLAUDE.md 补充 v2.0.0 引入的子系统说明（RAG / Chat、可选 Nacos+RabbitMQ、i18n、cookie/transcriber 管理器）以及浏览器插件 workspace

### Fixed

- AILogo：自定义供应商（`logo='custom'`）走兜底渲染时不再误报 `console.error`，未匹配的名称降级为 warn
- SettingPage `Model.tsx` 双栏布局加 `min-h-0 overflow-y-auto`：供应商列表过长时无法滚动
- 供应商开关切换不能实时生效（#336）
- `/get_all_providers` 中 301 行历史伪内置脏数据清理 + `add_provider` 加防御（强制 `type='custom'`、同名查重、错误向上抛）
- `/api/task_status` 拆 ResponseWrapper：插件侧进度条因未拆 `data` 全灰；同时把 `R.error` 翻译为 `status:'FAILED'`，避免 UI 卡在轮询循环
- ESLint / ESM `__dirname` 在 production build 中未定义（多个 docker / vite 配置修复）
- GitHub Actions 构建错误 + apt-get 安装失败 + 删除仓库内 ffmpeg 二进制
- 渲染时剥掉 backend 注入的 `> 来源链接：URL` 行（与 web 端 MarkdownViewer 一致），导出文件保留原行便于溯源
- 侧边栏布局收紧：完成后不再渲染 8 段进度条；标题压成单行；视图切换 + 复制 / 下载并入一行；历史任务从底部 details 改为顶栏下拉

### Internal

- 新增分支策略：`develop` / `release/x.y.z` / `master` git-flow
- 备份 backend SQLite DB 前 / 清理脏数据后均落盘存档

# Knote 项目开发与部署规范

## 架构约束
- **统一模型配置与角色分工**：所有 AI 能力（VLM 框选问答、Wiki 编译、Wiki 对话、评论诊断分析）必须通过数据库供应商配置与 `ai_roles`（`resolve_llm(..., role="vlm"|"compile"|"chat")`）解析模型，禁止引入独立 sidecar `.env` Key（如 `DASHSCOPE_API_KEY`）。
- **课程问答基于 LLM Wiki**：`ChatPanel.tsx` 使用课程隔离（`wiki_scope=global` 时为全局共享根库）的 Obsidian 风格 LLM Wiki（`/api/ext/wiki/query`），不要切回 ChromaDB ONNX 向量检索（国内环境拉取 AWS S3 模型易卡死）。
- **思维导图粒度**：思维导图仅面向单章节笔记，不新增全局 Wiki 思维导图。
- **角色鉴权边界**：管理者与学员分离鉴权；新建/上传/删除课程、Wiki 写入/暂停/取消、后台设置、评论 AI 诊断等能力仅限 `role === 'admin'`。

## LLM Wiki 知识库（对齐 GD4AI/obsidian-llm-wiki）
- **代码位置**：`backend/app/services/wiki/`（`frontmatter` / `slug` / `terms` / `graph` / `store` / `prompts` / `llm` / `ingest` / `query` / `lint`），路由层 `backend/app/routers/wiki_ext.py` 只做参数解析与鉴权，业务逻辑一律下沉到 service。
- **零嵌入**：不使用 embedding/向量库；`[[双链]]` 本身就是知识图谱，检索走 BM25F（`terms.py`）+ Monte Carlo PPR（`graph.py`）。
- **PDF 课件先经 MinerU 转换**（对齐上游 obsidian-llm-wiki）：`parse_courseware` 对 PDF 优先走 MinerU（`services/wiki/mineru.py`）转 Markdown 再摄入；支持**在线 / 本地双模式**（`mode: online|local`，在线默认 `https://mineru.net/api/v4`，本地默认 `http://127.0.0.1:8080`，适配本地 MinerU 4.3+ task-first 协议并 404 回退旧 uploads 流程）；启用开关/token/解析版本（`vlm`|`pipeline`）/模式在设置页「存储与模型分工」配置（`MineruConfigManager` → `config/mineru.json`，已 gitignore，**不进代码/.env/提交历史**）；未启用回退 pypdf；转换失败显式失败可重试，不静默降级；轮询超时默认 1800s（`MINERU_POLL_TIMEOUT` 可调），轮询中注入 on_poll 暂停钩子（进度回调不得覆盖 paused）；结果按内容哈希缓存 `{store}/pdf_cache/`。
- **推理模型空响应必须显式报错**：MiniMax-M 等推理模型的思考 token 计入 `max_tokens`，预算耗尽时 `finish_reason=length` 且正文为空；`llm.py::_create` 识别后抛 `LlmError`，主抽取调用（`_extract_items`）不设 `default={}`，JSON 解析失败让任务显式失败，不得静默当成「未提取到词条」；抽取/建页/问答的 `max_tokens` 已预留双倍余量（16000）。
- **Wiki LLM 客户端超时与重试**：`resolve_llm` 的 OpenAI 客户端 `timeout=600`（推理模型大预算单次调用可达数分钟，120s 会频繁超时）；SDK 的 `APITimeoutError`/`APIConnectionError` 无 `status_code` 且非内置 `TimeoutError` 子类，`llm.py::is_retryable` 必须按类名 + 文案（含 `timed out`）识别为可重试，重试由 `LlmGateway` 统一控制（SDK `max_retries=0`）。
- **目录结构**：原始课件只读存放在 `raw/`；生成内容分目录存放于 `wiki/{entities,concepts,sources,contradictions,pages}`，另有 `wiki/{index.md,log.md,schema/config.md}`。
- **旧词条迁移**：历史 `wiki/pages/*.md`（旧版平铺写入）通过 `POST /api/ext/wiki/migrate-pages`（管理员）按类型归位到 `entities/` `concepts/` `sources/`：frontmatter `type` 优先，其次 LLM 批量分类，最后保守归为概念；**只移动不删除**，目标同名已存在则跳过，`[[pages/x]]` 双链自动改写，迁移后重建 index 并写 log。前端在存在 `pages/` 词条时显示「整理旧词条」按钮。
- **编排规范可编辑**：`GET /api/ext/wiki/schema` 全员可读，`PUT /api/ext/wiki/schema` 与 `POST /api/ext/wiki/schema/reset` 仅管理员；内容原样落盘（上限 256 KB），每次摄入/合并/问答/巡检都会把它注入系统提示词。
- **index.md 行格式**（必须与插件正则严格一致，否则解析失败）：
  `- [[entities/slug|标题]] \`aliases: A, B\` \`source: slug\` - 摘要`
  行内**不得**插入其它反引号标记（如 `reviewed`），否则 `parse_index_pages` 匹配不到。
- **frontmatter 规范**：键序固定为 `type, created, updated, sources, tags, aliases, reviewed, contradictions, source_file, content_hash`；列表项里的 `[[双链]]` 必须加双引号（否则 Obsidian 属性面板会把 `[[x]]` 解析成嵌套数组）。frontmatter 一律由代码裁定，模型输出只作参考。
- **`reviewed: true` 只追加不覆盖**：审阅过的词条正文一字不改，新信息由代码追加到文末小节，不让模型复述全文。
- **逐字引用程序化注入**：`## 来源提及` 章节由 `store.inject_mentions_section` 写入，模型无法伪造引用格式。
- **问答五级种子级联**：词法 → LLM 关键词 → 本地子串扫描 → LLM 选种 → PPR 扩展；全不命中时返回 `LLM+KB` 并明确标注「非词条依据」。
- **问答只读、不自动回写**：`/wiki/query` 与 `/vlm/ask-frame` 都不再后台写入 Wiki；需要沉淀时由前端每条回答下方的「存入知识库」显式调用 `POST /api/ext/wiki/ingest-answer`（管理员），同一问答按来源页 `content_hash` 幂等去重。Wiki 页只做知识库浏览，不再保留提问入口。
- **Lint 因果序**：补别名 → 合并重复 → 修死链 → 连孤儿 → 补空页 → 重打标签（顺序不可调换）。
- **一致性巡检后台 job 化**：`POST /wiki/lint` 不再同步阻塞，返回 `job_id` 后由后台线程按阶段上报任务中心（`scan → dedup → phase0~5 → finalize`，进度映射见 `wiki_ext._LINT_PHASE_PROGRESS`）；前端轮询 `GET /api/tasks/center` 展示进度条 + 因果序阶段清单（阶段标签 `utils/taskProgress.ts::LINT_STAGE_LABELS` 与后端 stage 序列同步修改）。运行中防重入（400）；巡检可幂等重跑，崩溃后由用户重新发起（与 merge-courses 同策略，不入 `_ingest_queue`）。
- **矛盾人工裁定**：`POST /api/ext/wiki/contradiction/resolve`（管理员），业务下沉 `services/wiki/contradiction.py`：`record` 把裁定结论写入矛盾页「## 解决建议」并标 `reviewed: true` 留档；`resolve` 额外删页并从全库词条 frontmatter `contradictions:` 列表移除引用（正文双链降级纯文本防死链）；可选 `page_edits` 同步修正涉及词条正文（一律标 reviewed）。收尾重建 index + 写 `CONTRADICTION-RESOLVE` 审计。前端在矛盾页正文下方渲染裁定面板（`ContradictionResolvePanel.tsx`，仅管理员）；Lint 仍只扫描报告矛盾标记，不自动消解。
- **鉴权**：写入类接口（ingest / ingest-note / 任务暂停恢复取消重试 / 重建索引 / lint / 矛盾裁定 / 删除课件）通过 `require_admin_dep` 强制管理员；前端调用需带 `Authorization: Bearer <token>`。
- **全局共享开关 `wiki_scope`**：存储配置（`storage_config_manager`，枚举 `course`|`global`，默认 `course`）控制 Wiki 知识库范围。`global` 时 `wiki_ext.py::_wiki_paths` 忽略 course 参数统一指向根库（`get_wiki_store(base, "kcsm")`），所有 wiki 端点（含 ask-frame/台账/导出）经此漏斗自然全局化；`_get_course_lock` 统一返回 `__global__` 单锁串行化跨课程写入；`get_wiki_store` 本身不改，开关可逆。`GET /api/ext/wiki/scope` 供前端适配（看板「全部课程」选项/Wiki 全局徽章）。
- **global 模式 raw 同名冲突**：`upload-raw`/`ingest` 目标已存在同名文件时先比 sha256——相同幂等跳过，不同落盘为 `{stem}__{课程slug}{suffix}`（再冲突追加序号），`uploaded` 返回实际保存名；course 模式保持同名覆盖。**删课件跨课程保护**：global 模式 `DELETE /wiki/raw/{filename}` 先查全局引用（来源页 `source_file` + `video_tasks.pdf_filename`），有引用返回 409 + 引用清单，`force=true` 允许管理员确认后强删。
- **存量课程库合并 `POST /api/ext/wiki/merge-courses`**（管理员）：`services/wiki/migrate.py::merge_course_stores` 把 `courses/*/wiki|raw` 合并进根库，**只移动不删除（单向门，无自动逆迁移）**：同内容哈希跳过（课程副本原地保留）；异内容确定性改名 `{slug}__{课程slug}` 并改写被迁移页双链（含 frontmatter 引号双链）与 `source_file`/正文 raw 引用（映射 per-course，避免跨课程同名误改写）；raw 改名映射落盘根库 `_merge_rename_map.json`（`GET /wiki/merge-rename-map` 只读透出，前端水合时重映射本地 N:M 绑定）并同步改写 `video_tasks.pdf_filename`；队列 `raw_path` 改写/失效丢弃；收尾重建 index + 写 `MERGE-COURSES` 账本。dry_run 同步返回计划；实跑需 global 模式且无在途摄入任务（否则 400），走任务中心 job，幂等可重跑；冲突页不自动 LLM 合并，交给 lint「合并重复」收敛。
- **课程归属标签与看板**：摄入/问答沉淀的来源页 frontmatter `tags` 追加 `course:{课程名}`（两种模式都打）；`build_ingest_ledger` 条目透出 `course` 字段（无标签回退空串），global 模式 `all_courses=True` 时视频笔记按课程+文件名消歧；jobs 历史种子按 `content_hash` 去重。关联看板 global 模式增「全部课程」默认全貌视图；选具体课程时课件列 = 归属该课程 ∪ 已绑定该课程视频的课件，无标签历史课件只在全貌视图出现。
- **global 模式清理/备份边界**：`run_wiki_clear` 单课程清空被拒绝（路由 400 / service ValueError，提示改用全量清理），`clear_all_courses` 不变；知识库导出/还原的 course 分支在 global 模式统一指向根库。

## AI 对话（右侧面板）
- **存储**：会话与消息存前端 `chatStore`（`knote-chat-storage`，`version: 4`，支持会话 `pinned` 置顶与时间分组）；每个章节可有多会话，消息带稳定 `id`（反馈与滚动定位都依赖它）。**改结构必须写 `migrate`**，否则用户历史会丢（v1 → v2 → v3 → v4 均使用纯函数迁移）。
- **会话级模型与自定义指令（v4）**：会话可选 `systemPrompt` / `providerId` / `modelName`；`ChatPanel` 请求时 `providerId = session.providerId || task.formData.provider_id`，仅当会话同时指定供应商与模型时才传 `model_override: true`（请求级优先于 `ai_roles` chat 角色配置）；`system_prompt` 追加到内置系统提示词之后（空串不追加）；课程对话传 `include_citations: false`（答案不带双链与依据清单）。
- **渲染**：与 Wiki 页共用 `components/markdown/WikiMarkdown`（H2 紫条、引用紫边、代码深底）；AI 正文字号 13px。
- **反馈落库**：👍/👎 写 `chat_feedback` 表（`POST/GET/DELETE /api/ext/chat/feedback`），登录即可、不需要管理员；同一用户 + 同一消息 upsert 一条。`rating` 是字符串 `"up"` / `"down"`（pydantic pattern 校验），传数字会 422。
- **问答只读**：回答不自动回写 Wiki；「存入知识库」按钮显式调用 `/wiki/ingest-answer`。
- **流式问答**：ChatPanel 走 `POST /api/ext/wiki/query-stream`（NDJSON 事件流 `stage/delta/done/error`，`heartbeat_json.stream_events_with_heartbeat` 空闲空白心跳保活防反代截断）；检索管线与 `/wiki/query` 完全一致，最终回答由 `llm.py::chat_stream` 边生成边推增量（思考块增量剥离 + 尾部 partial 开标签扣住）；旧 JSON 端点保留兼容。前端用 ChatPanel 局部 `streamText/stageText` 暂存态渲染临时气泡，done 后 addMessage 落库并 `skipTypingRef` 跳过打字机二次重放（不改 chatStore 结构）；json_mode 端点不支持时 `LlmGateway` 实例级记忆降级，避免每次双调用。两路径均须绕过 SelectiveGZipMiddleware（`_GZIP_BYPASS_PREFIXES` 前缀 `/api/ext/wiki/query` 已覆盖 query-stream）。

## 课程编排、任务中心与数据管理约束
- **N:M 视频-课件绑定**：前端 `courseStore`（`knote-course-storage`，`version: 2`）以 `chapterPdfsMap: Record<string, string[]>` 为主数据源并同步维护 `chapterPdfMap` 兼容旧版；支持单节视频绑定多份 PDF 与单份 PDF 批量关联多节视频。
- **暂存先行工作流**：视频上传（`/api/upload`）与课件上传（`POST /api/ext/wiki/upload-raw`）仅落盘并暂存至课程暂存区，不自动触发生成/摄入；由「生成课程」统一提交视频任务、`POST /api/ext/wiki/ingest-staged` 并建立 N:M 关联。
- **统一后台任务中心**：`backend/app/services/task_center.py` 与 `GET /api/tasks/center`（登录即可）统一聚合视频、Wiki、知识库与备份还原任务；所有后台长耗时维护操作均须上报至 `task_center`。批量视频队列已并入单一任务中心入口；单行 dismiss 仅管理员（服务端 `require_admin_dep` 403 拦截，前端同步按 `isAdmin` 隐藏）；历史任务支持多选清理。
- **知识库清理与 3 档备份/还原/初始化**：`backend/app/services/backup_service.py` 与 `backend/app/routers/backup.py`（全部 `require_admin_dep`）支持 `config` / `courses` / `all` 三档作用域；所有 ZIP 解压必须做 Zip-Slip 路径校验，清理操作必须真实删除磁盘文件。

## 视频/课件替换与关联看板
- **替换三端点均在 `routers/chapter_manage.py`（前缀 `/api/chapter`，管理员）**：
  - `POST /replace-video`（Form `task_id` + File）：上传内容 sha256 与原视频相同 → `{skipped: true, identical: true}`；异内容落盘后 `insert_video_task` 保持原 `task_id` 的 DB 一致性、更新 `display_name`、向已有 `status.json` 追加 `video_replaced_at`（无状态文件不凭空造）；**旧视频文件保留**。
  - `POST /replace-pdf`（Form `task_id`/`file`/`course`/`provider_id`/`model_name`/`video_context`/`confirm`）：扩展名白名单 `.pptx/.pdf/.md/.txt`；**两段式**——`confirm=false` 返回 dry_run 计划（`new_name`/`old_raw`/`old_source_slugs`/`other_refs`/`will_delete_old_raw`，排除将被 superseded 的旧来源页），`confirm=true` 才执行；执行序 = 在途守卫（非终态或存在 meta → 409）→ 旧 raw 队列 busy（`stage != failed` → 409）→ `resolve_llm` 预验 → `_save_raw_file` → 改绑定 → 建 job（队列 item 携 `replace_cleanup`，同名替换 `force=true`）→ 后台投递；提交失败回滚绑定。
  - `POST /replace-pdf-asset`（Form `old_filename`/`file`/`course`/`provider_id`/`model_name`）：资产级替换，旧 raw 不存在 404；全部绑定章节过在途守卫；`remap_pdf_filenames({old: saved})` 整体迁移 N:M 绑定，`replace_cleanup.task_id=None`；失败反向 remap 回滚；返回 `migrated_bindings`。
- **收尾清理不变量（`services/wiki/replace.py::perform_replace_cleanup`）**：`replace_cleanup={old_raw,new_raw,task_id,course}` 随队列落盘，摄入 done 后执行——先把旧来源页标 `superseded`（tags 追加，正文一字不改，`superseded_by` 指向新来源页双链，无新页时退化 raw 名），再复查「DB 绑定（排除自身）+ 非 superseded 来源页 + 摄入队列」全无引用才删旧 raw，否则 `kept_reason` 保留；**绝不触碰 `note_results` 与实体/概念词条正文**。`predict_raw_name` 与 `_save_raw_file` 必须同口径（global 同名先比 sha256，异内容 `{stem}__{课程slug}{suffix}`）。
- **解绑墓碑与自动配对**：手动解绑写 `courseStore.pdfUnbindTombstones`；`utils/chapterBinding.ts::autoBindCoursePdfs` 只作用于「未绑定且无墓碑」章节（course 固定 `'kcsm'`）；`refreshChapterBindings` 先拉 `GET /wiki/merge-rename-map` 重映射再水合。自动配对 `match_pdf_for_video` 四级规则：主干相同 → 去版本号主干相同 → 归一化（去扩展名/版本号/分隔符/小写）全等 → 归一化**前缀包含且短侧 ≥ 6 字符**（禁任意子串互含）；batch-bind 视频名优先级 `video_names[idx]` > `display_name` > `video_id`，候选 = 前端传入 ∪ raw 实存文件 sorted。
- **关联看板（`src/components/ext/CourseBindingBoard.tsx`）**：独立全屏画布弹层（z-[60]，压过 Wiki 面板 z-50），入口在左侧导航「知识库」下方；状态过滤 `all|isolated|failed|active|replaced`；搜索 Enter/定位按钮把首个命中节点居中、未命中淡出；`Esc` 清选中，`Delete`/`Backspace`（editMode + isAdmin + 选中连线）直接解绑，输入框/IME 焦点忽略；**容器 `onPointerDown` 对 `closest('button, input, select, a')` 目标直接 return**（指针捕获修复，否则解绑/取消按钮失效）；右侧节点详情面板的「替换视频/替换课件」按钮仅 `isAdmin` 可见，`video_replaced` 徽标标识已替换视频。
- **知识库面板与章节 Wiki 页签**：导航「知识库」打开全屏独立面板（`WikiKnowledgePanel`，HomePage 保持挂载不中断播放）；`KarpathyWikiTab` 分 `mode: companion`（默认章节伴随，只留目录/正文/双链/搜索/跟随）与 `manage`（管理 UI 仅管理员）；摄入台账/关联看板按钮对学员隐藏。

## 中断恢复（崩溃 / Ctrl-C / 重启服务）
- **统一策略：断点落盘 + 启动续跑**。所有长耗时任务在开跑前必须把「重跑所需的全部参数」写盘，进程被 `kill -9` / OOM / Ctrl-C 打断后由启动钩子捞回，不允许只把状态放内存。
- **视频笔记断点**：`note_results/{task_id}.meta.json`（`note.py::_save_video_task_meta`）在投递线程池**之前**写入；成功保存笔记或任务终态时删除。`recover_unfinished_video_tasks()` 在 lifespan 启动时扫描：终态或已有 `{task_id}.json` → 清理 meta；`PAUSED` → 保持暂停；其余 → 重写 `PENDING` 并重新入队。
- **幽灵任务收敛**：状态文件停在 `DOWNLOADING/TRANSCRIBING/...` 但**没有 meta** 的历史任务，启动时统一改成 `FAILED` 并提示「断点缺失，请重新发起」，避免任务中心永远显示「进行中」。
- **课件 Wiki 队列**：`{WIKI_STORE_DIR}/_ingest_queue.json` 持久化 `ingest_staged` / `upload_courseware` / `ingest_current_note` 的摄入参数；成功、取消时移除条目，**失败保留记录（`stage=failed`）供 `POST /api/ext/wiki/jobs/{id}/retry`（管理员）按原参数重试**；停机时非终态条目重置为 `queued`（`paused` / `failed` 保留），启动时 `recover_unfinished_wiki_jobs()` 重新投递非终态条目（failed 恢复为可重试的失败任务，不自动续跑），`raw_path` 已不存在的记录直接丢弃。**队列记录的状态字段是 `stage` 不是 `status`**；失败真因必须随队列落盘（`_update_wiki_queue_stage(..., error=str(e))`），恢复时回填到内存 job 的 `error`/`message`，retry 时清空 `error`——只写 stage 不写 error 会让任务中心跨重启后失败原因变空串。
- **优雅停机**：`main.py::_shutdown_gracefully()` 顺序固定为「保存断点 → `task_serial_executor.shutdown(cancel_futures=True)` + `shutdown_wiki_ingest_executor()` → 启动停机看门狗」。看门狗在 `KNOTE_SHUTDOWN_GRACE_SECONDS`（默认 3s）后 `os._exit(0)`，否则解释器会 `join` 卡在下载/转写里的非守护线程，表现为「Ctrl-C 杀不掉」。
- **重启服务按钮**：`POST /api/admin/system/restart`（`require_admin_dep`）先同步落盘断点，再延迟 0.8s 结束进程。按托管方式分流——supervisord/Docker `os._exit(0)` 交给 `autorestart` / restart policy，systemd `os._exit(1)` 触发 `Restart=on-failure`，standalone 由 `_spawn_replacement()` 拉起替身进程；无法识别启动命令时返回 400 让用户手动重启，绝不静默退出。**禁止在此链路实例化 `NoteGenerator()`**。
- **就绪判定用 boot_id**：`app/utils/boot_info.py` 每次进程启动生成 `BOOT_ID`，`GET /api/sys_health` 回传 `boot_id`。前端 `restartBackendService()` 必须轮询到 `boot_id` **发生变化**才算重启完成——旧进程退出前仍会正常应答 200，只看状态码会误判。
- **调试开关**：`KNOTE_DISABLE_AUTO_RECOVERY=1` 可关闭启动自动恢复（仅在排查恢复逻辑本身时使用）。

## 后端开发防坑
- **选择性 GZip 与 HTTP 206 PDF 流式加载**：`backend/main.py` 禁止对 `/api/ext/wiki/raw/`、`/uploads/`、`/api/admin/backup/download/`、`/api/admin/kb/download/` 及 `application/pdf` / `video/` / `audio/` / `application/zip` / `image/` 启用 GZip 压缩；`GET /api/ext/wiki/raw/{filename}` 必须支持 `206 Partial Content` Byte-Range 与 `Accept-Ranges: bytes`，Nginx 对应 location 必须开启 `proxy_buffering off`。
- **Python 3.10 语法兼容**：`pyproject.toml` 声明 `>=3.10,<3.13`，但 PEP 701（f-string 表达式里允许反斜杠、允许同种引号嵌套）**要到 3.12 才放开**。本地若是 3.11+/3.12+ 能跑，部署机 3.10/3.11 会直接 `SyntaxError: f-string expression part cannot include a backslash`。写 f-string 时先把含 `\n` / 同种引号的表达式算成变量再插值：
  ```python
  # ✗ 3.10/3.11 语法错误
  return f"{head}{stamped}{('\n' + body) if body else ''}"
  # ✓
  suffix = f"\n{body}" if body else ""
  return f"{head}{stamped}{suffix}"
  ```
  `.github/workflows/backend-check.yml` 会用 3.10 跑 `compileall` 兜底，提交前本地可用 `uv run --python 3.10 --no-project python -m compileall -q app tests main.py` 自查。
- **包管理使用 `uv`**：依赖统一维护在 `backend/pyproject.toml` 与 `backend/uv.lock`（保持 `"setuptools<81"` 以兼容 `ctranslate2` 的 `pkg_resources`），不要恢复 `requirements.txt`。
- **轻量状态接口禁止实例化 `NoteGenerator()`**：暂停/恢复/状态写入等轻量接口必须直接读写 `{task_id}.status.json`，避免触发 `WhisperTranscriber` 重型模型加载。
- **笔记链路日志与失败消息**：`app/services/note.py` 的 logger 必须用 `get_logger`（带 app.log 文件 handler）；原生 `logging.getLogger` 无 handler 时 INFO 丢弃、WARNING 只去 stderr，重启后真因日志丢失。`routers/note.py::_run_note_task_worker` 在 `generate()` 返回 None 时必须保留状态文件里服务层已写的真实错误，不得用「未生成有效笔记内容」覆盖；`universal_gpt._content_of` 对空正文显式报错；空转写（`chunks`/`partials` 均为空）与空分段合并也必须显式抛可读错误，不得让 `_merge_partials` 的 `current_partials[0]` 抛 `IndexError`。
- **日志目录可隔离**：`app/utils/logger.py` 支持 `KNOTE_LOG_DIR` 环境变量覆盖日志目录；服务器跑 pytest 时设 `KNOTE_LOG_DIR=/tmp/bn_test_logs` 防止测试噪声污染生产 `app.log`。会 `importlib.reload(logger)` 的测试必须在 finally 里**恢复原 env 再 reload**，否则后续测试日志会写回生产目录。
- **鉴权以数据库角色为准**：`auth_comments.get_current_user` 验签后用 token 里的 `uid` 回查 `auth_users` 的 `role`/`enabled`，token payload 里的 `role` 不被信任——给管理员 uid 签 `role=student` 的 token 依然是管理员。做学员越权测试必须走 `/api/auth/register` 注册真实学员账号（固定 student），不能伪造 payload。
- **笔记 format 语义**：`VideoRequest` 的 `link`/`screenshot` 布尔只影响下载策略，笔记里的链接/截图替换由独立的 `format: list[str]`（含 `'link'`/`'screenshot'`）驱动；前端 local 平台禁用 link、screenshot 需开启视频理解。`style` 是 `str = None`，pydantic v2 下显式传 `null` 会 422（前端 zod nonempty 保证不传）。
- **中文文件名响应头**：`FileResponse` / `StreamingResponse` 的 `Content-Disposition` 必须使用 RFC 5987 编码 `filename*=UTF-8''{quote(name)}`，避免 `latin-1` `UnicodeEncodeError`。
- **内置供应商幂等初始化**：`seed_default_providers()` 按 `id` 增量补齐缺失的内置供应商，避免已有数据库升级后漏掉新厂商。
- **GPU 检测兜底**：检测 CUDA 可用性时保留 `ctranslate2.get_cuda_device_count() > 0` 兜底，防止未装可选 `torch` 时误报不可用。

## 前端与浏览器防坑
- **taskStore 存 IndexedDB 不是 localStorage**：`taskStore` 用 `idb-keyval` 持久化（DB `keyval-store` / store `keyval` / key `task-storage`），课程树与任务列表都在浏览器本地；`courseStore`/`chatStore`/`authStore` 才是 localStorage。换新浏览器 profile 看到空课程树≠服务器数据丢失；自动化注入任务种子要写 IndexedDB，且 `createJSONStorage` 期望 **JSON 字符串**：`put(JSON.stringify(state), 'task-storage')`，直接 put 对象会水合失败表现为任务列表空态。
- **通知归档**：`notificationStore`（`knote-notifications-storage`，version 2，改结构必须写 `migrate`）在全部已读后把消息整批移入 `archived`（上限 200 条），消息中心「归档」页可回查/单删/清空；dedupe 只针对未归档条目，任务重试后再次完成会重新通知。
- **任务进度展示统一来源**：阶段→标签/百分比/配色映射集中在 `src/utils/taskProgress.ts`（`videoStageInfo` / `wikiStageLabel`），视频百分比必须与后端 `task_center._VIDEO_STAGE_PROGRESS` 同步修改；MarkdownViewer、后台任务中心、课件 Wiki 任务条一律从这里取值，不要在组件里再写私有映射。
- **局域网 HTTP 剪贴板兜底**：在非 HTTPS 局域网地址（如 `http://192.168.x.x:3015`）下 `navigator.clipboard` 可能不可用，复制操作必须提供 `textarea + document.execCommand('copy')` 兜底。
- **同名文件重传**：所有 `<input type="file">` 的 `onChange` 末尾必须重置 `e.target.value = ''`，否则删除后重传同名文件不会触发上传。
- **分屏拖动与 PDF 适应宽度**：拖动 `ResizableHandle` 时给左右面板加 `pointer-events-none select-none` 防止 PDF `<iframe>` 吞掉鼠标事件；内嵌 PDF 统一附加 `#view=FitH&navpanes=0` 以自适应宽度。
- **全屏视频叠加层**：不要使用 `controlsList="nofullscreen"`（Chrome 会显示置灰坏按钮）；改用 CSS 隐藏原生全屏图标并通过容器 `requestFullscreen()` 进入全屏，确保悬浮思维导图正常显示。
- **设置以弹窗呈现**：`Index.tsx` 保持 `HomePage` 挂载，`/settings/*` 以居中弹窗覆盖显示并提供明确返回键，切换设置不打断底层视频播放与后台队列。
- **侧边栏折叠交互**：`HomeLayout.tsx` 里「课程与章节」下方的课程目录可整组折叠，状态存 `knote-nav-course-group-collapsed`，由菜单右侧箭头控制；**双击任意顶级菜单项（学习工作区 / 课程与章节 / 知识库 / 关联看板）把整个左侧导航收成图标栏**（`toggleNav()`），再双击展开。单击/双击用 200ms 定时器区分（`handleNavItemClick(key, action)`，key 防止连点两个菜单被误判成双击），那 200ms 是刻意的手势判定窗口，不要当卡顿删掉。「新建章节」嵌套在每个课程条目下方（`handleCreateChapter(courseId)` 先选中该课程再打开新建表单，保证章节归属），「新建课程」独立一行（管理员快捷操作），不要再把两者并排。
- **覆盖型浮层必须不透明背景**：叠在阅读区之上的侧栏/浮层（如 `KarpathyWikiTab` 非全屏目录侧栏）用 `bg-muted` / `bg-card` 等实色令牌；`bg-muted/40` 这类半透明色会让底层正文透出形成叠影，除非配套 `backdrop-blur`。
- **前端「无新增报错」用基线对比**：`pnpm build` 只跑 `vite build`（不含 tsc）；仓库存量 tsc/eslint 错误较多（store/services 层 any/未用变量），验证改动是否引入新错误时用 `git worktree add --detach /tmp/bn_base <父提交>` + 软链 `node_modules`，两边各跑 `pnpm exec tsc -b` 与 `pnpm lint`，去掉行列号归一化后 `comm` 对比错误集合，不要只看绝对数。

## 构建、CI 与部署约定
- **Windows PowerShell 5.1 工具链防坑**：① `Get-Content -Raw` 读无 BOM UTF-8 文件按 GBK 解码，再 `Set-Content -Encoding UTF8` 写出会得到乱码文件（上传服务器直接 `SyntaxError`）——修改代码/脚本一律用编辑器文件工具，不要走 PS 文本管道；② 通过 SSH 助手执行远端命令时嵌套引号会被 PS 解析炸掉，含引号的 Python 一律写成脚本文件上传后执行；③ 语句分隔用 `;` 不用 `&&`。
- **本地验证环境说明**：本机未安装 `pnpm` 且无 `BillNote_frontend/node_modules`，前端构建在 CI 或目标服务器执行；后端测试使用 `uv run --frozen`。
- **Docker 镜像源分离**：`Dockerfile.complete` 默认保留清华源方便国内本地构建；`.github/workflows/docker-build.yml` 通过 `build-args` 传入 `PIP_INDEX=https://pypi.org/simple` 与 `APT_MIRROR=deb.debian.org`（注意不要在 workflow 顶层 `env:` 中引用 `${{ secrets.* }}`）。
- **GPU 部署文档**：`Knote部署笔记.md` 中的 GPU 容器启动命令统一采用 `docker-compose` 写法。

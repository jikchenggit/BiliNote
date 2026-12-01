# BiliNote 项目开发与部署规范

## 架构约束
- **统一模型配置与角色分工**：所有 AI 能力（VLM 框选问答、Wiki 编译、Wiki 对话、评论诊断分析）必须通过数据库供应商配置与 `ai_roles`（`resolve_llm(..., role="vlm"|"compile"|"chat")`）解析模型，禁止引入独立 sidecar `.env` Key（如 `DASHSCOPE_API_KEY`）。
- **课程问答基于 LLM Wiki**：`ChatPanel.tsx` 使用课程隔离的 Obsidian 风格 LLM Wiki（`/api/ext/wiki/query`），不要切回 ChromaDB ONNX 向量检索（国内环境拉取 AWS S3 模型易卡死）。
- **思维导图粒度**：思维导图仅面向单章节笔记，不新增全局 Wiki 思维导图。
- **角色鉴权边界**：管理者与学员分离鉴权；新建/上传/删除课程、Wiki 写入/暂停/取消、后台设置、评论 AI 诊断等能力仅限 `role === 'admin'`。

## 后端开发防坑
- **包管理使用 `uv`**：依赖统一维护在 `backend/pyproject.toml` 与 `backend/uv.lock`（保持 `"setuptools<81"` 以兼容 `ctranslate2` 的 `pkg_resources`），不要恢复 `requirements.txt`。
- **轻量状态接口禁止实例化 `NoteGenerator()`**：暂停/恢复/状态写入等轻量接口必须直接读写 `{task_id}.status.json`，避免触发 `WhisperTranscriber` 重型模型加载。
- **中文文件名响应头**：`FileResponse` / `StreamingResponse` 的 `Content-Disposition` 必须使用 RFC 5987 编码 `filename*=UTF-8''{quote(name)}`，避免 `latin-1` `UnicodeEncodeError`。
- **内置供应商幂等初始化**：`seed_default_providers()` 按 `id` 增量补齐缺失的内置供应商，避免已有数据库升级后漏掉新厂商。
- **GPU 检测兜底**：检测 CUDA 可用性时保留 `ctranslate2.get_cuda_device_count() > 0` 兜底，防止未装可选 `torch` 时误报不可用。

## 前端与浏览器防坑
- **局域网 HTTP 剪贴板兜底**：在非 HTTPS 局域网地址（如 `http://192.168.x.x:3015`）下 `navigator.clipboard` 可能不可用，复制操作必须提供 `textarea + document.execCommand('copy')` 兜底。
- **同名文件重传**：所有 `<input type="file">` 的 `onChange` 末尾必须重置 `e.target.value = ''`，否则删除后重传同名文件不会触发上传。
- **分屏拖动与 PDF 适应宽度**：拖动 `ResizableHandle` 时给左右面板加 `pointer-events-none select-none` 防止 PDF `<iframe>` 吞掉鼠标事件；内嵌 PDF 统一附加 `#view=FitH&navpanes=0` 以自适应宽度。
- **全屏视频叠加层**：不要使用 `controlsList="nofullscreen"`（Chrome 会显示置灰坏按钮）；改用 CSS 隐藏原生全屏图标并通过容器 `requestFullscreen()` 进入全屏，确保悬浮思维导图正常显示。
- **设置以弹窗呈现**：`Index.tsx` 保持 `HomePage` 挂载，`/settings/*` 以居中弹窗覆盖显示并提供明确返回键，切换设置不打断底层视频播放与后台队列。

## 构建、CI 与部署约定
- **本地验证环境说明**：本机未安装 `pnpm` 且无 `BillNote_frontend/node_modules`，前端构建在 CI 或目标服务器执行；后端测试使用 `uv run --frozen`。
- **Docker 镜像源分离**：`Dockerfile.complete` 默认保留清华源方便国内本地构建；`.github/workflows/docker-build.yml` 通过 `build-args` 传入 `PIP_INDEX=https://pypi.org/simple` 与 `APT_MIRROR=deb.debian.org`（注意不要在 workflow 顶层 `env:` 中引用 `${{ secrets.* }}`）。
- **GPU 部署文档**：`BiliNote部署笔记.md` 中的 GPU 容器启动命令统一采用 `docker-compose` 写法。

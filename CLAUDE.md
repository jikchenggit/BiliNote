# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Knote is an AI video note generation tool. It extracts content from video links (Bilibili, YouTube, Douyin, Kuaishou, local files) and generates structured Markdown notes using LLM models. Full-stack app with a FastAPI backend, React frontend, and optional Tauri desktop packaging.

## Development Commands

### Backend (Python 3.11 + FastAPI)
```bash
cd backend
uv sync                           # Create .venv and install deps from uv.lock (pyproject.toml)
uv run python main.py             # Starts on 0.0.0.0:8483
uv run pytest                     # Run tests in backend/tests/
uv run pytest tests/test_request_chunker.py::test_name   # Run a single test
uv add <pkg>                      # Add a dependency (updates pyproject.toml + uv.lock)
```

### Frontend (React 19 + Vite + TypeScript)
```bash
cd BillNote_frontend
pnpm install
pnpm dev          # Dev server on port 3015, proxies /api to backend
pnpm build        # Production build
pnpm lint         # ESLint
```

### Docker
```bash
docker-compose up                              # Web stack (backend + frontend + nginx)
docker-compose -f docker-compose.gpu.yml up    # GPU variant
```

### Desktop (Tauri)
```bash
cd backend && ./build.sh          # Build PyInstaller backend binary
cd BillNote_frontend && pnpm tauri build
```

### Browser Extension (Vue 3 + vitesse-webext, MV3)
```bash
cd BillNote_extension
pnpm install
pnpm dev          # watch mode → ./extension/
pnpm build        # production build → ./extension/
pnpm typecheck
pnpm test         # Vitest unit tests
pnpm test:e2e     # Playwright e2e
```
Load unpacked at `chrome://extensions/` → select `BillNote_extension/extension/`. Talks to the same backend at `http://localhost:8483` (configurable in the options page). CORS in `backend/main.py` already accepts `chrome-extension://` and `moz-extension://` via regex.

## Architecture

> 详细规范请以根目录 [AGENTS.md](./AGENTS.md) 与 [PROJECT_REQUIREMENTS.md](./PROJECT_REQUIREMENTS.md) 为准。

**Backend** (`backend/`) — FastAPI app, entry point `main.py`:
- `app/routers/` — API routes: `note.py` (generation & status), `wiki_ext.py` (LLM Wiki & VLM), `auth_comments.py` (auth & comments), `chapter_manage.py` (bindings & asset replacement), `backup.py` (backup/restore/restart), `task_center.py`, `client_state.py`, `provider.py`, `model.py`, `config.py`
- `app/services/` — Business logic:
  - `note.py` — `NoteGenerator` orchestrates the full pipeline (download → transcribe → LLM → notes)
  - `task_serial_executor.py` — 2-worker concurrent task executor
  - `wiki/` — Obsidian-style zero-embedding LLM Wiki engine (`frontmatter`, `slug`, `terms` BM25F, `graph` PPR, `store`, `ingest`, `query`, `lint`, `mineru`, `migrate`, `contradiction`, `replace`, `ledger`)
  - `cookie_manager.py`, `transcriber_config_manager.py`, `storage_config_manager.py`, `ai_roles_manager.py`, `backup_service.py`, `task_center.py`
- `app/downloaders/` — Platform adapters (bilibili, youtube, douyin, kuaishou, local) with shared `base.py` interface
- `app/transcriber/` — Speech-to-text engines (fast-whisper, groq, bcut, kuaishou, mlx-whisper) with factory in `transcriber_provider.py`.
- `app/gpt/` — LLM integration with factory pattern (`gpt_factory.py`), prompt templates (`prompt.py`, `prompt_builder.py`), and `request_chunker.py` for long transcripts
- `app/db/` — SQLite (WAL mode) + SQLAlchemy: DAO pattern (`provider_dao.py`, `model_dao.py`, `video_task_dao.py`), models in `models/`
- `app/utils/` — `response.py`, `auth_deps.py`, `atomic_json.py`, `video_helper.py`, `export.py`
- `app/validators/video_url_validator.py` — URL → platform detection (mirrored client-side in the extension)
- `app/exceptions/` — `BizException` + handlers wired in `main.py` via `register_exception_handlers`
- `backend/events/` — Blinker signal system for post-processing; registered in `lifespan` startup
- `backend/ffmpeg_helper.py` — `ensure_ffmpeg_or_raise`

**Frontend** (`BillNote_frontend/src/`) — React 19 + Vite + Tailwind + shadcn/ui:
- `pages/HomePage/` — Main workspace: `NoteForm.tsx`, `MarkdownViewer.tsx`, `ChatPanel.tsx`, `MarkmapComponent.tsx`
- `pages/SettingPage/` — LLM provider management, storage & AI roles, backup/restore, user management, transcriber config
- `components/ext/` — `KarpathyWikiTab.tsx`, `CourseBindingBoard.tsx`, `BackgroundTaskCenter.tsx`, `NotificationCenter.tsx`, `ChapterPdfTab.tsx`, `CommentsTab.tsx`, `VideoCropPlayer.tsx`
- `store/` — Zustand stores: `taskStore` (IndexedDB), `courseStore`, `chatStore`, `authStore`, `notificationStore`, `modelStore`, `configStore`, `providerStore` (localStorage via `persistCompat.ts`)
- `services/` — API clients (`note.ts`, `model.ts`, `downloader.ts`, `system.ts`)
- `hooks/` — `useTaskPolling.ts`, `useClientStateSync.ts`, `useCheckBackend.ts`
- `components/ui/` — shadcn/ui (Radix-based) components
- Path alias: `@` → `./src`

**Core Workflow**: User submits URL → task queued → download video → extract audio (FFmpeg) → transcribe (Whisper/Groq/etc) → generate notes (LLM) → frontend polls for completion → display Markdown + mind map.

**Browser Extension** (`BillNote_extension/`) — Vue 3 + Vite + UnoCSS + webextension-polyfill, MV3:
- `src/popup/Popup.vue` — main entry: detects platform from active tab URL, drives generate flow, shows progress + markdown
- `src/options/Options.vue` — settings: backend URL, default provider/model (loaded from `/get_all_providers` + `/get_models_by_provider/{id}`), quality, screenshot/link toggles, style
- `src/logic/api.ts` — backend API client (uses `settings.backendUrl`, unwraps `ResponseWrapper`, absolutizes `/static/screenshots/...` image paths)
- `src/logic/storage.ts` — `chrome.storage.local`-backed Pinia-like state via `useWebExtensionStorage` for settings + last 30 tasks
- `src/logic/platform.ts` — URL → platform detection mirroring `backend/app/validators/video_url_validator.py`
- `src/sidepanel/`, `src/contentScripts/` — placeholders for P2/P3 (floating button, side panel mind map, RAG chat); not wired into MVP UX
- `src/manifest.ts` — MV3 manifest, popup is default action; `host_permissions: *://*/*`
- Polling lives client-side in popup (3 s interval while open); MV3 service worker is intentionally thin in P1

## Key Configuration

- **Ports**: Backend 8483, Frontend dev 3015, Docker maps 3015→80
- **Environment**: Root `.env` (copy from `.env.example`). LLM API keys are configured through the UI, not env vars.
- **Database**: SQLite at `backend/knote.db` (or `/app/backend/data/knote.db` in Docker), auto-initialized on first run
- **FFmpeg**: Required system dependency for video/audio processing
- **Vite proxy**: Dev server proxies `/api`, `/static`, and `/uploads` to backend (configured in `vite.config.ts`, reads env from parent dir; falls back to current dir when `DOCKER_BUILD` is set)
- **CORS**: `backend/main.py` uses a regex (`CORS_ORIGIN_REGEX`) that allows localhost, `tauri.localhost`, and `chrome-extension://` / `moz-extension://` origins — required for the desktop app and the browser extension.

## Code Style

- **Frontend**: ESLint + Prettier (2 spaces, single quotes, 100 char width, Tailwind plugin). TypeScript strict mode.
- **Backend**: Python with type hints. No configured linter. Uses Pydantic models for validation.
- **Note**: The frontend directory is named `BillNote_frontend` (not "Bili").

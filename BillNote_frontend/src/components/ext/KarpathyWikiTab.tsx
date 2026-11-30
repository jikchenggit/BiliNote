import React, { useEffect, useMemo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderOpen,
  History,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Upload,
  FilePlus2,
  Link2,
  ExternalLink,
  Download,
} from 'lucide-react'
import MarkmapEditor from '@/pages/HomePage/components/MarkmapComponent'

interface KarpathyWikiTabProps {
  providerId?: string
  modelName?: string
  lessonTitle?: string
  noteContext?: string
}

type ActiveView =
  | { kind: 'index' }
  | { kind: 'log' }
  | { kind: 'mindmap' }
  | { kind: 'page'; slug: string }
  | { kind: 'raw'; filename: string }
  | { kind: 'qa'; question: string; answer: string; cited: string[] }

interface WikiOverview {
  index: string
  log: string
  pages: string[]
  raw_files: string[]
  mindmap_md?: string
}

/**
 * 将正文中的 [[slug]] 或 [[slug|显示文本]] 转换为可点击的 Markdown 链接
 * （跳过代码块中的内容，避免破坏代码片段）
 */
function transformWikilinks(md: string): string {
  const parts = md.split(/(```[\s\S]*?```|`[^`]*`)/g)
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      return part.replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (_m, rawSlug, rawAlias) => {
        const slug = String(rawSlug).trim()
        const label = String(rawAlias || rawSlug).trim()
        return `[${label}](#wikilink:${encodeURIComponent(slug)})`
      })
    })
    .join('')
}

/** 提取正文中的所有 [[wikilink]] 词条名 */
function extractWikilinks(md: string): string[] {
  const found = new Set<string>()
  const re = /\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(md)) !== null) {
    const slug = m[1].trim()
    if (slug) found.add(slug)
  }
  return Array.from(found)
}

export const KarpathyWikiTab: React.FC<KarpathyWikiTabProps> = ({
  providerId,
  modelName,
  lessonTitle = '',
  noteContext = '',
}) => {
  const [overview, setOverview] = useState<WikiOverview>({
    index: '',
    log: '',
    pages: [],
    raw_files: [],
    mindmap_md: '',
  })
  const [activeView, setActiveView] = useState<ActiveView>({ kind: 'index' })
  const [pageContent, setPageContent] = useState<string>('')
  const [historyStack, setHistoryStack] = useState<ActiveView[]>([{ kind: 'index' }])
  const [historyIdx, setHistoryIdx] = useState(0)

  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [pagesExpanded, setPagesExpanded] = useState(true)
  const [rawExpanded, setRawExpanded] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [loadingPage, setLoadingPage] = useState(false)

  const pageSet = useMemo(() => new Set(overview.pages), [overview.pages])

  const filteredPages = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    if (!q) return overview.pages
    return overview.pages.filter(p => p.toLowerCase().includes(q))
  }, [overview.pages, searchText])

  const fetchOverview = async (): Promise<WikiOverview | null> => {
    try {
      const res = await fetch('/api/ext/wiki/overview')
      const r = await res.json()
      if (!res.ok) return null
      setOverview(r)
      return r
    } catch {
      return null
    }
  }

  useEffect(() => {
    fetchOverview()
  }, [])

  const pushView = (next: ActiveView) => {
    const trimmed = historyStack.slice(0, historyIdx + 1)
    trimmed.push(next)
    setHistoryStack(trimmed)
    setHistoryIdx(trimmed.length - 1)
    setActiveView(next)
  }

  const loadSlug = async (slug: string, recordHistory = true) => {
    setLoadingPage(true)
    try {
      const res = await fetch(`/api/ext/wiki/page/${encodeURIComponent(slug)}`)
      const d = await res.json()
      if (res.ok) {
        setPageContent(`# ${d.slug}\n\n${d.content}`)
      } else {
        setPageContent(
          `# ${slug}\n\n> [!note] 词条 \`[[${slug}]]\` 尚未生成正文页面。\n>\n> 点击右上角 **Lint 自检** 可自动补全悬空双链词条，或上传相关课件后再刷新。`,
        )
      }
      if (recordHistory) pushView({ kind: 'page', slug })
      else setActiveView({ kind: 'page', slug })
    } catch (e) {
      setPageContent(`# ${slug}\n\n加载失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setLoadingPage(false)
    }
  }

  const openRawFile = async (filename: string, recordHistory = true) => {
    const isPdf = filename.toLowerCase().endsWith('.pdf')
    if (!isPdf) {
      setLoadingPage(true)
      try {
        const res = await fetch(`/api/ext/wiki/raw-text/${encodeURIComponent(filename)}`)
        const d = await res.json()
        setPageContent(res.ok ? `# ${filename}\n\n${d.content}` : `无法预览：${d.detail || res.statusText}`)
      } catch (e) {
        setPageContent(`加载失败：${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setLoadingPage(false)
      }
    }
    if (recordHistory) pushView({ kind: 'raw', filename })
    else setActiveView({ kind: 'raw', filename })
  }

  const navigateHistory = async (delta: -1 | 1) => {
    const targetIdx = historyIdx + delta
    if (targetIdx < 0 || targetIdx >= historyStack.length) return
    const target = historyStack[targetIdx]
    setHistoryIdx(targetIdx)
    if (target.kind === 'page') {
      await loadSlug(target.slug, false)
    } else if (target.kind === 'raw') {
      await openRawFile(target.filename, false)
    } else {
      setActiveView(target)
    }
  }

  const openView = async (kind: 'index' | 'log' | 'mindmap') => {
    await fetchOverview()
    pushView({ kind })
  }

  const uploadDocs = async (files: FileList | null) => {
    if (!files?.length) return
    const fd = new FormData()
    Array.from(files).forEach(f => fd.append('files', f))
    if (providerId) fd.append('provider_id', providerId)
    if (modelName) fd.append('model_name', modelName)
    if (noteContext) fd.append('video_context', noteContext)
    setBusy(true)
    try {
      const res = await fetch('/api/ext/wiki/ingest', { method: 'POST', body: fd })
      const d = await res.json()
      if (!res.ok) {
        alert(`上传失败：${d.detail || res.statusText}`)
        return
      }
      await fetchOverview()
      alert(
        noteContext
          ? '配套课件已归档，后台正在结合当前视频笔记编译 Wiki 词条，稍后点击刷新查看。'
          : '课件已归档至 raw/，后台正在编译 Wiki 词条，稍后点击刷新查看。',
      )
    } finally {
      setBusy(false)
    }
  }

  const ingestCurrentVideoNote = async () => {
    if (!noteContext.trim()) {
      alert('当前没有可并入的视频笔记内容')
      return
    }
    setBusy(true)
    try {
      const res = await fetch('/api/ext/wiki/ingest-note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: lessonTitle || '当前视频笔记',
          content: noteContext,
          provider_id: providerId,
          model_name: modelName,
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        alert(`并入失败：${d.detail || res.statusText}`)
        return
      }
      alert('已提交后台将当前视频笔记编译并入 Wiki，稍后点击刷新查看。')
    } finally {
      setBusy(false)
    }
  }

  const askWiki = async () => {
    const q = query.trim()
    if (!q || busy) return
    setBusy(true)
    setQuery('')
    try {
      const res = await fetch('/api/ext/wiki/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: q,
          provider_id: providerId,
          model_name: modelName,
          note_context: noteContext,
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        pushView({
          kind: 'qa',
          question: q,
          answer: `提问失败：${d.detail || res.statusText}`,
          cited: [],
        })
        return
      }
      pushView({
        kind: 'qa',
        question: q,
        answer: d.answer || '未返回内容',
        cited: d.cited || [],
      })
    } finally {
      setBusy(false)
    }
  }

  const runLint = async () => {
    setBusy(true)
    try {
      const res = await fetch('/api/ext/wiki/lint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider_id: providerId,
          model_name: modelName,
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        alert(`Lint 失败：${d.detail || res.statusText}`)
        return
      }
      await openView('log')
      alert(`Lint 一致性巡检完成，更新词条 ${d.updated?.length || 0} 个`)
    } finally {
      setBusy(false)
    }
  }

  const rawDisplayMd = useMemo(() => {
    if (activeView.kind === 'index') return overview.index || '## 课程自演进知识图谱总目录\n\n暂无词条。'
    if (activeView.kind === 'log') return overview.log || '## 知识库演进审计账本\n\n暂无演进记录。'
    if (activeView.kind === 'page' || activeView.kind === 'raw') return pageContent
    if (activeView.kind === 'qa') {
      const citedLine = activeView.cited.length
        ? `> 命中词条：${activeView.cited.map(s => `[[${s}]]`).join(' · ')}\n\n`
        : ''
      return `# 问答：${activeView.question}\n\n${citedLine}${activeView.answer}`
    }
    return ''
  }, [activeView, overview, pageContent])

  const renderedMd = useMemo(() => transformWikilinks(rawDisplayMd), [rawDisplayMd])
  const outgoingLinks = useMemo(() => extractWikilinks(rawDisplayMd), [rawDisplayMd])

  const breadcrumbText = useMemo(() => {
    if (activeView.kind === 'index') return 'wiki / index.md'
    if (activeView.kind === 'log') return 'wiki / log.md'
    if (activeView.kind === 'mindmap') return 'wiki / 知识图谱导图'
    if (activeView.kind === 'page') return `wiki / pages / ${activeView.slug}.md`
    if (activeView.kind === 'raw') return `raw / ${activeView.filename}`
    return `wiki / 问答 / ${activeView.question.slice(0, 24)}`
  }, [activeView])

  const mdComponents = useMemo(
    () => ({
      a: ({ href, children, ...props }: any) => {
        if (href && href.startsWith('#wikilink:')) {
          const targetSlug = decodeURIComponent(href.slice('#wikilink:'.length))
          const exists = pageSet.has(targetSlug)
          return (
            <button
              type="button"
              onClick={() => loadSlug(targetSlug)}
              title={exists ? `跳转到词条：${targetSlug}` : `词条尚未创建：${targetSlug}`}
              className={
                exists
                  ? 'mx-0.5 inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-medium text-violet-700 underline decoration-violet-300 underline-offset-4 transition-colors hover:bg-violet-50 hover:text-violet-900'
                  : 'mx-0.5 inline-flex items-center rounded px-1 py-0.5 text-slate-400 underline decoration-dashed decoration-slate-300 underline-offset-4 hover:bg-slate-100 hover:text-slate-600'
              }
            >
              {children}
            </button>
          )
        }
        return (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-violet-600 underline underline-offset-4 hover:text-violet-800"
            {...props}
          >
            {children}
          </a>
        )
      },
      h1: ({ children, ...props }: any) => (
        <h1 className="mb-4 border-b border-slate-200 pb-2 text-2xl font-bold tracking-tight text-slate-900" {...props}>
          {children}
        </h1>
      ),
      h2: ({ children, ...props }: any) => (
        <h2 className="mt-6 mb-3 flex items-center gap-2 border-b border-slate-100 pb-1.5 text-lg font-semibold text-slate-800" {...props}>
          <span className="h-4 w-1 rounded-full bg-violet-500" />
          <span>{children}</span>
        </h2>
      ),
      h3: ({ children, ...props }: any) => (
        <h3 className="mt-4 mb-2 text-base font-semibold text-slate-800" {...props}>
          {children}
        </h3>
      ),
      p: ({ children, ...props }: any) => (
        <p className="my-2.5 leading-7 text-slate-700" {...props}>
          {children}
        </p>
      ),
      ul: ({ children, ...props }: any) => (
        <ul className="my-3 ml-5 list-disc space-y-1.5 text-slate-700" {...props}>
          {children}
        </ul>
      ),
      ol: ({ children, ...props }: any) => (
        <ol className="my-3 ml-5 list-decimal space-y-1.5 text-slate-700" {...props}>
          {children}
        </ol>
      ),
      blockquote: ({ children, ...props }: any) => (
        <blockquote
          className="my-3 rounded-r-md border-l-4 border-violet-400 bg-violet-50/60 px-4 py-2 text-sm text-slate-700"
          {...props}
        >
          {children}
        </blockquote>
      ),
      code: ({ inline, children, ...props }: any) =>
        inline ? (
          <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-violet-700" {...props}>
            {children}
          </code>
        ) : (
          <pre className="my-3 overflow-x-auto rounded-lg border border-slate-200 bg-slate-900 p-3 font-mono text-xs leading-6 text-slate-100">
            <code {...props}>{children}</code>
          </pre>
        ),
      table: ({ children, ...props }: any) => (
        <div className="my-4 overflow-x-auto rounded-lg border border-slate-200">
          <table className="w-full border-collapse text-sm" {...props}>
            {children}
          </table>
        </div>
      ),
      th: ({ children, ...props }: any) => (
        <th className="border-b border-slate-200 bg-slate-50 px-3 py-2 text-left font-semibold text-slate-700" {...props}>
          {children}
        </th>
      ),
      td: ({ children, ...props }: any) => (
        <td className="border-b border-slate-100 px-3 py-2 text-slate-700" {...props}>
          {children}
        </td>
      ),
    }),
    [pageSet],
  )

  return (
    <div className="flex h-full w-full overflow-hidden bg-slate-50 text-slate-800">
      {/* 左侧 Obsidian 风格文件树侧边栏 */}
      {sidebarOpen && (
        <aside className="flex w-60 shrink-0 flex-col border-r border-slate-200 bg-[#f6f7f9]">
          <div className="border-b border-slate-200 p-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                value={searchText}
                onChange={e => setSearchText(e.target.value)}
                placeholder="搜索 Wiki 词条..."
                className="w-full rounded-md border border-slate-200 bg-white py-1.5 pr-2 pl-8 text-xs text-slate-700 outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-100"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 text-xs">
            {/* 核心视图入口 */}
            <div className="mb-3 space-y-0.5">
              <button
                type="button"
                onClick={() => openView('index')}
                className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors ${
                  activeView.kind === 'index'
                    ? 'bg-violet-100 font-semibold text-violet-800'
                    : 'text-slate-700 hover:bg-slate-200/70'
                }`}
              >
                <BookOpen className="h-3.5 w-3.5 shrink-0 text-violet-600" />
                <span className="truncate">总目录 (index.md)</span>
              </button>

              <button
                type="button"
                onClick={() => openView('log')}
                className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors ${
                  activeView.kind === 'log'
                    ? 'bg-violet-100 font-semibold text-violet-800'
                    : 'text-slate-700 hover:bg-slate-200/70'
                }`}
              >
                <History className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                <span className="truncate">演进日志 (log.md)</span>
              </button>

              <button
                type="button"
                onClick={() => openView('mindmap')}
                className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors ${
                  activeView.kind === 'mindmap'
                    ? 'bg-violet-100 font-semibold text-violet-800'
                    : 'text-slate-700 hover:bg-slate-200/70'
                }`}
              >
                <Network className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                <span className="truncate">知识图谱导图</span>
              </button>
            </div>

            {/* pages 文件夹 */}
            <div className="mb-2">
              <button
                type="button"
                onClick={() => setPagesExpanded(v => !v)}
                className="flex w-full items-center gap-1 rounded px-1.5 py-1 font-semibold text-slate-500 hover:bg-slate-200/60"
              >
                {pagesExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <FolderOpen className="h-3.5 w-3.5 text-amber-500" />
                <span>pages</span>
                <span className="ml-auto rounded-full bg-slate-200 px-1.5 py-0.2 text-[10px] text-slate-600">
                  {filteredPages.length}
                </span>
              </button>
              {pagesExpanded && (
                <div className="mt-0.5 space-y-0.5 pl-3">
                  {filteredPages.length === 0 ? (
                    <div className="px-2 py-1 text-slate-400">暂无词条</div>
                  ) : (
                    filteredPages.map(slug => {
                      const active = activeView.kind === 'page' && activeView.slug === slug
                      return (
                        <button
                          key={slug}
                          type="button"
                          onClick={() => loadSlug(slug)}
                          title={slug}
                          className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left transition-colors ${
                            active
                              ? 'bg-violet-100 font-medium text-violet-800'
                              : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
                          }`}
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                          <span className="truncate">{slug}</span>
                        </button>
                      )
                    })
                  )}
                </div>
              )}
            </div>

            {/* raw 原始课件文件夹 */}
            <div>
              <button
                type="button"
                onClick={() => setRawExpanded(v => !v)}
                className="flex w-full items-center gap-1 rounded px-1.5 py-1 font-semibold text-slate-500 hover:bg-slate-200/60"
              >
                {rawExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <FolderOpen className="h-3.5 w-3.5 text-emerald-500" />
                <span>raw 原始课件</span>
                <span className="ml-auto rounded-full bg-slate-200 px-1.5 py-0.2 text-[10px] text-slate-600">
                  {overview.raw_files.length}
                </span>
              </button>
              {rawExpanded && (
                <div className="mt-0.5 space-y-0.5 pl-3">
                  {overview.raw_files.length === 0 ? (
                    <div className="px-2 py-1 text-slate-400">未上传课件</div>
                  ) : (
                    overview.raw_files.map(name => {
                      const active = activeView.kind === 'raw' && activeView.filename === name
                      return (
                        <button
                          key={name}
                          type="button"
                          onClick={() => openRawFile(name)}
                          title={name}
                          className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left transition-colors ${
                            active
                              ? 'bg-emerald-100 font-medium text-emerald-800'
                              : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
                          }`}
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                          <span className="truncate">{name}</span>
                        </button>
                      )
                    })
                  )}
                </div>
              )}
            </div>
          </div>
        </aside>
      )}

      {/* 右侧主阅读区 */}
      <div className="flex min-w-0 flex-1 flex-col bg-white">
        {/* 顶部 Obsidian 风格面包屑 + 工具栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-3 py-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSidebarOpen(v => !v)}
              title={sidebarOpen ? '收起目录树' : '展开目录树'}
              className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
            >
              {sidebarOpen ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeftOpen className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={() => navigateHistory(-1)}
              disabled={historyIdx <= 0}
              title="后退"
              className="rounded p-1 text-slate-500 hover:bg-slate-100 disabled:opacity-30"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => navigateHistory(1)}
              disabled={historyIdx >= historyStack.length - 1}
              title="前进"
              className="rounded p-1 text-slate-500 hover:bg-slate-100 disabled:opacity-30"
            >
              <ArrowRight className="h-4 w-4" />
            </button>
            <span className="ml-1 truncate rounded bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-600">
              {breadcrumbText}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <button
              type="button"
              onClick={() => fetchOverview()}
              title="刷新目录"
              className="flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-slate-600 hover:bg-slate-100"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>刷新</span>
            </button>

            <label className="flex cursor-pointer items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white shadow-xs transition-colors hover:bg-emerald-700">
              <Upload className="h-3.5 w-3.5" />
              <span>上传 PDF/PPTX</span>
              <input
                type="file"
                multiple
                accept=".pptx,.pdf,.md,.txt"
                className="hidden"
                onChange={e => uploadDocs(e.target.files)}
              />
            </label>

            <button
              type="button"
              onClick={ingestCurrentVideoNote}
              disabled={busy || !noteContext}
              className="flex items-center gap-1 rounded-md bg-violet-600 px-2.5 py-1 font-medium text-white shadow-xs transition-colors hover:bg-violet-700 disabled:opacity-40"
            >
              <FilePlus2 className="h-3.5 w-3.5" />
              <span>并入当前视频</span>
            </button>

            <button
              type="button"
              onClick={runLint}
              disabled={busy}
              className="flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 font-medium text-amber-800 transition-colors hover:bg-amber-100 disabled:opacity-40"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>Lint 自检</span>
            </button>
          </div>
        </div>

        {/* 内容区：Markmap 图谱 / PDF 内嵌阅读器 / Obsidian Markdown 阅读视图 */}
        {activeView.kind === 'mindmap' ? (
          <div className="flex-1 overflow-hidden bg-white">
            <MarkmapEditor
              value={overview.mindmap_md || '# 课程自演进 Wiki'}
              onChange={() => {}}
              height="100%"
              title="课程自演进 Wiki 知识图谱"
            />
          </div>
        ) : activeView.kind === 'raw' && activeView.filename.toLowerCase().endsWith('.pdf') ? (
          <div className="flex flex-1 flex-col overflow-hidden bg-slate-100">
            <div className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-1.5 text-xs text-slate-600">
              <span className="truncate font-medium">{activeView.filename}</span>
              <div className="flex items-center gap-2">
                <a
                  href={`/api/ext/wiki/raw/${encodeURIComponent(activeView.filename)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-slate-700 hover:bg-slate-100"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>新标签页打开</span>
                </a>
                <a
                  href={`/api/ext/wiki/raw/${encodeURIComponent(activeView.filename)}`}
                  download={activeView.filename}
                  className="flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-slate-700 hover:bg-slate-100"
                >
                  <Download className="h-3 w-3" />
                  <span>下载</span>
                </a>
              </div>
            </div>
            <iframe
              src={`/api/ext/wiki/raw/${encodeURIComponent(activeView.filename)}`}
              title={activeView.filename}
              className="h-full w-full flex-1 border-0"
            />
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto px-8 py-6">
            <div className="mx-auto max-w-3xl">
              {loadingPage ? (
                <div className="py-12 text-center text-sm text-slate-400">正在加载词条...</div>
              ) : (
                <>
                  <article className="text-sm">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
                      {renderedMd}
                    </ReactMarkdown>
                  </article>

                  {/* 底部关联词条栏（类似 Obsidian Outgoing Links） */}
                  {outgoingLinks.length > 0 && activeView.kind !== 'index' && (
                    <div className="mt-8 border-t border-slate-200 pt-4">
                      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-500">
                        <Link2 className="h-3.5 w-3.5 text-violet-500" />
                        <span>关联双链词条 ({outgoingLinks.length})</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {outgoingLinks.map(slug => {
                          const exists = pageSet.has(slug)
                          return (
                            <button
                              key={slug}
                              type="button"
                              onClick={() => loadSlug(slug)}
                              className={
                                exists
                                  ? 'rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 text-xs font-medium text-violet-700 hover:bg-violet-100'
                                  : 'rounded-full border border-dashed border-slate-300 bg-slate-50 px-2.5 py-0.5 text-xs text-slate-400 hover:bg-slate-100'
                              }
                            >
                              [[{slug}]]
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* 底部 Wiki 提问栏 */}
        <div className="border-t border-slate-200 bg-slate-50/80 px-4 py-2.5">
          <div className="mx-auto flex max-w-3xl items-center gap-2">
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && askWiki()}
              placeholder="基于课程 LLM Wiki 与当前视频笔记提问（Enter 发送，回答中的 [[词条]] 可直接点击跳转）..."
              className="flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-100"
            />
            <button
              type="button"
              onClick={askWiki}
              disabled={busy || !query.trim()}
              className="flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-sm font-medium text-white shadow-xs transition-colors hover:bg-violet-700 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" />
              <span>{busy ? '思考中...' : '提问'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

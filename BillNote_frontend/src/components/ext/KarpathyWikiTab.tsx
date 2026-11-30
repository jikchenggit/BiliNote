import React, { useEffect, useState } from 'react'

interface KarpathyWikiTabProps {
  providerId?: string
  modelName?: string
}

export const KarpathyWikiTab: React.FC<KarpathyWikiTabProps> = ({
  providerId,
  modelName,
}) => {
  const [overview, setOverview] = useState<{
    index: string
    log: string
    pages: string[]
    raw_files: string[]
  }>({ index: '', log: '', pages: [], raw_files: [] })
  const [displayMd, setDisplayMd] = useState('加载中...')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = async (view: 'index' | 'log' = 'index') => {
    try {
      const res = await fetch('/api/ext/wiki/overview')
      const r = await res.json()
      if (!res.ok) {
        setDisplayMd(`加载失败：${r.detail || res.statusText}`)
        return
      }
      setOverview(r)
      setDisplayMd(view === 'log' ? r.log : r.index)
    } catch (e) {
      setDisplayMd(`无法连接后端 Wiki 服务：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  useEffect(() => {
    refresh('index')
  }, [])

  const openSlug = async (slug: string) => {
    if (!slug) return
    const res = await fetch(`/api/ext/wiki/page/${encodeURIComponent(slug)}`)
    const d = await res.json()
    setDisplayMd(
      res.ok
        ? `# ${d.slug}\n\n${d.content}`
        : `词条 [[${slug}]] 尚未生成，请点「Lint 自检」自动补全。`,
    )
  }

  const uploadDocs = async (files: FileList | null) => {
    if (!files?.length) return
    const fd = new FormData()
    Array.from(files).forEach(f => fd.append('files', f))
    if (providerId) fd.append('provider_id', providerId)
    if (modelName) fd.append('model_name', modelName)
    setBusy(true)
    try {
      const res = await fetch('/api/ext/wiki/ingest', { method: 'POST', body: fd })
      const d = await res.json()
      if (!res.ok) {
        alert(`上传失败：${d.detail || res.statusText}`)
        return
      }
      alert('课件已归档至 raw/，后台正在编译 Wiki 词条，稍后点总目录刷新查看。')
    } finally {
      setBusy(false)
    }
  }

  const askWiki = async () => {
    if (!query.trim()) return
    setBusy(true)
    const q = query
    setQuery('')
    try {
      const res = await fetch('/api/ext/wiki/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: q,
          provider_id: providerId,
          model_name: modelName,
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        setDisplayMd(`提问失败：${d.detail || res.statusText}`)
        return
      }
      setDisplayMd(
        `[命中词条: ${(d.cited || []).map((s: string) => `[[${s}]]`).join(' ')}]\n\n${d.answer}`,
      )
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
      await refresh('log')
      alert(`Lint 一致性巡检完成，更新词条 ${d.updated?.length || 0} 个`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full flex-col gap-2 p-2 text-sm">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => refresh('index')}
          className="rounded bg-slate-800 px-2 py-1 text-white hover:bg-slate-700"
        >
          总目录
        </button>
        <button
          type="button"
          onClick={() => refresh('log')}
          className="rounded bg-slate-800 px-2 py-1 text-white hover:bg-slate-700"
        >
          演进日志
        </button>
        <select
          onChange={e => openSlug(e.target.value)}
          className="flex-1 rounded bg-slate-800 px-2 py-1 text-white"
        >
          <option value="">词条 ({overview.pages.length})...</option>
          {overview.pages.map(p => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <label className="cursor-pointer rounded bg-emerald-600 px-2 py-1 font-bold text-white hover:bg-emerald-700">
          上传课件(Ingest)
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
          onClick={runLint}
          disabled={busy}
          className="rounded bg-amber-600 px-2 py-1 font-bold text-white hover:bg-amber-700 disabled:opacity-50"
        >
          Lint 自检
        </button>
      </div>
      <pre className="flex-1 overflow-auto whitespace-pre-wrap rounded border border-slate-800 bg-slate-950 p-3 text-slate-200">
        {displayMd}
      </pre>
      <div className="flex gap-1.5">
        <input
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && askWiki()}
          placeholder="跨章节向演进 Wiki 提问..."
          className="flex-1 rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-white"
        />
        <button
          type="button"
          onClick={askWiki}
          disabled={busy}
          className="rounded bg-blue-600 px-3 py-1.5 font-bold text-white hover:bg-blue-700 disabled:opacity-50"
        >
          提问
        </button>
      </div>
    </div>
  )
}


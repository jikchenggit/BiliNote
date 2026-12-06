import React, { useEffect, useMemo, useState } from 'react'
import toast from 'react-hot-toast'
import { Gavel, Link2, Loader2, Pencil, X } from 'lucide-react'
import { useAuthStore } from '@/store/authStore'

/**
 * 矛盾记录人工裁定面板（仅管理员，由 KarpathyWikiTab 在矛盾页正文下方渲染）。
 *
 * 后端语义见 wiki/contradiction.py：
 * - record  ：裁定结论写入「## 解决建议」+ 矛盾页标 reviewed，保留留档；
 * - resolve ：在 record 基础上删除矛盾页并清理全库 frontmatter/正文引用；
 * - page_edits：可选同步修正涉及词条正文（一律标 reviewed 防 LLM 覆盖）。
 */

interface Props {
  courseName: string
  /** 矛盾页相对路径（contradictions/xxx） */
  pageRel: string
  /** 当前矛盾页正文（用于解析「涉及词条」双链） */
  content: string
  onOpenPage: (slug: string) => void
  onResolved: (action: 'record' | 'resolve') => void
}

/** 允许在此修正正文的词条目录（与后端 EDITABLE_FOLDERS 一致） */
const EDITABLE_FOLDERS = ['entities/', 'concepts/', 'sources/', 'pages/']

function getAuthHeaders(): Record<string, string> {
  return useAuthStore.getState().getAuthHeaders()
}

/** 从「## 涉及词条」小节提取双链目标（冲突词条 + 来源课件） */
function parseInvolvedLinks(content: string): string[] {
  const lines = (content || '').split('\n')
  const start = lines.findIndex(l => /^##\s+涉及词条\s*$/.test(l.trim()))
  if (start < 0) return []
  const section: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i].trim())) break
    section.push(lines[i])
  }
  const links: string[] = []
  const re = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]+)?\]\]/g
  let hit: RegExpExecArray | null
  while ((hit = re.exec(section.join('\n')))) {
    const target = hit[1].trim()
    if (target && !links.includes(target)) links.push(target)
  }
  return links
}

export const ContradictionResolvePanel: React.FC<Props> = ({
  courseName,
  pageRel,
  content,
  onOpenPage,
  onResolved,
}) => {
  const [resolution, setResolution] = useState('')
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [expandedEdit, setExpandedEdit] = useState<string | null>(null)
  const [loadingEdit, setLoadingEdit] = useState('')
  const [submitting, setSubmitting] = useState(false)

  // 切换到另一条矛盾记录时清空草稿，避免串页
  useEffect(() => {
    setResolution('')
    setEdits({})
    setExpandedEdit(null)
  }, [pageRel])

  const involvedLinks = useMemo(() => parseInvolvedLinks(content), [content])

  const loadEditDraft = async (path: string) => {
    if (edits[path] !== undefined) {
      setExpandedEdit(prev => (prev === path ? null : path))
      return
    }
    setLoadingEdit(path)
    try {
      const res = await fetch(
        `/api/ext/wiki/page?path=${encodeURIComponent(path)}&course=${encodeURIComponent(courseName)}`,
      )
      const d = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(d?.detail || `无法读取词条 ${path}`)
        return
      }
      setEdits(prev => ({ ...prev, [path]: String(d.content || '') }))
      setExpandedEdit(path)
    } catch {
      toast.error('读取词条失败，请检查网络')
    } finally {
      setLoadingEdit('')
    }
  }

  const submit = async (action: 'record' | 'resolve') => {
    if (!resolution.trim()) {
      toast.error('请先填写裁定结论')
      return
    }
    if (
      action === 'resolve' &&
      !window.confirm(
        '「裁定并消解」会删除该矛盾记录页，并清理所有词条里指向它的引用（正文修正仍会保留）。确定继续吗？',
      )
    ) {
      return
    }
    setSubmitting(true)
    try {
      const res = await fetch('/api/ext/wiki/contradiction/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          course: courseName,
          page: pageRel,
          resolution,
          action,
          page_edits: Object.entries(edits).map(([path, body]) => ({ path, body })),
        }),
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(d?.detail || `裁定失败（HTTP ${res.status}）`)
        return
      }
      toast.success(
        action === 'resolve'
          ? `已裁定并消解，清理引用 ${d.cleaned?.length || 0} 篇`
          : '裁定已留档（矛盾页标记为已审阅）',
      )
      onResolved(action)
    } catch {
      toast.error('裁定提交失败，请检查网络')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="mt-6 rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50/60 dark:bg-amber-500/10 p-3 text-xs">
      <div className="mb-2 flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-300">
        <Gavel className="h-3.5 w-3.5" />
        <span>矛盾人工裁定（管理员）</span>
        <span className="font-normal text-amber-700/70 dark:text-amber-400">
          对照涉及词条与来源课件原文后填写结论；裁定过的页面标 reviewed，后续摄入 LLM 只追加不覆盖
        </span>
      </div>

      {involvedLinks.length > 0 && (
        <div className="mb-2">
          <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-slate-500 dark:text-muted-foreground">
            <Link2 className="h-3 w-3 text-violet-500" />
            涉及词条（点击跳转核对，铅笔图标可修正正文）
          </div>
          <div className="flex flex-wrap gap-1.5">
            {involvedLinks.map(target => {
              const editable = EDITABLE_FOLDERS.some(f => target.startsWith(f))
              const hasDraft = edits[target] !== undefined
              return (
                <span
                  key={target}
                  className="inline-flex items-center gap-1 rounded-full border border-violet-200 dark:border-violet-500/30 bg-white dark:bg-card px-2 py-0.5"
                >
                  <button
                    type="button"
                    onClick={() => onOpenPage(target)}
                    className="font-medium text-violet-700 dark:text-violet-400 hover:underline"
                  >
                    [[{target}]]
                  </button>
                  {editable && (
                    <button
                      type="button"
                      onClick={() => loadEditDraft(target)}
                      title={hasDraft ? '展开/收起正文修正草稿' : '读取正文并修正（保存时标 reviewed）'}
                      className={`rounded p-0.5 hover:bg-violet-100 dark:hover:bg-violet-500/10 ${hasDraft ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400 dark:text-muted-foreground'}`}
                    >
                      {loadingEdit === target ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Pencil className="h-3 w-3" />
                      )}
                    </button>
                  )}
                  {hasDraft && (
                    <button
                      type="button"
                      onClick={() => {
                        setEdits(prev => {
                          const next = { ...prev }
                          delete next[target]
                          return next
                        })
                        if (expandedEdit === target) setExpandedEdit(null)
                      }}
                      title="移除该词条的修正草稿"
                      className="rounded p-0.5 text-slate-400 dark:text-muted-foreground hover:bg-rose-100 dark:hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </span>
              )
            })}
          </div>
        </div>
      )}

      {expandedEdit && edits[expandedEdit] !== undefined && (
        <div className="mb-2 rounded border border-violet-200 dark:border-violet-500/30 bg-white dark:bg-card p-2">
          <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-violet-700 dark:text-violet-400">
            <span>修正正文：{expandedEdit}（保存后标 reviewed: true）</span>
            <button
              type="button"
              onClick={() => setExpandedEdit(null)}
              className="text-slate-400 dark:text-muted-foreground hover:text-slate-600 dark:hover:text-muted-foreground"
            >
              收起
            </button>
          </div>
          <textarea
            value={edits[expandedEdit]}
            onChange={e => setEdits(prev => ({ ...prev, [expandedEdit]: e.target.value }))}
            rows={10}
            className="w-full resize-y rounded border border-slate-200 dark:border-border p-2 font-mono text-[11px] leading-5 text-slate-800 dark:text-foreground outline-none focus:border-violet-400"
          />
        </div>
      )}

      <textarea
        value={resolution}
        onChange={e => setResolution(e.target.value)}
        rows={3}
        placeholder="填写裁定结论：哪方正确、依据哪份课件/章节，或说明两者语境不同并不冲突…"
        className="mb-2 w-full resize-y rounded border border-amber-200 dark:border-amber-500/30 bg-white dark:bg-card p-2 text-xs leading-5 text-slate-800 dark:text-foreground outline-none focus:border-amber-400"
      />

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => submit('record')}
          disabled={submitting || !resolution.trim()}
          className="flex items-center gap-1 rounded border border-violet-300 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 px-2.5 py-1 font-medium text-violet-700 dark:text-violet-400 hover:bg-violet-100 dark:hover:bg-violet-500/10 disabled:opacity-40"
        >
          {submitting ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          记录裁定（留档）
        </button>
        <button
          type="button"
          onClick={() => submit('resolve')}
          disabled={submitting || !resolution.trim()}
          title="删除矛盾页并清理全部引用，词条正文修正仍保留"
          className="rounded border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 px-2.5 py-1 font-medium text-rose-700 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-500/10 disabled:opacity-40"
        >
          裁定并消解（删页清引用）
        </button>
        <span className="text-[11px] text-slate-400 dark:text-muted-foreground">
          {Object.keys(edits).length > 0
            ? `将同步修正 ${Object.keys(edits).length} 篇词条正文`
            : '留档后 Lint 仍会提示存在历史矛盾记录，属正常'}
        </span>
      </div>
    </div>
  )
}
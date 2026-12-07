import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Search,
  BookOpen,
  FileText,
  Video,
  Layers,
  X,
  CornerDownLeft,
  Loader2,
} from 'lucide-react'
import {
  searchCrossModal,
  type CrossModalSearchItem,
  type SearchItemType,
} from '@/services/learning'

interface GlobalSearchModalProps {
  open: boolean
  course?: string
  onClose: () => void
  onSelectItem: (item: CrossModalSearchItem) => void
}

const TYPE_FILTERS: Array<{ key: 'all' | SearchItemType; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'wiki', label: 'Wiki 词条' },
  { key: 'note', label: '章节笔记' },
  { key: 'transcript', label: '视频逐字稿' },
  { key: 'flashcard', label: '记忆卡片' },
]

function TypeIcon({ type }: { type: SearchItemType }) {
  if (type === 'wiki') return <BookOpen className="h-4 w-4 text-violet-500" />
  if (type === 'note') return <FileText className="h-4 w-4 text-blue-500" />
  if (type === 'transcript') return <Video className="h-4 w-4 text-emerald-500" />
  return <Layers className="h-4 w-4 text-amber-500" />
}

export function GlobalSearchModal({
  open,
  course = 'kcsm',
  onClose,
  onSelectItem,
}: GlobalSearchModalProps) {
  const [query, setQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState<'all' | SearchItemType>('all')
  const [items, setItems] = useState<CrossModalSearchItem[]>([])
  const [loading, setLoading] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setActiveIndex(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    } else {
      setQuery('')
      setItems([])
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const trimmed = query.trim()
    if (!trimmed) {
      setItems([])
      setLoading(false)
      return
    }
    setLoading(true)
    const timer = window.setTimeout(() => {
      searchCrossModal(trimmed, course, 30)
        .then(res => {
          setItems(res.items || [])
          setActiveIndex(0)
        })
        .catch(() => setItems([]))
        .finally(() => setLoading(false))
    }, 200)
    return () => window.clearTimeout(timer)
  }, [open, query, course])

  const filtered = useMemo(
    () => (typeFilter === 'all' ? items : items.filter(it => it.type === typeFilter)),
    [items, typeFilter],
  )

  useEffect(() => {
    if (activeIndex >= filtered.length) {
      setActiveIndex(Math.max(0, filtered.length - 1))
    }
  }, [filtered.length, activeIndex])

  if (!open) return null

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex(i => (filtered.length > 0 ? (i + 1) % filtered.length : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex(i => (filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0))
    } else if (e.key === 'Enter' && filtered[activeIndex]) {
      e.preventDefault()
      onSelectItem(filtered[activeIndex])
      onClose()
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-black/50 pt-[12vh] backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl overflow-hidden rounded-2xl border border-border bg-card shadow-2xl"
        onClick={e => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {/* 搜索框 */}
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
          {loading ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
          ) : (
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索 Wiki 词条、章节笔记、视频逐字稿（直达时间戳）或记忆卡片…"
            className="flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            ESC
          </kbd>
        </div>

        {/* 类型过滤胶囊 */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/30 px-4 py-2">
          {TYPE_FILTERS.map(f => (
            <button
              key={f.key}
              type="button"
              onClick={() => setTypeFilter(f.key)}
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                typeFilter === f.key
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-card text-muted-foreground hover:text-foreground'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {/* 结果列表 */}
        <div className="max-h-[52vh] overflow-y-auto p-2">
          {!query.trim() ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              输入关键词即可跨模态检索知识库、笔记正文、视频逐字稿与记忆卡片
            </div>
          ) : filtered.length === 0 && !loading ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              未找到与「{query.trim()}」匹配的内容
            </div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === activeIndex
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    onSelectItem(item)
                    onClose()
                  }}
                  className={`flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                    active ? 'bg-primary/10 text-foreground' : 'hover:bg-accent/60'
                  }`}
                >
                  <div className="mt-0.5 shrink-0">
                    <TypeIcon type={item.type} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-foreground">
                        {item.title}
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {item.subtitle}
                      </span>
                    </div>
                    {item.snippet && (
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                        {item.snippet}
                      </p>
                    )}
                  </div>
                  {active && (
                    <CornerDownLeft className="mt-1 h-3.5 w-3.5 shrink-0 text-primary" />
                  )}
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}

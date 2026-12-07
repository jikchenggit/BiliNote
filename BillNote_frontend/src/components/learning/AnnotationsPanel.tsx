import { useCallback, useEffect, useState } from 'react'
import { Bookmark, Highlighter, Layers, Trash2, Play } from 'lucide-react'
import toast from 'react-hot-toast'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  convertAnnotationToFlashcard,
  deleteAnnotation,
  fetchAnnotations,
  type StudyAnnotationItem,
} from '@/services/learning'

interface AnnotationsPanelProps {
  onJumpVideo?: (taskId: string, sec: number) => void
}

function formatSec(sec?: number | null): string {
  if (sec === null || sec === undefined) return ''
  const total = Math.max(0, Math.floor(sec))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function AnnotationsPanel({ onJumpVideo }: AnnotationsPanelProps) {
  const [kindFilter, setKindFilter] = useState<'all' | 'bookmark' | 'highlight'>('all')
  const [items, setItems] = useState<StudyAnnotationItem[]>([])
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetchAnnotations(
        kindFilter === 'all' ? undefined : { kind: kindFilter },
      )
      setItems(res.items || [])
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '加载书签与批注失败')
    } finally {
      setLoading(false)
    }
  }, [kindFilter])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="mx-auto flex h-full max-w-4xl flex-col p-5">
      <div className="mb-4 flex items-center justify-between">
        <div className="flex items-center gap-1 rounded-lg border border-border bg-card p-0.5 text-xs">
          {(
            [
              { key: 'all', label: '全部' },
              { key: 'bookmark', label: '视频书签' },
              { key: 'highlight', label: '划词批注' },
            ] as const
          ).map(tab => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setKindFilter(tab.key)}
              className={`rounded-md px-3 py-1 font-medium transition-colors ${
                kindFilter === tab.key
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-muted-foreground">共 {items.length} 条记录</span>
      </div>

      <ScrollArea className="flex-1 [&>div>div]:!block">
        <div className="space-y-3">
          {loading ? (
            <div className="py-12 text-center text-xs text-muted-foreground">加载中…</div>
          ) : items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border py-12 text-center text-xs text-muted-foreground">
              暂无书签或批注。看视频时可点击「打书签」，阅读笔记时选中任意文字即可高亮批注。
            </div>
          ) : (
            items.map(it => (
              <div
                key={it.id}
                className="space-y-2 rounded-xl border border-border bg-card p-4 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {it.kind === 'bookmark' ? (
                      <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-2 py-0.5 font-medium text-amber-700 dark:text-amber-300">
                        <Bookmark className="h-3 w-3" />
                        视频书签 {formatSec(it.timestamp_sec)}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded bg-violet-500/15 px-2 py-0.5 font-medium text-violet-700 dark:text-violet-300">
                        <Highlighter className="h-3 w-3" />
                        划词批注
                      </span>
                    )}
                    <span className="text-[11px] text-muted-foreground">{it.course}</span>
                  </div>
                  <span className="text-[11px] text-muted-foreground">
                    {it.created_at ? new Date(it.created_at).toLocaleString() : ''}
                  </span>
                </div>

                {it.quote && (
                  <blockquote className="border-l-2 border-primary/40 pl-2.5 text-muted-foreground italic">
                    “{it.quote}”
                  </blockquote>
                )}
                {it.note && <div className="font-medium text-foreground">{it.note}</div>}

                <div className="flex items-center justify-end gap-2 pt-1">
                  {it.kind === 'bookmark' &&
                    it.task_id &&
                    it.timestamp_sec !== null &&
                    it.timestamp_sec !== undefined && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 text-[11px]"
                        onClick={() => onJumpVideo?.(it.task_id!, it.timestamp_sec!)}
                      >
                        <Play className="h-3 w-3" />
                        <span>直达时间点</span>
                      </Button>
                    )}
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1 text-[11px]"
                    onClick={async () => {
                      try {
                        await convertAnnotationToFlashcard(it.id)
                        toast.success('已转为 FSRS 记忆卡片')
                        window.dispatchEvent(new CustomEvent('knote-flashcards-updated'))
                      } catch (e) {
                        toast.error(e instanceof Error ? e.message : '转换失败')
                      }
                    }}
                  >
                    <Layers className="h-3 w-3" />
                    <span>转记忆卡片</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-muted-foreground hover:text-rose-600"
                    onClick={async () => {
                      await deleteAnnotation(it.id)
                      setItems(prev => prev.filter(x => x.id !== it.id))
                      toast.success('已删除')
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>
      </ScrollArea>
    </div>
  )
}

import { useCallback, useEffect, useState } from 'react'
import {
  X,
  GraduationCap,
  Layers,
  BookX,
  Sparkles,
  Plus,
  Trash2,
  RotateCw,
  CheckCircle2,
  Loader2,
  BarChart3,
  Swords,
  Network,
  Bookmark,
  Headphones,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { AnalyticsDashboard } from '@/components/learning/AnalyticsDashboard'
import { RoleplayPanel } from '@/components/learning/RoleplayPanel'
import { KnowledgeGraphView } from '@/components/learning/KnowledgeGraphView'
import { AnnotationsPanel } from '@/components/learning/AnnotationsPanel'
import { AudioOverviewPanel } from '@/components/learning/AudioOverviewPanel'
import {
  convertWrongToFlashcard,
  createFlashcard,
  deleteFlashcard,
  deleteWrongQuestion,
  fetchFlashcards,
  fetchWrongQuestions,
  generateFlashcards,
  reviewFlashcard,
  updateWrongMastered,
  type FlashcardItem,
  type WrongQuestionItem,
} from '@/services/learning'

export type LearningCenterTab =
  | 'analytics'
  | 'flashcards'
  | 'wrongbook'
  | 'roleplay'
  | 'graph'
  | 'annotations'
  | 'podcast'

interface LearningCenterPanelProps {
  open: boolean
  initialTab?: LearningCenterTab
  currentTaskId?: string
  currentCourse?: string
  currentChapterTitle?: string
  currentNoteContext?: string
  onOpenWikiPage?: (path: string, course?: string) => void
  onJumpVideo?: (taskId: string, sec: number) => void
  onClose: () => void
}

const RATING_OPTIONS: Array<{
  rating: 1 | 2 | 3 | 4
  label: string
  shortcut: string
  cls: string
}> = [
  {
    rating: 1,
    label: '重来',
    shortcut: '1',
    cls: 'border-rose-300 bg-rose-50 text-rose-700 hover:bg-rose-100 dark:border-rose-500/40 dark:bg-rose-500/15 dark:text-rose-300',
  },
  {
    rating: 2,
    label: '困难',
    shortcut: '2',
    cls: 'border-amber-300 bg-amber-50 text-amber-700 hover:bg-amber-100 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300',
  },
  {
    rating: 3,
    label: '良好',
    shortcut: '3',
    cls: 'border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-500/40 dark:bg-blue-500/15 dark:text-blue-300',
  },
  {
    rating: 4,
    label: '简单',
    shortcut: '4',
    cls: 'border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300',
  },
]

export function LearningCenterPanel({
  open,
  initialTab = 'flashcards',
  currentTaskId,
  currentCourse = 'kcsm',
  currentChapterTitle = '',
  currentNoteContext = '',
  onOpenWikiPage,
  onJumpVideo,
  onClose,
}: LearningCenterPanelProps) {
  const [tab, setTab] = useState<LearningCenterTab>(initialTab)
  const [cardMode, setCardMode] = useState<'review' | 'manage'>('review')
  const [cards, setCards] = useState<FlashcardItem[]>([])
  const [dueCount, setDueCount] = useState(0)
  const [totalCount, setTotalCount] = useState(0)
  const [flipped, setFlipped] = useState(false)
  const [loadingCards, setLoadingCards] = useState(false)
  const [generatingCards, setGeneratingCards] = useState(false)
  const [reviewing, setReviewing] = useState(false)

  // 手动新建卡片
  const [creating, setCreating] = useState(false)
  const [newFront, setNewFront] = useState('')
  const [newBack, setNewBack] = useState('')

  // 错题本
  const [wrongItems, setWrongItems] = useState<WrongQuestionItem[]>([])
  const [includeMastered, setIncludeMastered] = useState(false)
  const [loadingWrong, setLoadingWrong] = useState(false)

  useEffect(() => {
    if (open) setTab(initialTab)
  }, [open, initialTab])

  const loadCards = useCallback(async () => {
    setLoadingCards(true)
    try {
      const data = await fetchFlashcards({ due_only: cardMode === 'review' })
      setCards(data.items || [])
      setDueCount(data.due_count || 0)
      setTotalCount(data.total_count || 0)
      setFlipped(false)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '加载记忆卡片失败')
    } finally {
      setLoadingCards(false)
    }
  }, [cardMode])

  const loadWrong = useCallback(async () => {
    setLoadingWrong(true)
    try {
      const data = await fetchWrongQuestions({ include_mastered: includeMastered })
      setWrongItems(data.items || [])
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '加载错题本失败')
    } finally {
      setLoadingWrong(false)
    }
  }, [includeMastered])

  useEffect(() => {
    if (!open) return
    if (tab === 'flashcards') void loadCards()
    else if (tab === 'wrongbook') void loadWrong()
  }, [open, tab, loadCards, loadWrong])

  const activeCard = cardMode === 'review' ? cards[0] : undefined

  const handleReview = useCallback(
    async (rating: 1 | 2 | 3 | 4) => {
      if (!activeCard || reviewing) return
      setReviewing(true)
      try {
        const updated = await reviewFlashcard(activeCard.id, rating)
        toast.success(`已记录复习，下次间隔：${updated.next_interval || '稍后'}`)
        await loadCards()
        window.dispatchEvent(new CustomEvent('knote-flashcards-updated'))
      } catch (e) {
        toast.error(e instanceof Error ? e.message : '复习提交失败')
      } finally {
        setReviewing(false)
      }
    },
    [activeCard, reviewing, loadCards],
  )

  // Esc 关闭 / Space 翻转 / 1-4 评分（输入框内忽略）
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
        return
      }
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return
      }
      if (tab === 'flashcards' && cardMode === 'review' && activeCard) {
        if (e.code === 'Space') {
          e.preventDefault()
          setFlipped(v => !v)
        } else if (flipped && ['1', '2', '3', '4'].includes(e.key)) {
          e.preventDefault()
          void handleReview(Number(e.key) as 1 | 2 | 3 | 4)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, tab, cardMode, activeCard, flipped, handleReview])

  if (!open) return null

  const handleCreateCard = async () => {
    if (!newFront.trim() || !newBack.trim()) {
      toast.error('请填写正面问题与背面答案')
      return
    }
    try {
      await createFlashcard({
        front: newFront.trim(),
        back: newBack.trim(),
        course: currentCourse,
        task_id: currentTaskId,
      })
      setNewFront('')
      setNewBack('')
      setCreating(false)
      toast.success('记忆卡片已创建')
      await loadCards()
      window.dispatchEvent(new CustomEvent('knote-flashcards-updated'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '创建失败')
    }
  }

  const handleGenerateCards = async () => {
    setGeneratingCards(true)
    try {
      const res = await generateFlashcards({
        task_id: currentTaskId,
        course: currentCourse,
        note_context: currentNoteContext,
        count: 6,
      })
      toast.success(`已从当前章节提炼 ${res.created_count} 张记忆卡片`)
      await loadCards()
      window.dispatchEvent(new CustomEvent('knote-flashcards-updated'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'AI 生成卡片失败')
    } finally {
      setGeneratingCards(false)
    }
  }

  const handleDeleteCard = async (id: number) => {
    try {
      await deleteFlashcard(id)
      toast.success('已删除卡片')
      await loadCards()
      window.dispatchEvent(new CustomEvent('knote-flashcards-updated'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除失败')
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background">
      {/* 顶栏 */}
      <header className="flex h-13 shrink-0 items-center justify-between border-b border-border bg-card px-5">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <GraduationCap className="h-5 w-5 text-primary" />
            <span>学习中心</span>
          </div>
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-muted p-1 text-xs">
            <button
              type="button"
              onClick={() => setTab('analytics')}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === 'analytics'
                  ? 'bg-card text-primary shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <BarChart3 className="h-3.5 w-3.5" />
              <span>学情看板</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('flashcards')}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === 'flashcards'
                  ? 'bg-card text-primary shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              <span>FSRS 记忆卡片</span>
              {dueCount > 0 && (
                <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                  {dueCount} 待复习
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setTab('wrongbook')}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === 'wrongbook'
                  ? 'bg-card text-primary shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <BookX className="h-3.5 w-3.5" />
              <span>错题本</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('roleplay')}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === 'roleplay'
                  ? 'bg-card text-primary shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Swords className="h-3.5 w-3.5" />
              <span>AI 实战陪练</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('graph')}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === 'graph'
                  ? 'bg-card text-primary shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Network className="h-3.5 w-3.5" />
              <span>知识图谱</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('annotations')}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === 'annotations'
                  ? 'bg-card text-primary shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Bookmark className="h-3.5 w-3.5" />
              <span>书签与批注</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('podcast')}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === 'podcast'
                  ? 'bg-card text-primary shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Headphones className="h-3.5 w-3.5" />
              <span>AI 播客</span>
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title="关闭（Esc）"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      {/* 主体 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {tab === 'analytics' ? (
          <AnalyticsDashboard />
        ) : tab === 'roleplay' ? (
          <RoleplayPanel
            currentTaskId={currentTaskId}
            currentCourse={currentCourse}
            currentChapterTitle={currentChapterTitle}
            currentNoteContext={currentNoteContext}
          />
        ) : tab === 'graph' ? (
          <KnowledgeGraphView course={currentCourse} onOpenWikiPage={onOpenWikiPage} />
        ) : tab === 'annotations' ? (
          <AnnotationsPanel onJumpVideo={onJumpVideo} />
        ) : tab === 'podcast' ? (
          <AudioOverviewPanel
            currentTaskId={currentTaskId}
            currentCourse={currentCourse}
            currentChapterTitle={currentChapterTitle}
            currentNoteContext={currentNoteContext}
          />
        ) : tab === 'flashcards' ? (
          <div className="mx-auto flex h-full max-w-4xl flex-col p-5">
            {/* 工具条 */}
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <span className="rounded-md bg-muted px-2.5 py-1 text-muted-foreground">
                  今日待复习 <strong className="text-foreground">{dueCount}</strong> / 总计{' '}
                  <strong className="text-foreground">{totalCount}</strong> 张
                </span>
                <div className="flex rounded-md border border-border bg-card p-0.5">
                  <button
                    type="button"
                    onClick={() => setCardMode('review')}
                    className={`rounded px-2.5 py-1 font-medium ${
                      cardMode === 'review' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'
                    }`}
                  >
                    间隔复习队列
                  </button>
                  <button
                    type="button"
                    onClick={() => setCardMode('manage')}
                    className={`rounded px-2.5 py-1 font-medium ${
                      cardMode === 'manage' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'
                    }`}
                  >
                    全部卡片管理
                  </button>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  onClick={() => setCreating(v => !v)}
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>新建卡片</span>
                </Button>
                <Button
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  onClick={handleGenerateCards}
                  disabled={generatingCards || !currentTaskId}
                  title={currentTaskId ? '从当前章节笔记 AI 提炼记忆卡片' : '请先选择一个课程章节'}
                >
                  {generatingCards ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>从当前章节 AI 生成</span>
                </Button>
              </div>
            </div>

            {creating && (
              <div className="mb-4 space-y-2 rounded-xl border border-border bg-card p-4 shadow-sm">
                <div className="text-xs font-semibold text-foreground">新建 FSRS 记忆卡片</div>
                <textarea
                  value={newFront}
                  onChange={e => setNewFront(e.target.value)}
                  rows={2}
                  placeholder="正面：问题 / 概念名称"
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs"
                />
                <textarea
                  value={newBack}
                  onChange={e => setNewBack(e.target.value)}
                  rows={3}
                  placeholder="背面：关键答案 / 解释"
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs"
                />
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setCreating(false)} className="h-7 text-xs">
                    取消
                  </Button>
                  <Button size="sm" onClick={handleCreateCard} className="h-7 text-xs">
                    保存卡片
                  </Button>
                </div>
              </div>
            )}

            {loadingCards ? (
              <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                加载记忆卡片中…
              </div>
            ) : cardMode === 'review' ? (
              activeCard ? (
                <div className="flex flex-1 flex-col items-center justify-center">
                  <div
                    onClick={() => setFlipped(v => !v)}
                    className="flex min-h-[280px] w-full max-w-2xl cursor-pointer flex-col justify-between rounded-2xl border border-border bg-card p-6 shadow-md transition-all hover:border-primary/40"
                  >
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>
                        {activeCard.course} · 已复习 {activeCard.reps} 次
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <RotateCw className="h-3 w-3" />
                        点击或按 Space 翻转
                      </span>
                    </div>
                    <div className="my-6 whitespace-pre-wrap text-center text-base font-medium leading-relaxed text-foreground">
                      {activeCard.front}
                    </div>
                    {flipped ? (
                      <div className="border-t border-border pt-4 whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">
                        {activeCard.back}
                      </div>
                    ) : (
                      <div className="text-center text-xs text-muted-foreground/70">
                        先尝试主动回忆，再点击翻转核对答案
                      </div>
                    )}
                  </div>

                  {flipped && (
                    <div className="mt-5 grid w-full max-w-2xl grid-cols-4 gap-2.5">
                      {RATING_OPTIONS.map(opt => (
                        <button
                          key={opt.rating}
                          type="button"
                          disabled={reviewing}
                          onClick={() => void handleReview(opt.rating)}
                          className={`flex flex-col items-center rounded-xl border px-3 py-2.5 text-xs font-medium transition-colors ${opt.cls}`}
                        >
                          <span className="text-sm font-semibold">
                            {opt.shortcut}. {opt.label}
                          </span>
                          <span className="mt-0.5 text-[11px] opacity-80">
                            {activeCard.interval_preview?.[opt.rating] || ''}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-border text-center text-muted-foreground">
                  <CheckCircle2 className="mb-3 h-10 w-10 text-emerald-500" />
                  <p className="text-base font-semibold text-foreground">今日待复习卡片已全部完成！</p>
                  <p className="mt-1 text-xs">
                    你可以切换到「全部卡片管理」查看，或从当前章节一键 AI 生成新卡片。
                  </p>
                </div>
              )
            ) : (
              <ScrollArea className="flex-1 [&>div>div]:!block">
                <div className="grid gap-3 sm:grid-cols-2">
                  {cards.length === 0 ? (
                    <div className="col-span-2 py-12 text-center text-xs text-muted-foreground">
                      暂无记忆卡片
                    </div>
                  ) : (
                    cards.map(c => (
                      <div
                        key={c.id}
                        className="flex flex-col justify-between rounded-xl border border-border bg-card p-3.5 text-xs"
                      >
                        <div>
                          <div className="mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
                            <span>
                              {c.is_due ? (
                                <span className="rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">
                                  待复习
                                </span>
                              ) : (
                                `下次：${new Date(c.due_at).toLocaleDateString()}`
                              )}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleDeleteCard(c.id)}
                              className="rounded p-1 text-muted-foreground hover:bg-rose-50 hover:text-rose-600"
                              title="删除卡片"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          <div className="font-semibold text-foreground">{c.front}</div>
                          <div className="mt-1.5 line-clamp-3 text-muted-foreground">{c.back}</div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </ScrollArea>
            )}
          </div>
        ) : (
          <div className="mx-auto flex h-full max-w-4xl flex-col p-5">
            <div className="mb-4 flex items-center justify-between">
              <div className="text-xs text-muted-foreground">
                共 <strong className="text-foreground">{wrongItems.length}</strong> 条错题记录
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={includeMastered}
                  onChange={e => setIncludeMastered(e.target.checked)}
                  className="rounded border-border"
                />
                <span>显示已掌握</span>
              </label>
            </div>
            <ScrollArea className="flex-1 [&>div>div]:!block">
              <div className="space-y-3">
                {loadingWrong ? (
                  <div className="py-12 text-center text-xs text-muted-foreground">加载中…</div>
                ) : wrongItems.length === 0 ? (
                  <div className="py-12 text-center text-xs text-muted-foreground">暂无错题记录</div>
                ) : (
                  wrongItems.map(w => (
                    <div
                      key={w.id}
                      className="space-y-2 rounded-xl border border-border bg-card p-4 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="text-sm font-medium text-foreground">{w.stem}</div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <span className="rounded bg-rose-500/10 px-1.5 py-0.5 text-[10px] text-rose-600">
                            错 {w.wrong_count} 次
                          </span>
                          {w.mastered && (
                            <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-600">
                              已掌握
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-muted-foreground">
                        章节：{w.chapter_title || w.course} · 你的答案：
                        <span className="text-rose-600">{w.user_answer || '未作答'}</span> · 正确答案：
                        <span className="font-semibold text-emerald-600">{w.correct_answer}</span>
                      </div>
                      {w.explanation && (
                        <div className="rounded-lg bg-muted/60 px-3 py-2 text-muted-foreground">
                          解析：{w.explanation}
                        </div>
                      )}
                      <div className="flex items-center justify-end gap-2 pt-1">
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 gap-1 text-[11px]"
                          onClick={async () => {
                            try {
                              await convertWrongToFlashcard(w.id)
                              toast.success('已加入 FSRS 记忆卡片')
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
                          variant="secondary"
                          size="sm"
                          className="h-7 text-[11px]"
                          onClick={async () => {
                            await updateWrongMastered(w.id, !w.mastered)
                            await loadWrong()
                          }}
                        >
                          {w.mastered ? '取消掌握' : '标记已掌握'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-[11px] text-muted-foreground hover:text-rose-600"
                          onClick={async () => {
                            await deleteWrongQuestion(w.id)
                            await loadWrong()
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
        )}
      </div>
    </div>
  )
}

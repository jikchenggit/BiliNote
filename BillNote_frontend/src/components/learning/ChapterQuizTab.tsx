import { useEffect, useState } from 'react'
import {
  CheckCircle2,
  XCircle,
  Sparkles,
  History,
  BookX,
  Layers,
  Loader2,
  ClipboardCheck,
  RotateCcw,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  convertWrongToFlashcard,
  fetchQuizHistory,
  fetchWrongQuestions,
  generateQuiz,
  submitQuiz,
  updateWrongMastered,
  type QuizGenerateResponse,
  type QuizHistoryItem,
  type QuizSubmitResponse,
  type WrongQuestionItem,
} from '@/services/learning'

interface ChapterQuizTabProps {
  taskId: string
  courseName?: string
  chapterTitle?: string
  noteContext?: string
  providerId?: string
  modelName?: string
}

type SubView = 'quiz' | 'history' | 'wrong'

export function ChapterQuizTab({
  taskId,
  courseName = 'kcsm',
  chapterTitle = '',
  noteContext = '',
  providerId,
  modelName,
}: ChapterQuizTabProps) {
  const [subView, setSubView] = useState<SubView>('quiz')
  const [count, setCount] = useState<3 | 5 | 8>(5)
  const [difficulty, setDifficulty] = useState<'easy' | 'medium' | 'hard'>('medium')
  const [generating, setGenerating] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const [quiz, setQuiz] = useState<QuizGenerateResponse | null>(null)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [result, setResult] = useState<QuizSubmitResponse | null>(null)

  const [historyItems, setHistoryItems] = useState<QuizHistoryItem[]>([])
  const [wrongItems, setWrongItems] = useState<WrongQuestionItem[]>([])
  const [loadingSub, setLoadingSub] = useState(false)

  // 切换章节时重置当前未提交测验
  useEffect(() => {
    setQuiz(null)
    setAnswers({})
    setResult(null)
  }, [taskId])

  useEffect(() => {
    if (subView === 'history') {
      setLoadingSub(true)
      fetchQuizHistory({ task_id: taskId, limit: 20 })
        .then(res => setHistoryItems(res.items || []))
        .catch(e => toast.error(e instanceof Error ? e.message : '加载历史失败'))
        .finally(() => setLoadingSub(false))
    } else if (subView === 'wrong') {
      setLoadingSub(true)
      fetchWrongQuestions({ task_id: taskId, include_mastered: false })
        .then(res => setWrongItems(res.items || []))
        .catch(e => toast.error(e instanceof Error ? e.message : '加载错题失败'))
        .finally(() => setLoadingSub(false))
    }
  }, [subView, taskId])

  const handleGenerate = async () => {
    setGenerating(true)
    setResult(null)
    setAnswers({})
    try {
      const data = await generateQuiz({
        task_id: taskId,
        course: courseName,
        chapter_title: chapterTitle,
        note_context: noteContext,
        count,
        difficulty,
        provider_id: providerId,
        model_name: modelName,
      })
      setQuiz(data)
      toast.success(`已生成 ${data.total_count} 道随堂测验题`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '生成测验失败')
    } finally {
      setGenerating(false)
    }
  }

  const handleSelectOption = (qid: string, qtype: string, optionText: string) => {
    if (result) return
    const letter = optionText.trim().charAt(0).toUpperCase()
    if (qtype === 'multiple') {
      setAnswers(prev => {
        const cur = (prev[qid] || '').split('').filter(Boolean)
        const next = cur.includes(letter)
          ? cur.filter(c => c !== letter)
          : [...cur, letter].sort()
        return { ...prev, [qid]: next.join('') }
      })
      return
    }
    setAnswers(prev => ({ ...prev, [qid]: letter }))
  }

  const handleSubmit = async () => {
    if (!quiz) return
    const unanswered = quiz.questions.filter(q => !(answers[q.id] || '').trim()).length
    if (unanswered > 0 && !window.confirm(`还有 ${unanswered} 题未作答，确认提前交卷吗？`)) {
      return
    }
    setSubmitting(true)
    try {
      const res = await submitQuiz(quiz.session_id, answers)
      setResult(res)
      toast.success(`交卷完成：得分 ${res.score} 分（${res.correct_count}/${res.total_count}）`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '提交测验失败')
    } finally {
      setSubmitting(false)
    }
  }

  const handleWrongToCard = async (wrongId: number) => {
    try {
      await convertWrongToFlashcard(wrongId)
      toast.success('已加入 FSRS 记忆卡片队列')
      window.dispatchEvent(new CustomEvent('knote-flashcards-updated'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '转换失败')
    }
  }

  const handleMarkMastered = async (wrongId: number) => {
    try {
      await updateWrongMastered(wrongId, true)
      setWrongItems(prev => prev.filter(w => w.id !== wrongId))
      toast.success('已标记为已掌握')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '操作失败')
    }
  }

  return (
    <div className="flex h-full flex-col bg-card">
      {/* 顶部子导航 */}
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <ClipboardCheck className="h-4 w-4 text-primary" />
          <span>AI 随堂测验</span>
        </div>
        <div className="flex items-center gap-1 rounded-lg bg-muted p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setSubView('quiz')}
            className={`rounded-md px-2 py-1 font-medium transition-colors ${
              subView === 'quiz'
                ? 'bg-card text-primary shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            做题测验
          </button>
          <button
            type="button"
            onClick={() => setSubView('history')}
            className={`flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors ${
              subView === 'history'
                ? 'bg-card text-primary shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <History className="h-3 w-3" />
            <span>记录</span>
          </button>
          <button
            type="button"
            onClick={() => setSubView('wrong')}
            className={`flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors ${
              subView === 'wrong'
                ? 'bg-card text-primary shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <BookX className="h-3 w-3" />
            <span>本章错题</span>
          </button>
        </div>
      </div>

      <ScrollArea className="flex-1 [&>div>div]:!block">
        <div className="space-y-4 p-4">
          {subView === 'quiz' && (
            <>
              {/* 出题控制栏 */}
              <div className="rounded-xl border border-border bg-muted/40 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-muted-foreground">题量</span>
                    {([3, 5, 8] as const).map(n => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setCount(n)}
                        className={`rounded-md px-2 py-1 text-xs font-medium ${
                          count === n
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-card text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {n} 题
                      </button>
                    ))}
                    <span className="ml-2 text-muted-foreground">难度</span>
                    {([
                      { key: 'easy', label: '简单' },
                      { key: 'medium', label: '中等' },
                      { key: 'hard', label: '困难' },
                    ] as const).map(d => (
                      <button
                        key={d.key}
                        type="button"
                        onClick={() => setDifficulty(d.key)}
                        className={`rounded-md px-2 py-1 text-xs font-medium ${
                          difficulty === d.key
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-card text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {d.label}
                      </button>
                    ))}
                  </div>
                  <Button
                    size="sm"
                    onClick={handleGenerate}
                    disabled={generating}
                    className="h-8 gap-1.5 text-xs"
                  >
                    {generating ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    <span>{quiz ? '重新出题' : 'AI 生成随堂测验'}</span>
                  </Button>
                </div>
              </div>

              {/* 交卷成绩横幅 */}
              {result && (
                <div
                  className={`flex items-center justify-between rounded-xl border p-3.5 ${
                    result.score >= 80
                      ? 'border-emerald-200 bg-emerald-50/70 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300'
                      : result.score >= 60
                        ? 'border-amber-200 bg-amber-50/70 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300'
                        : 'border-rose-200 bg-rose-50/70 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300'
                  }`}
                >
                  <div>
                    <div className="text-sm font-bold">
                      本次得分：{result.score} 分（答对 {result.correct_count}/{result.total_count} 题）
                    </div>
                    <div className="mt-0.5 text-xs opacity-80">
                      答错的题目已自动收入错题本，可在「学习中心 → 错题本」中集中复习或转记忆卡片。
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleGenerate}
                    disabled={generating}
                    className="h-7 shrink-0 gap-1 text-xs"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>再来一套</span>
                  </Button>
                </div>
              )}

              {/* 题目列表 */}
              {!quiz && !generating && (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-14 text-center text-muted-foreground">
                  <ClipboardCheck className="mb-3 h-9 w-9 text-primary/50" />
                  <p className="text-sm font-medium text-foreground">检验本章掌握程度</p>
                  <p className="mt-1 max-w-xs text-xs">
                    AI 将基于当前章节笔记与课程 Wiki 自动出题，支持自动批改、错题沉淀与一键生成记忆卡片。
                  </p>
                </div>
              )}

              {quiz && !result && (
                <div className="space-y-3">
                  {quiz.questions.map((q, idx) => {
                    const selected = answers[q.id] || ''
                    return (
                      <div
                        key={q.id}
                        className="rounded-xl border border-border bg-background/60 p-3.5"
                      >
                        <div className="mb-2 flex items-start justify-between gap-2">
                          <div className="text-[13px] font-medium leading-relaxed text-foreground">
                            <span className="mr-1.5 inline-block rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                              {q.type === 'judge' ? '判断' : q.type === 'multiple' ? '多选' : '单选'}
                            </span>
                            {idx + 1}. {q.stem}
                          </div>
                          {q.concept && (
                            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {q.concept}
                            </span>
                          )}
                        </div>
                        <div className="space-y-1.5">
                          {q.options.map(opt => {
                            const letter = opt.trim().charAt(0).toUpperCase()
                            const active =
                              q.type === 'multiple'
                                ? selected.includes(letter)
                                : selected === letter
                            return (
                              <button
                                key={opt}
                                type="button"
                                onClick={() => handleSelectOption(q.id, q.type, opt)}
                                className={`flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                                  active
                                    ? 'border-primary bg-primary/10 font-medium text-primary'
                                    : 'border-border bg-card text-foreground hover:bg-accent'
                                }`}
                              >
                                <span className="flex-1">{opt}</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
                  <div className="flex justify-end pt-1">
                    <Button onClick={handleSubmit} disabled={submitting} className="gap-1.5 text-xs">
                      {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      <span>提交并批改</span>
                    </Button>
                  </div>
                </div>
              )}

              {/* 批改逐题解析 */}
              {result && (
                <div className="space-y-3">
                  {result.results.map((r, idx) => (
                    <div
                      key={r.id}
                      className={`rounded-xl border p-3.5 ${
                        r.is_correct
                          ? 'border-emerald-200 bg-emerald-50/30 dark:border-emerald-500/20'
                          : 'border-rose-200 bg-rose-50/30 dark:border-rose-500/20'
                      }`}
                    >
                      <div className="mb-2 flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2 text-[13px] font-medium text-foreground">
                          {r.is_correct ? (
                            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                          ) : (
                            <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                          )}
                          <span>
                            {idx + 1}. {r.stem}
                          </span>
                        </div>
                        {r.concept && (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {r.concept}
                          </span>
                        )}
                      </div>
                      <div className="ml-6 space-y-1 text-xs">
                        <div>
                          <span className="text-muted-foreground">你的答案：</span>
                          <span className={r.is_correct ? 'font-semibold text-emerald-600' : 'font-semibold text-rose-600'}>
                            {r.user_answer || '未作答'}
                          </span>
                          <span className="mx-2 text-muted-foreground">·</span>
                          <span className="text-muted-foreground">正确答案：</span>
                          <span className="font-semibold text-emerald-600">{r.correct_answer}</span>
                        </div>
                        {r.explanation && (
                          <p className="rounded-md bg-muted/60 px-2.5 py-1.5 leading-relaxed text-muted-foreground">
                            解析：{r.explanation}
                          </p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {subView === 'history' && (
            <div className="space-y-2">
              {loadingSub ? (
                <div className="py-10 text-center text-xs text-muted-foreground">加载中…</div>
              ) : historyItems.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">暂无本章测验记录</div>
              ) : (
                historyItems.map(h => (
                  <div
                    key={h.session_id}
                    className="flex items-center justify-between rounded-lg border border-border bg-background/60 px-3 py-2.5 text-xs"
                  >
                    <div>
                      <div className="font-medium text-foreground">
                        {h.chapter_title || '随堂测验'} · {h.total_count} 题（{h.difficulty}）
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        {h.created_at ? new Date(h.created_at).toLocaleString() : ''}
                      </div>
                    </div>
                    <div className="text-right">
                      {h.status === 'submitted' ? (
                        <span className="rounded-full bg-primary/10 px-2.5 py-0.5 font-semibold text-primary">
                          {h.score} 分（{h.correct_count}/{h.total_count}）
                        </span>
                      ) : (
                        <span className="rounded-full bg-muted px-2 py-0.5 text-muted-foreground">
                          未交卷
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {subView === 'wrong' && (
            <div className="space-y-3">
              {loadingSub ? (
                <div className="py-10 text-center text-xs text-muted-foreground">加载中…</div>
              ) : wrongItems.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  本章暂无未掌握错题，继续保持！
                </div>
              ) : (
                wrongItems.map(w => (
                  <div
                    key={w.id}
                    className="space-y-2 rounded-xl border border-border bg-background/60 p-3 text-xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-medium text-foreground">{w.stem}</div>
                      <span className="shrink-0 rounded bg-rose-500/10 px-1.5 py-0.5 text-[10px] text-rose-600">
                        错 {w.wrong_count} 次
                      </span>
                    </div>
                    <div className="text-muted-foreground">
                      你的答案：<span className="text-rose-600">{w.user_answer || '空'}</span> · 正确答案：
                      <span className="font-semibold text-emerald-600">{w.correct_answer}</span>
                    </div>
                    {w.explanation && (
                      <div className="rounded bg-muted/60 px-2.5 py-1.5 text-muted-foreground">
                        {w.explanation}
                      </div>
                    )}
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 text-[11px]"
                        onClick={() => handleWrongToCard(w.id)}
                      >
                        <Layers className="h-3 w-3" />
                        <span>转记忆卡片</span>
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="h-7 text-[11px]"
                        onClick={() => handleMarkMastered(w.id)}
                      >
                        标记已掌握
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  )
}

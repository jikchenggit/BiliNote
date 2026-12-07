import { useCallback, useEffect, useState } from 'react'
import { Swords, Send, Award, Plus, Loader2, Bot, User } from 'lucide-react'
import toast from 'react-hot-toast'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  evaluateRoleplay,
  fetchRoleplayScenarios,
  fetchRoleplaySessions,
  replyRoleplay,
  startRoleplay,
  type RoleplayScenario,
  type RoleplaySessionItem,
} from '@/services/learning'

interface RoleplayPanelProps {
  currentTaskId?: string
  currentCourse?: string
  currentChapterTitle?: string
  currentNoteContext?: string
}

export function RoleplayPanel({
  currentTaskId,
  currentCourse = 'kcsm',
  currentChapterTitle = '',
  currentNoteContext = '',
}: RoleplayPanelProps) {
  const [scenarios, setScenarios] = useState<RoleplayScenario[]>([])
  const [sessions, setSessions] = useState<RoleplaySessionItem[]>([])
  const [activeSession, setActiveSession] = useState<RoleplaySessionItem | null>(null)
  const [selectedKey, setSelectedKey] = useState('interviewer')
  const [customPersona, setCustomPersona] = useState('')
  const [replyInput, setReplyInput] = useState('')
  const [starting, setStarting] = useState(false)
  const [replying, setReplying] = useState(false)
  const [evaluating, setEvaluating] = useState(false)

  const loadAll = useCallback(async () => {
    try {
      const [scRes, sessRes] = await Promise.all([
        fetchRoleplayScenarios(),
        fetchRoleplaySessions({ limit: 20 }),
      ])
      setScenarios(scRes.items || [])
      setSessions(sessRes.items || [])
      if (!activeSession && sessRes.items?.length) {
        setActiveSession(sessRes.items[0])
      }
    } catch {
      /* ignore initial error */
    }
  }, [activeSession])

  useEffect(() => {
    void loadAll()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const handleStart = async () => {
    setStarting(true)
    try {
      const created = await startRoleplay({
        scenario_key: selectedKey,
        custom_persona: selectedKey === 'custom' ? customPersona : '',
        task_id: currentTaskId,
        course: currentCourse,
        chapter_title: currentChapterTitle,
        note_context: currentNoteContext,
      })
      setActiveSession(created)
      setSessions(prev => [created, ...prev])
      toast.success(`已开启实战陪练：${created.persona_name}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '启动陪练失败')
    } finally {
      setStarting(false)
    }
  }

  const handleReply = async () => {
    if (!activeSession || !replyInput.trim() || replying) return
    const text = replyInput.trim()
    setReplyInput('')
    setReplying(true)
    try {
      const updated = await replyRoleplay(activeSession.id, text)
      setActiveSession(updated)
      setSessions(prev => prev.map(s => (s.id === updated.id ? updated : s)))
    } catch (e) {
      setReplyInput(text)
      toast.error(e instanceof Error ? e.message : '发送失败')
    } finally {
      setReplying(false)
    }
  }

  const handleEvaluate = async () => {
    if (!activeSession || evaluating) return
    setEvaluating(true)
    try {
      const evaluated = await evaluateRoleplay(activeSession.id)
      setActiveSession(evaluated)
      setSessions(prev => prev.map(s => (s.id === evaluated.id ? evaluated : s)))
      toast.success(`评估完成：综合得分 ${evaluated.score} 分`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '生成评估失败')
    } finally {
      setEvaluating(false)
    }
  }

  return (
    <div className="flex h-full overflow-hidden">
      {/* 左侧：场景选择 + 历史陪练 */}
      <aside className="flex w-72 shrink-0 flex-col border-r border-border bg-card/60">
        <div className="border-b border-border p-3.5 space-y-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Swords className="h-4 w-4 text-primary" />
            <span>新建实战陪练</span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {scenarios.map(sc => (
              <button
                key={sc.key}
                type="button"
                title={sc.description}
                onClick={() => setSelectedKey(sc.key)}
                className={`rounded-lg border px-2 py-1.5 text-left text-[11px] font-medium transition-colors ${
                  selectedKey === sc.key
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                }`}
              >
                {sc.name}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setSelectedKey('custom')}
              className={`col-span-2 rounded-lg border px-2 py-1.5 text-left text-[11px] font-medium transition-colors ${
                selectedKey === 'custom'
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:text-foreground'
              }`}
            >
              + 自定义角色设定
            </button>
          </div>
          {selectedKey === 'custom' && (
            <textarea
              value={customPersona}
              onChange={e => setCustomPersona(e.target.value)}
              rows={2}
              placeholder="例如：扮演注重数据安全的银行采购总监…"
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs"
            />
          )}
          <Button
            size="sm"
            onClick={handleStart}
            disabled={starting}
            className="h-8 w-full gap-1.5 text-xs"
          >
            {starting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
            <span>开始新对话演练</span>
          </Button>
        </div>

        <div className="px-3 pt-2.5 pb-1 text-[11px] font-medium text-muted-foreground">
          历史陪练记录
        </div>
        <ScrollArea className="flex-1 px-2 pb-2 [&>div>div]:!block">
          <div className="space-y-1">
            {sessions.map(s => (
              <button
                key={s.id}
                type="button"
                onClick={() => setActiveSession(s)}
                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                  activeSession?.id === s.id
                    ? 'bg-primary/10 font-medium text-primary'
                    : 'text-foreground hover:bg-accent'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate">{s.persona_name}</div>
                  <div className="truncate text-[10px] text-muted-foreground">
                    {s.chapter_title || s.course}
                  </div>
                </div>
                {s.score !== null && (
                  <span className="ml-2 shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-600">
                    {s.score}分
                  </span>
                )}
              </button>
            ))}
          </div>
        </ScrollArea>
      </aside>

      {/* 右侧：对话演练区 & 评估报告 */}
      <div className="flex min-w-0 flex-1 flex-col bg-background">
        {!activeSession ? (
          <div className="flex flex-1 flex-col items-center justify-center text-center text-muted-foreground">
            <Swords className="mb-3 h-10 w-10 text-primary/40" />
            <p className="text-sm font-medium text-foreground">选择一个场景开始实战陪练</p>
            <p className="mt-1 text-xs">AI 将扮演面试官、客户或评审专家与你进行多轮高压对话并打分复盘。</p>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between border-b border-border bg-card px-4 py-2.5">
              <div>
                <div className="text-sm font-semibold text-foreground">
                  {activeSession.persona_name}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {activeSession.chapter_title || activeSession.course} ·{' '}
                  {activeSession.status === 'evaluated' ? '已评估复盘' : '演练进行中'}
                </div>
              </div>
              {activeSession.status === 'active' && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={handleEvaluate}
                  disabled={evaluating}
                  className="h-8 gap-1.5 text-xs"
                >
                  {evaluating ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Award className="h-3.5 w-3.5 text-amber-500" />
                  )}
                  <span>结束并生成复盘评分</span>
                </Button>
              )}
            </div>

            <ScrollArea className="flex-1 p-4 [&>div>div]:!block">
              <div className="mx-auto max-w-3xl space-y-4">
                {activeSession.messages.map((m, idx) => (
                  <div
                    key={idx}
                    className={`flex items-start gap-2.5 ${m.role === 'user' ? 'flex-row-reverse' : ''}`}
                  >
                    <div
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white ${
                        m.role === 'user' ? 'bg-primary' : 'bg-slate-700'
                      }`}
                    >
                      {m.role === 'user' ? <User className="h-4 w-4" /> : <Bot className="h-4 w-4" />}
                    </div>
                    <div
                      className={`max-w-[80%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap ${
                        m.role === 'user'
                          ? 'bg-primary text-primary-foreground'
                          : 'border border-border bg-card text-foreground'
                      }`}
                    >
                      {m.content}
                    </div>
                  </div>
                ))}

                {activeSession.evaluation && (
                  <div className="mt-4 space-y-3 rounded-2xl border border-amber-300/60 bg-amber-50/40 p-4 dark:border-amber-500/30 dark:bg-amber-500/10">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-bold text-foreground">实战复盘评估报告</span>
                      <span className="rounded-full bg-amber-500 px-3 py-0.5 text-xs font-bold text-white">
                        综合 {activeSession.evaluation.overall_score} 分
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">{activeSession.evaluation.summary}</p>
                    <div className="grid gap-2 sm:grid-cols-3">
                      {(activeSession.evaluation.dimensions || []).map(dim => (
                        <div key={dim.name} className="rounded-lg border border-border bg-card p-2.5 text-xs">
                          <div className="flex items-center justify-between font-semibold">
                            <span>{dim.name}</span>
                            <span className="text-primary">{dim.score}</span>
                          </div>
                          <p className="mt-1 text-[11px] text-muted-foreground">{dim.comment}</p>
                        </div>
                      ))}
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2 text-xs">
                      <div className="rounded-lg bg-emerald-500/10 p-2.5">
                        <div className="font-semibold text-emerald-700 dark:text-emerald-300">亮点表现</div>
                        <ul className="mt-1 list-disc pl-4 space-y-0.5 text-[11px]">
                          {(activeSession.evaluation.strengths || []).map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ul>
                      </div>
                      <div className="rounded-lg bg-rose-500/10 p-2.5">
                        <div className="font-semibold text-rose-700 dark:text-rose-300">待改进建议</div>
                        <ul className="mt-1 list-disc pl-4 space-y-0.5 text-[11px]">
                          {(activeSession.evaluation.improvements || []).map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </ScrollArea>

            {activeSession.status === 'active' && (
              <div className="border-t border-border bg-card p-3">
                <div className="mx-auto flex max-w-3xl gap-2">
                  <textarea
                    value={replyInput}
                    onChange={e => setReplyInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        void handleReply()
                      }
                    }}
                    rows={2}
                    placeholder="输入你的应对回答（Enter 发送，Shift+Enter 换行）…"
                    className="flex-1 resize-none rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none focus:border-primary"
                  />
                  <Button
                    onClick={() => void handleReply()}
                    disabled={replying || !replyInput.trim()}
                    className="h-auto gap-1 px-4 text-xs"
                  >
                    {replying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                    <span>发送</span>
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

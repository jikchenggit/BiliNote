import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Headphones,
  Sparkles,
  Trash2,
  Download,
  Volume2,
  Square,
  Loader2,
  Bot,
  User,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  deletePodcast,
  fetchPodcastDetail,
  fetchPodcastList,
  generatePodcast,
  getPodcastAudioUrl,
  type PodcastOverviewItem,
} from '@/services/learning'

interface AudioOverviewPanelProps {
  currentTaskId?: string
  currentCourse?: string
  currentChapterTitle?: string
  currentNoteContext?: string
}

export function AudioOverviewPanel({
  currentTaskId,
  currentCourse = 'kcsm',
  currentChapterTitle = '',
  currentNoteContext = '',
}: AudioOverviewPanelProps) {
  const [items, setItems] = useState<PodcastOverviewItem[]>([])
  const [active, setActive] = useState<PodcastOverviewItem | null>(null)
  const [scope, setScope] = useState<'chapter' | 'course'>(currentTaskId ? 'chapter' : 'course')
  const [style, setStyle] = useState<'casual' | 'deep' | 'exam'>('casual')
  const [creating, setCreating] = useState(false)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [speakingIdx, setSpeakingIdx] = useState<number>(-1)
  const audioRef = useRef<HTMLAudioElement>(null)
  const speechStopRef = useRef(false)

  const loadList = useCallback(async () => {
    try {
      const res = await fetchPodcastList()
      setItems(res.items || [])
      setActive(prev => {
        if (!prev) return res.items?.[0] || null
        return res.items?.find(x => x.id === prev.id) || res.items?.[0] || null
      })
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    void loadList()
    return () => {
      speechStopRef.current = true
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel()
      }
    }
  }, [loadList])

  // 轮询正在生成中的播客
  useEffect(() => {
    if (!active || active.status !== 'generating') return
    const timer = window.setInterval(() => {
      fetchPodcastDetail(active.id)
        .then(detail => {
          setActive(detail)
          setItems(prev => prev.map(it => (it.id === detail.id ? detail : it)))
        })
        .catch(() => {})
    }, 2500)
    return () => window.clearInterval(timer)
  }, [active])

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate
    }
  }, [playbackRate, active?.id])

  const handleGenerate = async () => {
    setCreating(true)
    try {
      const created = await generatePodcast({
        task_id: scope === 'chapter' ? currentTaskId : undefined,
        course: currentCourse,
        title:
          scope === 'chapter' && currentChapterTitle
            ? `${currentChapterTitle} · AI 播客`
            : `${currentCourse} · 课程音频概览`,
        scope,
        style,
        note_context: scope === 'chapter' ? currentNoteContext : '',
      })
      setItems(prev => [created, ...prev])
      setActive(created)
      toast.success('已开始生成双人 AI 播客')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '生成播客失败')
    } finally {
      setCreating(false)
    }
  }

  const handleBrowserSpeak = (pod: PodcastOverviewItem) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      toast.error('当前浏览器不支持语音朗读')
      return
    }
    if (speakingIdx >= 0) {
      speechStopRef.current = true
      window.speechSynthesis.cancel()
      setSpeakingIdx(-1)
      return
    }
    speechStopRef.current = false
    const lines = pod.script || []
    const speakNext = (idx: number) => {
      if (speechStopRef.current || idx >= lines.length) {
        setSpeakingIdx(-1)
        return
      }
      setSpeakingIdx(idx)
      const u = new SpeechSynthesisUtterance(lines[idx].text)
      u.lang = 'zh-CN'
      u.rate = playbackRate
      u.pitch = lines[idx].speaker === 'A' ? 1.05 : 0.92
      u.onend = () => speakNext(idx + 1)
      u.onerror = () => setSpeakingIdx(-1)
      window.speechSynthesis.speak(u)
    }
    speakNext(0)
  }

  return (
    <div className="flex h-full overflow-hidden">
      {/* 左侧：生成控制台 + 历史播客 */}
      <aside className="flex w-76 shrink-0 flex-col border-r border-border bg-card/60">
        <div className="space-y-2.5 border-b border-border p-3.5 text-xs">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <Headphones className="h-4 w-4 text-primary" />
            <span>生成 AI 播客概览</span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => setScope('chapter')}
              disabled={!currentTaskId}
              className={`rounded-md border px-2 py-1.5 font-medium ${
                scope === 'chapter'
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border bg-background text-muted-foreground disabled:opacity-40'
              }`}
            >
              当前章节
            </button>
            <button
              type="button"
              onClick={() => setScope('course')}
              className={`rounded-md border px-2 py-1.5 font-medium ${
                scope === 'course'
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border bg-background text-muted-foreground'
              }`}
            >
              课程 Wiki
            </button>
          </div>

          <div className="grid grid-cols-3 gap-1">
            {(
              [
                { key: 'casual', label: '轻松科普' },
                { key: 'deep', label: '深度剖析' },
                { key: 'exam', label: '考前冲刺' },
              ] as const
            ).map(st => (
              <button
                key={st.key}
                type="button"
                onClick={() => setStyle(st.key)}
                className={`rounded-md border px-1.5 py-1 text-[11px] font-medium ${
                  style === st.key
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-background text-muted-foreground'
                }`}
              >
                {st.label}
              </button>
            ))}
          </div>

          <Button
            size="sm"
            onClick={() => void handleGenerate()}
            disabled={creating}
            className="h-8 w-full gap-1.5 text-xs"
          >
            {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
            <span>生成双人音频播客</span>
          </Button>
        </div>

        <div className="px-3 pt-2.5 pb-1 text-[11px] font-medium text-muted-foreground">
          我的播客列表
        </div>
        <ScrollArea className="flex-1 px-2 pb-2 [&>div>div]:!block">
          <div className="space-y-1">
            {items.map(pod => (
              <div
                key={pod.id}
                onClick={() => setActive(pod)}
                className={`group flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 text-xs transition-colors ${
                  active?.id === pod.id
                    ? 'bg-primary/10 font-medium text-primary'
                    : 'text-foreground hover:bg-accent'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate">{pod.title}</div>
                  <div className="text-[10px] text-muted-foreground">
                    {pod.status === 'generating'
                      ? '生成中…'
                      : pod.status === 'ready'
                        ? `MP3 · ${Math.round(pod.duration_sec)}s`
                        : pod.status === 'script_only'
                          ? '纯脚本朗读模式'
                          : '生成失败'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={async e => {
                    e.stopPropagation()
                    await deletePodcast(pod.id)
                    setItems(prev => prev.filter(x => x.id !== pod.id))
                    if (active?.id === pod.id) setActive(null)
                    toast.success('已删除播客')
                  }}
                  className="rounded p-1 text-muted-foreground opacity-0 hover:text-rose-600 group-hover:opacity-100"
                  title="删除"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </ScrollArea>
      </aside>

      {/* 右侧：播放器与双人逐字稿 */}
      <div className="flex min-w-0 flex-1 flex-col bg-background">
        {!active ? (
          <div className="flex flex-1 flex-col items-center justify-center text-center text-muted-foreground">
            <Headphones className="mb-3 h-10 w-10 text-primary/40" />
            <p className="text-sm font-medium text-foreground">生成你的课程 AI 播客</p>
            <p className="mt-1 text-xs">
              把章节笔记或课程 Wiki 转化为双人科普对话音频，随时随地磨耳朵复习。
            </p>
          </div>
        ) : active.status === 'generating' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-7 w-7 animate-spin text-primary" />
            <span className="font-medium text-foreground">正在编排双人对话脚本并合成音频…</span>
          </div>
        ) : active.status === 'failed' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs">
            <p className="font-semibold text-rose-500">播客生成失败</p>
            <p className="text-muted-foreground">{active.error}</p>
          </div>
        ) : (
          <>
            <div className="border-b border-border bg-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">{active.title}</h3>
                  <p className="text-[11px] text-muted-foreground">
                    {active.course} · {active.script.length} 轮对话
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  {([0.75, 1, 1.25, 1.5, 2] as const).map(rate => (
                    <button
                      key={rate}
                      type="button"
                      onClick={() => setPlaybackRate(rate)}
                      className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                        playbackRate === rate
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {rate}x
                    </button>
                  ))}
                  {active.has_audio && (
                    <a
                      href={getPodcastAudioUrl(active.id)}
                      download={`podcast_${active.id}.mp3`}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium hover:bg-accent"
                    >
                      <Download className="h-3 w-3" />
                      <span>下载 MP3</span>
                    </a>
                  )}
                </div>
              </div>

              {active.has_audio ? (
                <audio
                  ref={audioRef}
                  controls
                  src={getPodcastAudioUrl(active.id)}
                  className="w-full"
                />
              ) : (
                <div className="flex items-center justify-between rounded-lg border border-amber-300/60 bg-amber-50/50 px-3 py-2 text-xs dark:border-amber-500/30 dark:bg-amber-500/10">
                  <span className="text-muted-foreground">
                    当前环境未启用云端 MP3 合成，可使用浏览器双声线语音朗读：
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleBrowserSpeak(active)}
                    className="h-7 gap-1 text-xs"
                  >
                    {speakingIdx >= 0 ? (
                      <>
                        <Square className="h-3 w-3" />
                        <span>停止朗读</span>
                      </>
                    ) : (
                      <>
                        <Volume2 className="h-3.5 w-3.5" />
                        <span>开始分角色朗读</span>
                      </>
                    )}
                  </Button>
                </div>
              )}
            </div>

            <ScrollArea className="flex-1 p-4 [&>div>div]:!block">
              <div className="mx-auto max-w-3xl space-y-3">
                {active.script.map((line, idx) => {
                  const isA = line.speaker === 'A'
                  const isCurrent = speakingIdx === idx
                  return (
                    <div
                      key={idx}
                      className={`flex items-start gap-2.5 rounded-xl border p-3 text-xs transition-colors ${
                        isCurrent
                          ? 'border-primary bg-primary/10'
                          : 'border-border bg-card'
                      }`}
                    >
                      <div
                        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white ${
                          isA ? 'bg-blue-600' : 'bg-violet-600'
                        }`}
                      >
                        {isA ? <User className="h-3.5 w-3.5" /> : <Bot className="h-3.5 w-3.5" />}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="mb-0.5 text-[11px] font-semibold text-foreground">
                          {line.name || (isA ? '主持人小宇' : '林老师')}
                        </div>
                        <p className="leading-relaxed text-muted-foreground">{line.text}</p>
                      </div>
                    </div>
                  )
                })}
              </div>
            </ScrollArea>
          </>
        )}
      </div>
    </div>
  )
}

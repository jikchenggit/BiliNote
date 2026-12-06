import React, { useEffect, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { MessageCircle, Send, Sparkles, Trash2, Clock, Shield, GraduationCap } from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import toast from 'react-hot-toast'

interface CommentItem {
  id: number
  course: string
  task_id: string
  chapter_title: string
  user_email: string
  user_name: string
  user_role: 'admin' | 'student'
  category: string
  timestamp_sec: number | null
  content: string
  created_at: string
}

interface CommentsTabProps {
  courseName: string
  taskId: string
  chapterTitle: string
  providerId?: string
  modelName?: string
}

const CATEGORIES = ['课程内容', '系统体验', '疑问建议'] as const

function formatSec(sec: number | null): string {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return ''
  const s = Math.floor(sec)
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

export const CommentsTab: React.FC<CommentsTabProps> = ({
  courseName,
  taskId,
  chapterTitle,
  providerId,
  modelName,
}) => {
  const { user, getAuthHeaders } = useAuthStore()
  const isAdmin = user?.role === 'admin'

  const [scope, setScope] = useState<'chapter' | 'course'>('chapter')
  const [comments, setComments] = useState<CommentItem[]>([])
  const [category, setCategory] = useState<string>('课程内容')
  const [attachTime, setAttachTime] = useState(true)
  const [content, setContent] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const [analyzing, setAnalyzing] = useState(false)
  const [aiReport, setAiReport] = useState('')

  const loadComments = async () => {
    try {
      const qs =
        scope === 'chapter' && taskId
          ? `task_id=${encodeURIComponent(taskId)}`
          : `course=${encodeURIComponent(courseName)}`
      const res = await fetch(`/api/comments?${qs}`)
      if (res.ok) {
        const d = await res.json()
        setComments(d.comments || [])
      }
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    loadComments()
  }, [taskId, courseName, scope])

  const handleSubmit = async () => {
    if (content.trim().length < 2 || submitting) return
    setSubmitting(true)
    try {
      const curTime = attachTime ? (window as any).__bilinoteCurrentTime : null
      const res = await fetch('/api/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          course: courseName,
          task_id: taskId,
          chapter_title: chapterTitle,
          category,
          timestamp_sec: typeof curTime === 'number' ? curTime : null,
          content: content.trim(),
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        toast.error(d.detail || '发表评论失败')
        return
      }
      setContent('')
      toast.success('评论已发布')
      await loadComments()
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (id: number) => {
    const res = await fetch(`/api/comments/${id}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    })
    if (res.ok) {
      setComments(prev => prev.filter(c => c.id !== id))
      toast.success('已删除评论')
    }
  }

  const handleAiAnalyze = async () => {
    setAnalyzing(true)
    setAiReport('')
    try {
      const res = await fetch('/api/comments/ai-analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          course: scope === 'course' ? courseName : undefined,
          task_id: scope === 'chapter' ? taskId : undefined,
          provider_id: providerId,
          model_name: modelName,
        }),
      })
      const d = await res.json()
      if (!res.ok) {
        toast.error(d.detail || 'AI 分析失败')
        return
      }
      setAiReport(d.report || '')
      toast.success(`已完成 ${d.comment_count} 条评论的 AI 诊断总结`)
    } finally {
      setAnalyzing(false)
    }
  }

  return (
    <div className="flex h-full flex-col bg-white dark:bg-card text-slate-800 dark:text-foreground">
      {/* 顶栏：范围切换 + 管理员 AI 诊断 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-border bg-slate-50/70 dark:bg-background/70 px-3 py-2 text-xs">
        <div className="flex items-center gap-1 rounded-md bg-slate-200/70 dark:bg-accent/70 p-0.5">
          <button
            type="button"
            onClick={() => setScope('chapter')}
            className={`rounded px-2 py-1 font-medium ${
              scope === 'chapter' ? 'bg-white dark:bg-card text-slate-900 dark:text-foreground shadow-2xs' : 'text-slate-600 dark:text-muted-foreground'
            }`}
          >
            本节评论
          </button>
          <button
            type="button"
            onClick={() => setScope('course')}
            className={`rounded px-2 py-1 font-medium ${
              scope === 'course' ? 'bg-white dark:bg-card text-slate-900 dark:text-foreground shadow-2xs' : 'text-slate-600 dark:text-muted-foreground'
            }`}
          >
            全部 ({courseName})
          </button>
        </div>

        {isAdmin && (
          <button
            type="button"
            onClick={handleAiAnalyze}
            disabled={analyzing || comments.length === 0}
            className="flex items-center gap-1 rounded-md bg-violet-600 px-2.5 py-1 font-medium text-white shadow-xs hover:bg-violet-700 disabled:opacity-40"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{analyzing ? 'AI 诊断中...' : 'AI 总结课程/系统问题'}</span>
          </button>
        )}
      </div>

      {/* 主区域：AI 诊断报告（若有） + 评论列表 */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {aiReport && (
          <div className="rounded-xl border border-violet-200 dark:border-violet-500/30 bg-violet-50/50 dark:bg-violet-500/10 p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-bold text-violet-800 dark:text-violet-400">
                <Sparkles className="h-3.5 w-3.5" />
                <span>AI 学员反馈诊断报告</span>
              </span>
              <button
                type="button"
                onClick={() => setAiReport('')}
                className="text-xs text-slate-400 dark:text-muted-foreground hover:text-slate-700 dark:hover:text-foreground"
              >
                收起
              </button>
            </div>
            <div className="markdown-body prose prose-sm max-w-none text-xs leading-6 text-slate-700 dark:text-foreground">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{aiReport}</ReactMarkdown>
            </div>
          </div>
        )}

        {comments.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-center text-xs text-slate-400 dark:text-muted-foreground">
            <MessageCircle className="mb-2 h-8 w-8 text-slate-300 dark:text-muted-foreground" />
            <p>还没有评论，欢迎记录学习疑问、课程建议或系统体验反馈</p>
          </div>
        ) : (
          comments.map(c => (
            <div key={c.id} className="rounded-lg border border-slate-200 dark:border-border bg-white dark:bg-card p-3 shadow-2xs">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 font-semibold text-slate-800 dark:text-foreground">
                    {c.user_role === 'admin' ? (
                      <Shield className="h-3 w-3 text-violet-600 dark:text-violet-400" />
                    ) : (
                      <GraduationCap className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                    )}
                    {c.user_name}
                  </span>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                      c.category === '系统体验'
                        ? 'bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400'
                        : c.category === '疑问建议'
                          ? 'bg-blue-50 dark:bg-blue-500/10 text-blue-700 dark:text-blue-400'
                          : 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                    }`}
                  >
                    {c.category}
                  </span>
                  {c.timestamp_sec !== null && (
                    <button
                      type="button"
                      onClick={() =>
                        window.dispatchEvent(
                          new CustomEvent('bilinote-video-seek', { detail: c.timestamp_sec }),
                        )
                      }
                      className="inline-flex items-center gap-0.5 rounded bg-blue-50 dark:bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10px] text-blue-700 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-500/10"
                      title="点击跳转视频到该时间点"
                    >
                      <Clock className="h-2.5 w-2.5" />
                      {formatSec(c.timestamp_sec)}
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1.5 text-slate-400 dark:text-muted-foreground">
                  <span>{c.created_at.slice(5, 16)}</span>
                  {(isAdmin || user?.email === c.user_email) && (
                    <button
                      type="button"
                      onClick={() => handleDelete(c.id)}
                      className="text-slate-400 dark:text-muted-foreground hover:text-red-500"
                      title="删除评论"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
              <p className="mt-1.5 whitespace-pre-wrap text-xs leading-6 text-slate-700 dark:text-foreground">
                {c.content}
              </p>
            </div>
          ))
        )}
      </div>

      {/* 底部发表评论区 */}
      <div className="border-t border-slate-200 dark:border-border bg-slate-50/80 dark:bg-background/80 p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1">
            {CATEGORIES.map(cat => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  category === cat
                    ? 'bg-blue-600 text-white'
                    : 'bg-white dark:bg-card text-slate-600 dark:text-muted-foreground ring-1 ring-slate-200 dark:ring-border hover:bg-slate-100 dark:hover:bg-accent'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
          <label className="flex cursor-pointer items-center gap-1 text-[11px] text-slate-500 dark:text-muted-foreground">
            <input
              type="checkbox"
              checked={attachTime}
              onChange={e => setAttachTime(e.target.checked)}
              className="rounded"
            />
            <span>附带当前视频时间点</span>
          </label>
        </div>

        <div className="flex items-center gap-1.5">
          <input
            value={content}
            onChange={e => setContent(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handleSubmit()}
            placeholder="写下你的学习问题、课程反馈或系统改进建议..."
            className="min-w-0 flex-1 rounded-lg border border-slate-200 dark:border-border bg-white dark:bg-card px-2.5 py-1.5 text-xs text-slate-800 dark:text-foreground outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
          />
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting || content.trim().length < 2}
            className="flex shrink-0 items-center gap-1 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-40"
          >
            <Send className="h-3 w-3" />
            <span>发布</span>
          </button>
        </div>
      </div>
    </div>
  )
}


import React, { useEffect, useState } from 'react'
import { BookOpen, Globe, PlusCircle, X } from 'lucide-react'
import { KarpathyWikiTab } from '@/components/ext/KarpathyWikiTab.tsx'
import { useCourseStore } from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'
import { MultiSourceImportModal } from '@/components/learning/MultiSourceImportModal'

interface WikiKnowledgePanelProps {
  open: boolean
  onClose: () => void
  /** 打开时希望聚焦的课程名（来自章节页签「全屏」按钮派发）；缺省用当前激活课程 */
  initialCourse?: string
  /** 打开时希望直达的词条 slug（关联看板「打开来源词条」回路） */
  initialPage?: string
}

/**
 * 顶部导航「知识库」独立面板（右侧宽抽屉，不全屏覆盖）。
 *
 * 与任务中心同交互：遮罩点击/Esc 关闭，HomePage 保持挂载，
 * 视频播放与后台任务不中断；内核复用 KarpathyWikiTab 的 manage 全能力模式。
 * 服务器 wiki_scope=global 时显示「全局知识库」徽章并锁定课程切换（服务端忽略 course）。
 */
export const WikiKnowledgePanel: React.FC<WikiKnowledgePanelProps> = ({
  open,
  onClose,
  initialCourse,
  initialPage,
}) => {
  const courses = useCourseStore(state => state.courses)
  const activeCourseId = useCourseStore(state => state.activeCourseId)
  const [courseName, setCourseName] = useState('KCSM')
  const [scope, setScope] = useState('course')
  const [importOpen, setImportOpen] = useState(false)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

  // 每次打开时重置聚焦课程：优先事件携带的课程，其次当前激活课程
  useEffect(() => {
    if (!open) return
    const active = courses.find(c => c.id === activeCourseId)?.name
    setCourseName(initialCourse || active || courses[0]?.name || 'KCSM')
    setScope('course')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialCourse])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const isGlobal = scope === 'global'

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/25 backdrop-blur-[1px]">
      <div className="flex-1" onClick={onClose} />
      <div className="flex h-full w-full max-w-5xl flex-col border-l border-slate-200 dark:border-border bg-white dark:bg-card shadow-lg">
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-slate-200 dark:border-border bg-slate-50/80 dark:bg-background/80 px-4">
          <span className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-foreground">
            <BookOpen className="h-4 w-4 text-violet-600 dark:text-violet-400" />
            知识库
          </span>

          {isGlobal ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 px-2.5 py-0.5 text-[11px] font-medium text-violet-700 dark:text-violet-400">
              <Globe className="h-3 w-3" />
              全局知识库 · 全课程共享
            </span>
          ) : (
            <label className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-muted-foreground">
              课程
              <select
                value={courseName}
                onChange={e => setCourseName(e.target.value)}
                className="rounded-md border border-slate-200 dark:border-border bg-white dark:bg-card px-2 py-1 text-xs text-slate-700 dark:text-foreground outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-400/20"
              >
                {courses.map(c => (
                  <option key={c.id} value={c.name}>
                    {c.name}
                  </option>
                ))}
                {!courses.some(c => c.name === courseName) && (
                  <option value={courseName}>{courseName}</option>
                )}
              </select>
            </label>
          )}

          <span className="hidden text-[11px] text-slate-400 dark:text-muted-foreground sm:inline">
            独立面板 · 不中断视频播放与后台任务
          </span>

          <div className="ml-auto flex items-center gap-2">
            {isAdmin && (
              <button
                type="button"
                onClick={() => setImportOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-violet-200 bg-violet-50 px-2.5 py-1 text-xs font-medium text-violet-700 transition-colors hover:bg-violet-100 dark:border-violet-500/30 dark:bg-violet-500/15 dark:text-violet-300"
              >
                <PlusCircle className="h-3.5 w-3.5" />
                <span>多源导入</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              title="关闭知识库面板（Esc）"
              className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-200 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        <MultiSourceImportModal
          open={importOpen}
          course={courseName}
          onClose={() => setImportOpen(false)}
        />

        <div className="min-h-0 flex-1 overflow-hidden">
          <KarpathyWikiTab
            key={courseName}
            courseName={courseName}
            mode="manage"
            isFull
            onScopeChange={setScope}
            initialPage={initialPage}
          />
        </div>
      </div>
    </div>
  )
}
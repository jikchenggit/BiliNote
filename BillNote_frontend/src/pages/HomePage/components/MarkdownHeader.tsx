'use client'

import { useEffect, useMemo, useState } from 'react'
import {
  Copy,
  Download,
  BrainCircuit,
  MessageSquare,
  BookOpen,
  FileText,
  ChevronLeft,
  ChevronRight,
  BookMarked,
  Layers,
  MessageCircle,
  ClipboardCheck,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useTaskStore } from '@/store/taskStore'
import { useCourseStore, sortCourses, sortChapters } from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'

interface VersionNote {
  ver_id: string
  model_name?: string
  style?: string
  created_at?: string
}

interface NoteHeaderProps {
  currentTask?: {
    id?: string
    markdown: VersionNote[] | string
  } | null
  isMultiVersion: boolean
  currentVerId: string
  setCurrentVerId: (id: string) => void
  modelName: string
  style: string
  noteStyles: { value: string; label: string }[]
  onCopy: () => void
  onDownload: () => void
  createAt?: string | Date
  rightTab: 'pdf' | 'map' | 'wiki' | 'chat' | 'quiz' | 'note' | 'transcript' | 'comments'
  setRightTab: (tab: 'pdf' | 'map' | 'wiki' | 'chat' | 'quiz' | 'note' | 'transcript' | 'comments') => void
}

export function MarkdownHeader({
  currentTask,
  isMultiVersion,
  currentVerId,
  setCurrentVerId,
  noteStyles,
  onCopy,
  onDownload,
  rightTab,
  setRightTab,
}: NoteHeaderProps) {
  const [copied, setCopied] = useState(false)

  const tasks = useTaskStore(state => state.tasks)
  const currentTaskId = useTaskStore(state => state.currentTaskId)
  const setCurrentTask = useTaskStore(state => state.setCurrentTask)
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')

  const {
    courses,
    activeCourseId,
    taskCourseMap,
    courseSortMode,
    chapterSortMode,
    manualChapterOrder,
    setActiveCourse,
  } = useCourseStore()
  const sortedCourses = useMemo(
    () => sortCourses(courses, courseSortMode),
    [courses, courseSortMode],
  )
  const defaultCourseId = courses[0]?.id || 'kcsm'

  const activeCourse = useMemo(() => {
    const cid = (currentTaskId && taskCourseMap[currentTaskId]) || activeCourseId
    return sortedCourses.find(c => c.id === cid) || sortedCourses[0] || { id: 'kcsm', name: 'KCSM' }
  }, [currentTaskId, taskCourseMap, activeCourseId, sortedCourses])

  const courseChapters = useMemo(() => {
    const filtered = tasks.filter(t => {
      const cid = taskCourseMap[t.id]
      const resolved = cid && courses.some(c => c.id === cid) ? cid : defaultCourseId
      return resolved === activeCourse.id
    })
    return sortChapters(filtered, chapterSortMode, manualChapterOrder[activeCourse.id])
  }, [
    tasks,
    taskCourseMap,
    courses,
    defaultCourseId,
    activeCourse.id,
    chapterSortMode,
    manualChapterOrder,
  ])

  const currentIdx = useMemo(
    () => courseChapters.findIndex(t => t.id === currentTaskId),
    [courseChapters, currentTaskId],
  )

  const hasPrev = currentIdx > 0
  const hasNext = currentIdx >= 0 && currentIdx < courseChapters.length - 1

  const versions: VersionNote[] = Array.isArray(currentTask?.markdown)
    ? currentTask!.markdown
    : []

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    if (copied) {
      timer = setTimeout(() => setCopied(false), 2000)
    }
    return () => clearTimeout(timer)
  }, [copied])

  const handleCopy = () => {
    onCopy()
    setCopied(true)
  }

  const handleSwitchCourse = (courseId: string) => {
    setActiveCourse(courseId)
    const firstInCourse = tasks.find(t => {
      const cid = taskCourseMap[t.id]
      const resolved = cid && courses.some(c => c.id === cid) ? cid : defaultCourseId
      return resolved === courseId
    })
    if (firstInCourse) setCurrentTask(firstInCourse.id)
  }

  const getStyleLabel = (s?: string) => noteStyles.find(v => v.value === s)?.label || s || '默认'

  return (
    <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b bg-card/95 px-3 py-2 backdrop-blur-sm">
      {/* 左侧区域：课程切换 + 上一节/章节下拉/下一节 + 按需版本切换 */}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {/* 课程标签/选择器 */}
        {courses.length > 1 ? (
          <select
            value={activeCourse.id}
            onChange={e => handleSwitchCourse(e.target.value)}
            title="切换课程"
            className="h-7 rounded-md border border-primary/20 bg-primary-light px-2 text-xs font-semibold text-primary outline-none hover:bg-primary-light/70 focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {courses.map(c => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        ) : (
          <span className="inline-flex h-7 items-center gap-1 rounded-md border border-primary/20 bg-primary-light px-2 text-xs font-semibold text-primary">
            <BookMarked className="h-3.5 w-3.5" />
            <span>{activeCourse.name}</span>
          </span>
        )}

        {/* 上一节 / 章节列表 / 下一节 */}
        <div className="flex items-center gap-0.5 rounded-md border border-border bg-muted p-0.5">
          <button
            type="button"
            disabled={!hasPrev}
            onClick={() => hasPrev && setCurrentTask(courseChapters[currentIdx - 1].id)}
            title="上一节"
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-card hover:text-foreground disabled:opacity-30"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>

          <select
            value={currentTaskId || ''}
            onChange={e => e.target.value && setCurrentTask(e.target.value)}
            title="快速切换章节"
            className="h-6 max-w-[240px] truncate rounded bg-transparent px-1.5 text-xs font-medium text-foreground outline-none focus:bg-white dark:focus:bg-card focus:ring-2 focus:ring-primary/20"
          >
            {courseChapters.length === 0 ? (
              <option value="">暂无章节</option>
            ) : (
              courseChapters.map((ch, idx) => (
                <option key={ch.id} value={ch.id}>
                  {idx + 1}. {ch.audioMeta.title || '未命名章节'}
                </option>
              ))
            )}
          </select>

          <button
            type="button"
            disabled={!hasNext}
            onClick={() => hasNext && setCurrentTask(courseChapters[currentIdx + 1].id)}
            title="下一节"
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-card hover:text-foreground disabled:opacity-30"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* 仅当同一章节存在 >=2 个版本时显示紧凑版本切换 */}
        {isMultiVersion && versions.length > 1 && (
          <Select value={currentVerId} onValueChange={setCurrentVerId}>
            <SelectTrigger className="h-7 w-auto gap-1 px-2 text-xs text-muted-foreground">
              <Layers className="h-3 w-3 text-muted-foreground/60" />
              <span>
                {(() => {
                  const idx = versions.findIndex(v => v.ver_id === currentVerId)
                  const cur = versions[idx]
                  return idx !== -1 ? `v${idx + 1} · ${getStyleLabel(cur?.style)}` : '版本'
                })()}
              </span>
            </SelectTrigger>
            <SelectContent>
              {versions.map((v, idx) => (
                <SelectItem key={v.ver_id} value={v.ver_id} className="text-xs">
                  {`v${idx + 1} · ${getStyleLabel(v.style)} (${v.model_name || '默认模型'})`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      {/* 右侧章节选项卡（配套 PDF / 思维导图 / 演进 Wiki / AI 对话 / 笔记正文 / 原文参照） */}
      <div className="flex flex-wrap items-center gap-1">
        <div className="mr-1 flex flex-wrap items-center gap-1 rounded-lg bg-muted p-1">
          <Button
            onClick={() => setRightTab('pdf')}
            variant="ghost"
            size="sm"
            title="查看或绑定当前章节专属的配套 PDF/PPTX 课件"
            className={`h-7 px-2.5 text-xs ${rightTab === 'pdf' ? 'bg-card text-primary shadow-sm' : ''}`}
          >
            <FileText className="mr-1 h-3.5 w-3.5" />
            <span>配套 PDF</span>
          </Button>
          <Button
            onClick={() => setRightTab('map')}
            variant="ghost"
            size="sm"
            title="当前章节的交互式思维导图（支持精简/中等/详细切换与视频自动跟随）"
            className={`h-7 px-2.5 text-xs ${rightTab === 'map' ? 'bg-card text-primary shadow-sm' : ''}`}
          >
            <BrainCircuit className="mr-1 h-3.5 w-3.5" />
            <span>思维导图</span>
          </Button>
          <Button
            onClick={() => setRightTab('wiki')}
            variant="ghost"
            size="sm"
            title="Obsidian 风格课程自演进知识库（支持双链跳转、随视频自动跟随、课件摄入、摄入台账与整库导出）"
            className={`h-7 px-2.5 text-xs ${rightTab === 'wiki' ? 'bg-card text-primary shadow-sm' : ''}`}
          >
            <BookOpen className="mr-1 h-3.5 w-3.5" />
            <span>演进 Wiki</span>
          </Button>
          <Button
            onClick={() => setRightTab('chat')}
            variant="ghost"
            size="sm"
            title="基于课程 LLM Wiki 与当前章节笔记的 AI 对话（也展示左侧视频暂停框选看图答疑结果）"
            className={`h-7 px-2.5 text-xs ${rightTab === 'chat' ? 'bg-card text-primary shadow-sm' : ''}`}
          >
            <MessageSquare className="mr-1 h-3.5 w-3.5" />
            <span>AI 对话</span>
          </Button>
          <Button
            onClick={() => setRightTab('quiz')}
            variant="ghost"
            size="sm"
            title="基于当前章节笔记与知识库生成 AI 随堂测验（自动判分并沉淀错题）"
            className={`h-7 px-2.5 text-xs ${rightTab === 'quiz' ? 'bg-card text-primary shadow-sm' : ''}`}
          >
            <ClipboardCheck className="mr-1 h-3.5 w-3.5" />
            <span>随堂测验</span>
          </Button>
          <Button
            onClick={() => setRightTab('note')}
            variant="ghost"
            size="sm"
            title="查看当前章节生成的结构化 Markdown 笔记（点击时间戳可跳转左侧视频）"
            className={`h-7 px-2.5 text-xs ${rightTab === 'note' ? 'bg-card text-primary shadow-sm' : ''}`}
          >
            <span>笔记正文</span>
          </Button>
          {isAdmin && (
            <Button
              onClick={() => setRightTab('transcript')}
              variant="ghost"
              size="sm"
              title="查看视频语音转写逐字稿（点击任意片段直接跳转到对应视频时间点，仅管理员可见）"
              className={`h-7 px-2.5 text-xs ${rightTab === 'transcript' ? 'bg-card text-primary shadow-sm' : ''}`}
            >
              <span>原文参照</span>
            </Button>
          )}
          <Button
            onClick={() => setRightTab('comments')}
            variant="ghost"
            size="sm"
            title="学员记录疑问与反馈（管理员可一键让 AI 总结课程与系统改进清单）"
            className={`h-7 px-2.5 text-xs ${rightTab === 'comments' ? 'bg-card text-primary shadow-sm' : ''}`}
          >
            <MessageCircle className="mr-1 h-3.5 w-3.5" />
            <span>评论</span>
          </Button>
        </div>

        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button onClick={handleCopy} variant="ghost" size="sm" className="h-7 px-2 text-xs">
                <Copy className="mr-1 h-3.5 w-3.5" />
                <span>{copied ? '已复制' : '复制'}</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>复制笔记 Markdown</TooltipContent>
          </Tooltip>
        </TooltipProvider>

        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button onClick={onDownload} variant="ghost" size="sm" className="h-7 px-2 text-xs">
                <Download className="mr-1 h-3.5 w-3.5" />
                <span>导出</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>下载为 Markdown 文件</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
    </div>
  )
}

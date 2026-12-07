import React, { FC, useEffect, useMemo, useRef, useState } from 'react'
import {
  SlidersHorizontal,
  X,
  LogOut,
  LayoutDashboard,
  Library,
  FilePlus2,
  PanelLeftClose,
  PanelLeftOpen,
  BookOpen,
  Plus,
  ArrowUpDown,
  Trash2,
  ChevronDown,
  ChevronRight,
  Bell,
  ChevronUp,
  Network,
  User,
  Search,
  GraduationCap,
} from 'lucide-react'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip.tsx'
import { useNavigate } from 'react-router-dom'
import { ScrollArea } from '@/components/ui/scroll-area.tsx'
import { useTaskStore } from '@/store/taskStore'
import { useCourseStore, sortCourses, type SortMode } from '@/store/courseStore'
import { useAuthStore } from '@/store/authStore'
import { BackgroundTaskCenterButton } from '@/components/ext/BackgroundTaskCenter'
import { NotificationCenterPanel } from '@/components/ext/NotificationCenter'
import { WikiKnowledgePanel } from '@/components/wiki/WikiKnowledgePanel'
import { CourseBindingBoard } from '@/components/ext/CourseBindingBoard'
import { useNotificationStore } from '@/store/notificationStore'
import toast from 'react-hot-toast'
import logo from '@/assets/icon.svg'
import { APP_NAME } from '@/config/brand'
import UserAvatar from '@/components/avatar/UserAvatar'
import ProfileSettingsDialog from '@/components/avatar/ProfileSettingsDialog'
import ThemeSegment from '@/components/ext/ThemeSegment'
import { GlobalSearchModal } from '@/components/learning/GlobalSearchModal'
import { LearningCenterPanel } from '@/components/learning/LearningCenterPanel'
import {
  fetchFlashcards,
  sendPresenceHeartbeat,
  sendPresenceOffline,
  type CrossModalSearchItem,
} from '@/services/learning'

const COURSE_BADGE_STYLES = [
  'bg-blue-600 text-white shadow-blue-200',
  'bg-indigo-600 text-white shadow-indigo-200',
  'bg-emerald-600 text-white shadow-emerald-200',
  'bg-amber-500 text-white shadow-amber-200',
  'bg-violet-600 text-white shadow-violet-200',
  'bg-rose-500 text-white shadow-rose-200',
]

const COURSE_SORT_ORDER: SortMode[] = ['manual', 'name_asc', 'name_desc', 'time_asc', 'time_desc']
const COURSE_SORT_LABELS: Record<SortMode, string> = {
  manual: '手动排序',
  name_asc: '名称 A→Z',
  name_desc: '名称 Z→A',
  time_asc: '时间 早→晚',
  time_desc: '时间 晚→早',
}

interface IProps {
  NoteForm: React.ReactNode
  Preview: React.ReactNode
  History: React.ReactNode
}

type LeftDrawer = 'none' | 'form' | 'history'

const HomeLayout: FC<IProps> = ({ NoteForm, Preview, History }) => {
  const tasks = useTaskStore(state => state.tasks)
  const removeTask = useTaskStore(state => state.removeTask)
  const currentTask = useTaskStore(state => state.getCurrentTask())
  const setCurrentTask = useTaskStore(state => state.setCurrentTask)
  const user = useAuthStore(state => state.user)
  const logout = useAuthStore(state => state.logout)
  const isAdmin = user?.role === 'admin'

  // 用户菜单（消息中心全员 / 系统设置仅管理员）与消息中心抽屉开关
  const navigate = useNavigate()
  const notifItems = useNotificationStore(state => state.items)
  const unreadCount = useMemo(
    () => notifItems.reduce((acc, it) => (it.read ? acc : acc + 1), 0),
    [notifItems],
  )
  const [userMenuOpen, setUserMenuOpen] = useState(false)
  const [notifOpen, setNotifOpen] = useState(false)
  // 知识库全屏独立面板：HomePage 保持挂载，播放/后台任务不中断
  const [wikiPanelOpen, setWikiPanelOpen] = useState(false)
  const [wikiPanelCourse, setWikiPanelCourse] = useState<string | undefined>(undefined)
  // 看板「打开来源词条」回路携带的 slug；面板关闭即清空，避免下次重开误跳
  const [wikiPanelPage, setWikiPanelPage] = useState<string | undefined>(undefined)
  // 关联看板独立弹层：挂在根部，Wiki 抽屉关闭不影响看板存活
  const [boardCourse, setBoardCourse] = useState<string | null>(null)
  // 全局跨模态搜索弹窗（Ctrl+K）与学习中心全屏面板（FSRS 记忆卡片 / 错题本）
  const [searchOpen, setSearchOpen] = useState(false)
  const [learningOpen, setLearningOpen] = useState(false)
  const [learningInitialTab, setLearningInitialTab] = useState<'flashcards' | 'wrongbook'>('flashcards')
  const [dueCardCount, setDueCardCount] = useState(0)
  const [menuPos, setMenuPos] = useState<{ left: number; bottom: number } | null>(null)
  const userMenuBtnRef = useRef<HTMLButtonElement>(null)
  const userMenuRef = useRef<HTMLDivElement>(null)

  const toggleUserMenu = () => {
    if (userMenuOpen) {
      setUserMenuOpen(false)
      return
    }
    // fixed 定位避开导航滚动裁切：展开态菜单贴在用户卡上方，折叠态贴在图标右侧
    const rect = userMenuBtnRef.current?.getBoundingClientRect()
    if (rect) {
      setMenuPos(
        navCollapsed
          ? { left: rect.right + 8, bottom: window.innerHeight - rect.bottom }
          : { left: rect.left, bottom: window.innerHeight - rect.top + 8 },
      )
    }
    setUserMenuOpen(true)
  }

  useEffect(() => {
    if (!userMenuOpen) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (userMenuBtnRef.current?.contains(t) || userMenuRef.current?.contains(t)) return
      setUserMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setUserMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [userMenuOpen])

  // 章节 Wiki 页签的「全屏」按钮或句级溯源徽标派发打开独立面板（携带课程名与可选词条路径）
  useEffect(() => {
    const onOpenWiki = (e: Event) => {
      const detail = (e as CustomEvent<{ courseName?: string; page?: string }>).detail
      setWikiPanelCourse(detail?.courseName)
      setWikiPanelPage(detail?.page)
      setWikiPanelOpen(true)
    }
    window.addEventListener('bilinote-open-wiki-panel', onOpenWiki)
    return () => window.removeEventListener('bilinote-open-wiki-panel', onOpenWiki)
  }, [])

  // Wiki 页签「关联看板」按钮派发：在根部独立打开看板（不随 Wiki 抽屉卸载）
  useEffect(() => {
    const onOpenBoard = (e: Event) => {
      const detail = (e as CustomEvent<{ course?: string }>).detail
      setBoardCourse(detail?.course || 'kcsm')
    }
    window.addEventListener('bilinote-open-binding-board', onOpenBoard)
    return () => window.removeEventListener('bilinote-open-binding-board', onOpenBoard)
  }, [])

  // 全局 Ctrl+K / Cmd+K 唤起跨模态搜索 + 轻拉待复习卡片徽标
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen(v => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    const refreshDue = () => {
      fetchFlashcards({ due_only: true })
        .then(res => setDueCardCount(res.due_count || 0))
        .catch(() => {})
    }
    refreshDue()
    window.addEventListener('knote-flashcards-updated', refreshDue)
    return () => window.removeEventListener('knote-flashcards-updated', refreshDue)
  }, [])

  // 逐字段订阅：整店订阅会让任意课程状态（暂存/绑定/排序）变化都重渲染整个导航，
  // 是左侧操作卡顿的根因之一。
  const courses = useCourseStore(state => state.courses)
  const activeCourseId = useCourseStore(state => state.activeCourseId)
  const taskCourseMap = useCourseStore(state => state.taskCourseMap)
  const courseSortMode = useCourseStore(state => state.courseSortMode)
  const addCourse = useCourseStore(state => state.addCourse)
  const removeCourse = useCourseStore(state => state.removeCourse)
  const setActiveCourse = useCourseStore(state => state.setActiveCourse)
  const setCourseSortMode = useCourseStore(state => state.setCourseSortMode)

  // 在线心跳上报：挂载及每 30 秒上报当前学习课程/章节，供管理员查看实时在线情况
  useEffect(() => {
    if (!user) return
    const beat = () => {
      if (document.hidden) return
      const courseName = courses.find(c => c.id === activeCourseId)?.name || ''
      const chapterTitle = currentTask?.audioMeta?.title || ''
      const activity = learningOpen ? 'learning_center' : wikiPanelOpen ? 'wiki' : 'studying'
      void sendPresenceHeartbeat({
        course: courseName,
        chapter: chapterTitle,
        activity,
      })
    }
    beat()
    const timer = window.setInterval(beat, 30000)
    const onVis = () => {
      if (!document.hidden) beat()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [user, courses, activeCourseId, currentTask?.audioMeta?.title, learningOpen, wikiPanelOpen])

  const [creatingCourse, setCreatingCourse] = useState(false)
  const [newCourseName, setNewCourseName] = useState('')

  // 「课程与章节」下的课程分组默认展开；折叠状态记忆到 localStorage，
  // 支持点右侧箭头或双击菜单项收起，课程多的时候不用一直往下滚。
  const [courseGroupCollapsed, setCourseGroupCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('knote-nav-course-group-collapsed') === '1'
    } catch {
      return false
    }
  })
  const applyCourseGroupCollapsed = (next: boolean) => {
    setCourseGroupCollapsed(next)
    try {
      localStorage.setItem('knote-nav-course-group-collapsed', next ? '1' : '0')
    } catch {
      // ignore
    }
  }

  // 单击课程名展开/收起该课程下方的子菜单（新建章节入口），按课程记忆到 localStorage；
  // 双击课程名才选中课程并打开章节列表抽屉。
  // 与顶级菜单的收栏手势用各自独立的 200ms 单/双击判定 ref，互不干扰；
  // 连点两个不同课程时先补执行上一个的单击动作，不会被误判成双击。
  const [collapsedCourseIds, setCollapsedCourseIds] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem('knote-nav-course-collapsed-ids') || '[]')
      return Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : []
    } catch {
      return []
    }
  })
  const applyCollapsedCourses = (next: string[]) => {
    setCollapsedCourseIds(next)
    try {
      localStorage.setItem('knote-nav-course-collapsed-ids', JSON.stringify(next))
    } catch {
      // ignore
    }
  }
  const courseClickRef = useRef<{ key: string; timer: number; action: () => void } | null>(null)
  const handleCourseItemClick = (courseId: string, action: () => void, doubleAction: () => void) => {
    const pending = courseClickRef.current
    if (pending && pending.key === courseId) {
      window.clearTimeout(pending.timer)
      courseClickRef.current = null
      doubleAction()
      return
    }
    if (pending) {
      window.clearTimeout(pending.timer)
      courseClickRef.current = null
      pending.action()
    }
    courseClickRef.current = {
      key: courseId,
      action,
      timer: window.setTimeout(() => {
        courseClickRef.current = null
        action()
      }, 200),
    }
  }

  // 单击 / 双击互斥的定时器（key 记录点的是哪个菜单项，action 用于快速换菜单时补执行）
  const navClickRef = useRef<{ key: string; timer: number; action: () => void } | null>(null)

  const defaultCourseId = courses[0]?.id || 'kcsm'
  const sortedCourses = useMemo(
    () => sortCourses(courses, courseSortMode),
    [courses, courseSortMode],
  )

  const tasksByCourse = useMemo(() => {
    const map: Record<string, typeof tasks> = {}
    for (const c of courses) map[c.id] = []
    for (const t of tasks) {
      const cid = taskCourseMap[t.id]
      const targetId = cid && map[cid] ? cid : defaultCourseId
      if (!map[targetId]) map[targetId] = []
      map[targetId].push(t)
    }
    return map
  }, [courses, tasks, taskCourseMap, defaultCourseId])

  const activeCourse = useMemo(
    () => courses.find(c => c.id === activeCourseId) || courses[0],
    [courses, activeCourseId],
  )

  const handleCreateCourse = () => {
    const name = newCourseName.trim()
    if (!name) return
    addCourse(name)
    setNewCourseName('')
    setCreatingCourse(false)
    setCurrentTask(null)
    setActiveDrawer('history')
  }

  // 选中课程：当前任务不属于目标课程时退出编辑态，避免表单残留
  // 旧任务的「重新生成」按钮与锁灰的平台/视频输入。
  const handleSelectCourse = (courseId: string) => {
    setActiveCourse(courseId)
    if (!currentTask?.id) return
    const owner = taskCourseMap[currentTask.id] || courses[0]?.id
    if (owner !== courseId) setCurrentTask(null)
  }

  // 课程条目下方的「新建章节」：先选中该课程再打开新建表单，
  // 保证章节归属正确；对同一课程再点一次则收起表单。
  const handleCreateChapter = (courseId: string) => {
    if (activeDrawer === 'form' && activeCourse?.id === courseId) {
      setActiveDrawer('none')
      return
    }
    setActiveCourse(courseId)
    // 新建章节必须清空当前任务，否则表单沿用旧任务进入「重新生成」编辑态，
    // 导致平台/视频输入被锁灰、按钮误显示「重新生成」。
    setCurrentTask(null)
    setActiveDrawer('form')
  }

  const handleCycleCourseSort = () => {
    const idx = COURSE_SORT_ORDER.indexOf(courseSortMode)
    const next = COURSE_SORT_ORDER[(idx + 1) % COURSE_SORT_ORDER.length]
    setCourseSortMode(next)
    toast.success(`课程排序：${COURSE_SORT_LABELS[next]}`)
  }

  const handleDeleteCourse = (
    e: React.MouseEvent,
    course: { id: string; name: string },
    chapters: typeof tasks,
  ) => {
    e.stopPropagation()
    if (!isAdmin) return

    if (courses.length <= 1) {
      if (chapters.length === 0) {
        toast.error('至少需要保留一个默认课程')
        return
      }
      if (
        !window.confirm(
          `「${course.name}」是当前唯一课程，确定一键清空其下全部 ${chapters.length} 个章节吗？此操作不可恢复。`,
        )
      ) {
        return
      }
      chapters.forEach(t => removeTask(t.id))
      toast.success(`已清空课程「${course.name}」下的 ${chapters.length} 个章节`)
      return
    }

    const msg =
      chapters.length > 0
        ? `确定一键删除课程「${course.name}」及其下的 ${chapters.length} 个章节吗？此操作不可恢复。`
        : `确定删除课程「${course.name}」吗？`
    if (!window.confirm(msg)) return

    chapters.forEach(t => removeTask(t.id))
    removeCourse(course.id)
    toast.success(`已删除课程「${course.name}」`)
  }

  // 管理员无任务时默认展开新建表单；学员始终不展开新建表单，默认聚焦课程学习
  const [activeDrawer, setActiveDrawer] = useState<LeftDrawer>(() =>
    isAdmin && !currentTask ? 'form' : 'none',
  )
  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('knote-left-drawer-width'))
      if (saved >= 240 && saved <= 560) return saved
    } catch {
      // ignore
    }
    return 320
  })
  // 左侧导航栏：折叠状态 + 可拖动宽度
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('knote-nav-collapsed') === '1'
    } catch {
      return false
    }
  })
  const [navWidth, setNavWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('knote-nav-width'))
      if (saved >= 160 && saved <= 320) return saved
    } catch {
      // ignore
    }
    return 208
  })
  const navDraggingRef = useRef(false)

  const toggleNav = () => {
    setNavCollapsed(prev => {
      const next = !prev
      try {
        localStorage.setItem('knote-nav-collapsed', next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }

  const startNavResize = (e: React.MouseEvent) => {
    e.preventDefault()
    navDraggingRef.current = true
    const startX = e.clientX
    const startW = navWidth

    const onMove = (ev: MouseEvent) => {
      if (!navDraggingRef.current) return
      const next = Math.min(320, Math.max(160, startW + (ev.clientX - startX)))
      setNavWidth(next)
    }

    const onUp = (ev: MouseEvent) => {
      navDraggingRef.current = false
      const finalW = Math.min(320, Math.max(160, startW + (ev.clientX - startX)))
      try {
        localStorage.setItem('knote-nav-width', String(finalW))
      } catch {
        // ignore
      }
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const draggingRef = useRef(false)

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault()
    draggingRef.current = true
    const startX = e.clientX
    const startW = drawerWidth

    const onMove = (ev: MouseEvent) => {
      if (!draggingRef.current) return
      const next = Math.min(560, Math.max(240, startW + (ev.clientX - startX)))
      setDrawerWidth(next)
    }

    const onUp = (ev: MouseEvent) => {
      draggingRef.current = false
      const finalW = Math.min(560, Math.max(240, startW + (ev.clientX - startX)))
      try {
        localStorage.setItem('knote-left-drawer-width', String(finalW))
      } catch {
        // ignore
      }
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const toggleDrawer = (drawer: 'form' | 'history') => {
    const opening = activeDrawer !== drawer
    // 打开新建表单时清空当前任务，避免沿用旧任务进入「重新生成」编辑态
    if (drawer === 'form' && opening) setCurrentTask(null)
    setActiveDrawer(opening ? drawer : 'none')
  }

  // 侧边栏菜单项：单击执行常规动作，双击把整个左侧导航收成图标栏。
  // 用 200ms 定时器区分单双击，避免双击时「先打开再关掉」的闪动；
  // 定时器带 key，连续点两个不同菜单不会被误判成双击。
  const handleNavItemClick = (key: string, action: () => void) => {
    const pending = navClickRef.current
    if (pending && pending.key === key) {
      window.clearTimeout(pending.timer)
      navClickRef.current = null
      toggleNav()
      return
    }
    if (pending) {
      // 迅速换到另一个菜单：先把上一个动作补执行，避免这一下点击被吞掉
      window.clearTimeout(pending.timer)
      navClickRef.current = null
      pending.action()
    }
    navClickRef.current = {
      key,
      action,
      timer: window.setTimeout(() => {
        navClickRef.current = null
        action()
      }, 200),
    }
  }

  // 章节列表抽屉折叠状态（持久化到 localStorage）
  const [historyCollapsed, setHistoryCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('knote-history-collapsed') === '1'
    } catch {
      return false
    }
  })

  const toggleHistoryCollapsed = () => {
    setHistoryCollapsed(prev => {
      const next = !prev
      try {
        localStorage.setItem('knote-history-collapsed', next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background">
      <ProfileSettingsDialog />
      {/* 左侧分组导航栏：工作台 / 管理 分组 + 图标文字 + 柔和选中态，可折叠可拖动 */}
      <nav
        style={{ width: navCollapsed ? 60 : navWidth }}
        className={`relative flex shrink-0 flex-col border-r border-border bg-card py-3 transition-[width] duration-200 ${navCollapsed ? 'items-center px-2' : ''}`}
      >
        {/* Logo + 折叠按钮 */}
        <div className={`flex items-center ${navCollapsed ? 'flex-col gap-2' : 'gap-2.5 px-4'} pb-3`}>
          <div className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white shadow-sm">
            <img src={logo} alt={APP_NAME} className="h-5 w-5 object-contain" />
          </div>
          {!navCollapsed && (
            <>
              <span className="flex-1 text-sm font-semibold tracking-tight text-foreground">{APP_NAME}</span>
              <button
                type="button"
                onClick={toggleNav}
                title="折叠导航栏"
                className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <PanelLeftClose className="h-4 w-4" />
              </button>
            </>
          )}
        </div>

        {navCollapsed && (
          <button
            type="button"
            onClick={toggleNav}
            title="展开导航栏"
            className="mb-2 flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
        )}

        <div className={`flex flex-1 flex-col gap-0.5 overflow-y-auto ${navCollapsed ? 'w-full items-center' : 'px-2.5'}`}>
          {/* 工作台分组 */}
          {!navCollapsed && (
            <div className="px-2 pb-1 pt-2 text-[11px] font-medium text-muted-foreground/70">工作台</div>
          )}

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => handleNavItemClick('workspace', () => setActiveDrawer('none'))}
                  className={`group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                    activeDrawer === 'none'
                      ? 'bg-primary-light text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {activeDrawer === 'none' && (
                    <span className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r bg-primary" />
                  )}
                  <LayoutDashboard className="h-[18px] w-[18px] shrink-0" />
                  <span className={navCollapsed ? 'hidden' : ''}>学习工作区</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">聚焦视频播放 + Wiki + AI 对话</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <div
                  className={`group relative flex w-full items-center rounded-lg transition-colors ${
                    activeDrawer === 'history'
                      ? 'bg-primary-light text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {activeDrawer === 'history' && (
                    <span className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r bg-primary" />
                  )}
                  <button
                    type="button"
                    onClick={() => handleNavItemClick('courses', () => toggleDrawer('history'))}
                    className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <Library className="h-[18px] w-[18px] shrink-0" />
                    <span className={`truncate ${navCollapsed ? 'hidden' : ''}`}>课程与章节</span>
                  </button>
                  {!navCollapsed && (
                    <button
                      type="button"
                      onClick={e => {
                        e.stopPropagation()
                        applyCourseGroupCollapsed(!courseGroupCollapsed)
                      }}
                      title={courseGroupCollapsed ? '展开课程分组' : '折叠课程分组'}
                      aria-label={courseGroupCollapsed ? '展开课程分组' : '折叠课程分组'}
                      aria-expanded={!courseGroupCollapsed}
                      className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-black/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {courseGroupCollapsed ? (
                        <ChevronRight className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}
                </div>
              </TooltipTrigger>
              <TooltipContent side="right">课程与章节列表（双击菜单项折叠 / 展开导航栏）</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          {/* 嵌套在「课程与章节」下方的顶级课程目录（可折叠） */}
          {!navCollapsed && !courseGroupCollapsed ? (
            <div className="mb-1 ml-3 mt-0.5 flex flex-col gap-0.5 border-l border-border/80 pl-2">
              {sortedCourses.map((course, idx) => {
                const chapters = tasksByCourse[course.id] || []
                const isActiveCourse = activeCourseId === course.id
                const badgeStyle = COURSE_BADGE_STYLES[idx % COURSE_BADGE_STYLES.length]
                return (
                  <React.Fragment key={course.id}>
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() =>
                        handleCourseItemClick(
                          course.id,
                          // 单击：展开/收起课程子菜单
                          () =>
                            applyCollapsedCourses(
                              collapsedCourseIds.includes(course.id)
                                ? collapsedCourseIds.filter(id => id !== course.id)
                                : [...collapsedCourseIds, course.id],
                            ),
                          // 双击：选中课程并显示章节列表
                          () => {
                            handleSelectCourse(course.id)
                            setActiveDrawer('history')
                            setHistoryCollapsed(false)
                          },
                        )
                      }
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          handleSelectCourse(course.id)
                          setActiveDrawer('history')
                          setHistoryCollapsed(false)
                        }
                      }}
                      title={`${course.name}（共 ${chapters.length} 节章节，单击展开/收起菜单，双击显示章节列表）`}
                      className={`group flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-[13px] transition-colors select-none ${
                        isActiveCourse
                          ? 'bg-primary-light/80 font-medium text-primary'
                          : 'text-slate-600 dark:text-muted-foreground hover:bg-accent hover:text-foreground'
                      }`}
                    >
                      <span
                        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md shadow-2xs ${badgeStyle}`}
                      >
                        <BookOpen className="h-3.5 w-3.5" />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{course.name}</span>

                      {/* 子菜单折叠指示：单击课程名切换，管理员悬停时让位给操作按钮 */}
                      <ChevronDown
                        className={`h-3 w-3 shrink-0 text-slate-400 dark:text-muted-foreground transition-transform ${
                          collapsedCourseIds.includes(course.id) ? '-rotate-90' : ''
                        } ${isAdmin ? 'group-hover:hidden' : ''}`}
                      />

                      {/* 章节数量徽章（管理员悬停时让位给操作按钮） */}
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          isActiveCourse
                            ? 'bg-primary/15 text-primary'
                            : 'bg-slate-100 dark:bg-muted text-slate-500 dark:text-muted-foreground'
                        } ${isAdmin ? 'group-hover:hidden' : ''}`}
                      >
                        {chapters.length}
                      </span>

                      {/* 管理员悬停操作：删除课程（上移/下移已移除，排序统一走顶部循环按钮） */}
                      {isAdmin && (
                        <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                          <button
                            type="button"
                            onClick={e => handleDeleteCourse(e, course, chapters)}
                            title={
                              courses.length <= 1
                                ? '清空当前课程所有章节（管理员）'
                                : '删除课程及下属章节（管理员）'
                            }
                            className="flex h-6 w-6 items-center justify-center rounded text-slate-400 dark:text-muted-foreground transition-colors hover:bg-red-50 dark:hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                    </div>

                    {/* 新建章节嵌套在课程下方：点击即选中该课程并打开新建表单；课程折叠时隐藏 */}
                    {isAdmin && !collapsedCourseIds.includes(course.id) && (
                      <button
                        type="button"
                        onClick={() => handleCreateChapter(course.id)}
                        title={`在「${course.name}」下新建章节（支持单个链接/视频与批量导入）`}
                        className={`ml-7 flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                          activeDrawer === 'form' && activeCourse?.id === course.id
                            ? 'bg-primary-light text-primary'
                            : 'text-slate-500 dark:text-muted-foreground hover:bg-accent hover:text-primary'
                        }`}
                      >
                        <FilePlus2 className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">新建章节</span>
                      </button>
                    )}
                  </React.Fragment>
                )
              })}

              {/* 新建课程与课程条目同一列表层级：同缩进/行高/图标字号规格，
                  不再用分隔线与差异化底色做成外挂工具条；排序入口保留为同排尾部图标 */}
              {isAdmin && (
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => setCreatingCourse(v => !v)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setCreatingCourse(v => !v)
                    }
                  }}
                  title="新建一个课程"
                  className={`group flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-[13px] transition-colors select-none ${
                    creatingCourse
                      ? 'bg-primary-light/80 font-medium text-primary'
                      : 'text-slate-600 dark:text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-dashed border-slate-300 dark:border-border text-slate-500 dark:text-muted-foreground">
                    <Plus className="h-3.5 w-3.5" />
                  </span>
                  <span className="min-w-0 flex-1 truncate">新建课程</span>
                  <button
                    type="button"
                    onClick={e => {
                      e.stopPropagation()
                      handleCycleCourseSort()
                    }}
                    title={`切换课程排序（当前：${COURSE_SORT_LABELS[courseSortMode]}）`}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-400 dark:text-muted-foreground transition-colors hover:bg-slate-200/80 dark:hover:bg-accent/80 hover:text-slate-700 dark:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <ArrowUpDown className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {isAdmin && creatingCourse && (
                <div className="mt-1 flex items-center gap-1 rounded-md border border-primary/25 bg-primary-light/60 p-1">
                  <input
                    autoFocus
                    type="text"
                    placeholder="课程名，如 KCSM"
                    value={newCourseName}
                    onChange={e => setNewCourseName(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') handleCreateCourse()
                      if (e.key === 'Escape') {
                        setCreatingCourse(false)
                        setNewCourseName('')
                      }
                    }}
                    className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-xs outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
                  />
                  <button
                    type="button"
                    onClick={handleCreateCourse}
                    className="shrink-0 rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    确定
                  </button>
                </div>
              )}
            </div>
          ) : navCollapsed ? (
            <div className="my-0.5 flex flex-col items-center gap-1">
              {sortedCourses.map((course, idx) => {
                const chapters = tasksByCourse[course.id] || []
                const isActiveCourse = activeCourseId === course.id
                const badgeStyle = COURSE_BADGE_STYLES[idx % COURSE_BADGE_STYLES.length]
                return (
                  <TooltipProvider key={course.id}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => {
                            handleSelectCourse(course.id)
                            setActiveDrawer('history')
                            setHistoryCollapsed(false)
                          }}
                          className={`flex h-7 w-7 items-center justify-center rounded-md transition-all ${badgeStyle} ${
                            isActiveCourse ? 'ring-2 ring-primary/40 ring-offset-1' : 'opacity-80 hover:opacity-100'
                          }`}
                        >
                          <BookOpen className="h-3.5 w-3.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="right">
                        {course.name}（{chapters.length} 节）
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                )
              })}
              {isAdmin && (
                <>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => toggleDrawer('form')}
                          className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
                            activeDrawer === 'form'
                              ? 'bg-primary-light text-primary ring-1 ring-primary/30'
                              : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                          }`}
                        >
                          <FilePlus2 className="h-3.5 w-3.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="right">新建章节（当前课程，单个/批量导入）</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => {
                            toggleNav()
                            applyCourseGroupCollapsed(false)
                            setCreatingCourse(true)
                          }}
                          className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="right">新建课程</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </>
              )}
            </div>
          ) : null}

          {/* 全局跨模态搜索（Ctrl+K） */}
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => setSearchOpen(true)}
                  className="group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <Search className="h-[18px] w-[18px] shrink-0" />
                  <span className={navCollapsed ? 'hidden' : 'flex-1 text-left'}>全局搜索</span>
                  {!navCollapsed && (
                    <kbd className="rounded border border-border bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                      Ctrl+K
                    </kbd>
                  )}
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">跨模态全局搜索（Ctrl+K）：Wiki / 笔记 / 逐字稿 / 记忆卡片</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          {/* 知识库：全屏独立面板入口（与任务中心/消息中心同 z-50 覆盖层 precedent） */}
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() =>
                    handleNavItemClick('wiki', () => {
                      setWikiPanelCourse(undefined)
                      setWikiPanelOpen(true)
                    })
                  }
                  className={`group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                    wikiPanelOpen
                      ? 'bg-primary-light text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {wikiPanelOpen && (
                    <span className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r bg-primary" />
                  )}
                  <BookOpen className="h-[18px] w-[18px] shrink-0" />
                  <span className={navCollapsed ? 'hidden' : ''}>知识库</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">知识库独立面板（全屏，不中断视频播放）</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          {/* 关联看板：独立画布弹层入口（自 Wiki 工具栏迁至导航，不必先开知识库） */}
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() =>
                    handleNavItemClick('board', () => {
                      const active = courses.find(c => c.id === activeCourseId)?.name
                      setBoardCourse(active || courses[0]?.name || 'kcsm')
                    })
                  }
                  className={`group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                    boardCourse !== null
                      ? 'bg-primary-light text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {boardCourse !== null && (
                    <span className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r bg-primary" />
                  )}
                  <Network className="h-[18px] w-[18px] shrink-0" />
                  <span className={navCollapsed ? 'hidden' : ''}>关联看板</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">关联看板：视频与课件绑定全貌与摄入状态（独立画布）</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          {/* 学习中心：FSRS 记忆卡片与错题本 */}
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() =>
                    handleNavItemClick('learning', () => {
                      setLearningInitialTab('flashcards')
                      setLearningOpen(true)
                    })
                  }
                  className={`group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                    learningOpen
                      ? 'bg-primary-light text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {learningOpen && (
                    <span className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r bg-primary" />
                  )}
                  <GraduationCap className="h-[18px] w-[18px] shrink-0" />
                  <span className={navCollapsed ? 'hidden' : 'flex-1 text-left'}>学习中心</span>
                  {!navCollapsed && dueCardCount > 0 && (
                    <span className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                      {dueCardCount > 99 ? '99+' : dueCardCount}
                    </span>
                  )}
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">学习中心：FSRS 间隔重复记忆卡片与错题本</TooltipContent>
            </Tooltip>
          </TooltipProvider>

        </div>

        {/* 底部：任务中心（唯一任务入口，含原本地批量队列） + 用户菜单（消息中心/系统设置/退出登录） */}
        <div className={`mt-2 flex flex-col gap-1 border-t border-border pt-2 ${navCollapsed ? 'w-full items-center px-0' : 'px-2.5'}`}>
          {/* 任务中心仅管理员可见：学员不渲染入口与面板（含其轮询/通知） */}
          {isAdmin && (
            <div className={navCollapsed ? 'flex justify-center' : 'w-full'}>
              <BackgroundTaskCenterButton collapsed={navCollapsed} />
            </div>
          )}
          <div className={navCollapsed ? 'flex justify-center' : 'w-full'}>
            <button
              ref={userMenuBtnRef}
              type="button"
              onClick={toggleUserMenu}
              title={unreadCount > 0 ? `${user?.name}（消息中心 ${unreadCount} 条未读）` : user?.name}
              className={`relative flex items-center gap-2.5 rounded-lg transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                navCollapsed ? 'h-9 w-9 justify-center' : 'w-full px-2.5 py-2'
              } ${userMenuOpen ? 'bg-accent' : ''}`}
            >
              <UserAvatar avatar={user?.avatar} role={user?.role} className="h-7 w-7" />
              {!navCollapsed && (
                <>
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block truncate text-[12px] font-medium text-foreground" title={user?.name}>{user?.name}</span>
                    <span className="block text-[10px] text-muted-foreground">{isAdmin ? '管理员' : '学员'}</span>
                  </span>
                  <ChevronUp className={`h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-muted-foreground transition-transform ${userMenuOpen ? '' : 'rotate-180'}`} />
                </>
              )}
              {navCollapsed && unreadCount > 0 && (
                <span className="absolute -top-0.5 -right-0.5 inline-flex min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 py-0 text-[9px] leading-4 font-semibold text-white">
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              )}
            </button>
          </div>
          {userMenuOpen && menuPos && (
            <div
              ref={userMenuRef}
              style={{ left: menuPos.left, bottom: menuPos.bottom }}
              className="fixed z-50 w-56 rounded-lg border border-border bg-white dark:bg-popover p-1 shadow-lg"
            >
              {/* 主题三档分段控件（跟随系统/浅色/深色），置顶对齐参照设计 */}
              <ThemeSegment />
              <div className="my-1 border-t border-border" />
              <button
                type="button"
                onClick={() => {
                  setUserMenuOpen(false)
                  setNotifOpen(true)
                }}
                className="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-[13px] font-medium text-slate-700 dark:text-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent"
              >
                <span className="flex items-center gap-2">
                  <Bell className={`h-4 w-4 ${unreadCount > 0 ? 'text-blue-600 dark:text-blue-400' : 'text-slate-500 dark:text-muted-foreground'}`} />
                  消息中心
                </span>
                {unreadCount > 0 && (
                  <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    {unreadCount > 99 ? '99+' : unreadCount}
                  </span>
                )}
              </button>
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setUserMenuOpen(false)
                    navigate('/settings')
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-[13px] font-medium text-slate-700 dark:text-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent"
                >
                  <SlidersHorizontal className="h-4 w-4 text-slate-500 dark:text-muted-foreground" />
                  系统设置
                </button>
              )}
              {/* 个人资料入口：改名/预设头像/上传 */}
              <button
                type="button"
                onClick={() => {
                  setUserMenuOpen(false)
                  window.dispatchEvent(new CustomEvent('knote-open-profile'))
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-[13px] font-medium text-slate-700 dark:text-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent"
              >
                <User className="h-4 w-4 text-slate-500 dark:text-muted-foreground" />
                个人资料
              </button>
              {/* 退出登录并入用户菜单：与用户名集成，不再单独占一行 */}
              <div className="my-1 border-t border-border" />
              <button
                type="button"
                onClick={() => {
                  setUserMenuOpen(false)
                  void sendPresenceOffline()
                  logout()
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-[13px] font-medium text-red-600 dark:text-red-400 transition-colors hover:bg-red-50 dark:hover:bg-red-500/10"
              >
                <LogOut className="h-4 w-4" />
                退出登录
              </button>
            </div>
          )}
        </div>

        {/* 右侧拖动条（展开态可拖动调宽） */}
        {!navCollapsed && (
          <div
            onMouseDown={startNavResize}
            title="按住左右拖动调整导航栏宽度"
            className="group absolute top-0 right-0 z-30 flex h-full w-1.5 cursor-col-resize items-center justify-center transition-colors hover:bg-primary/40"
          >
            <div className="h-8 w-0.5 rounded-full bg-border group-hover:bg-primary/60" />
          </div>
        )}
      </nav>

      {/* 按需展开的左侧抽屉（前端表单 或 课程与章节），章节列表支持折叠与拖拽调宽 */}
      {activeDrawer === 'history' && historyCollapsed ? (
        <aside className="flex w-11 shrink-0 flex-col items-center border-r border-border bg-card py-2.5 shadow-sm">
          <button
            type="button"
            onClick={toggleHistoryCollapsed}
            title="展开章节列表"
            className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={toggleHistoryCollapsed}
            title="点击展开章节列表"
            className="mt-3 flex flex-1 flex-col items-center gap-2 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <span className="tracking-widest [writing-mode:vertical-rl]">章节列表</span>
            {activeCourse && (
              <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                {(tasksByCourse[activeCourse.id] || []).length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setActiveDrawer('none')}
            title="收起侧栏"
            className="mt-2 flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </aside>
      ) : activeDrawer !== 'none' ? (
        <aside
          style={{ width: `${drawerWidth}px` }}
          className="relative flex shrink-0 flex-col border-r border-border bg-card shadow-sm"
        >
          <header className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
            <span className="truncate text-sm font-semibold text-foreground">
              {activeDrawer === 'form'
                ? '新建章节 & 前端设置'
                : activeCourse
                  ? `${activeCourse.name} · 章节列表`
                  : '课程与章节'}
            </span>
            <div className="flex items-center gap-0.5">
              {activeDrawer === 'history' && (
                <button
                  type="button"
                  onClick={toggleHistoryCollapsed}
                  className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  title="折叠章节列表"
                >
                  <PanelLeftClose className="h-4 w-4" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setActiveDrawer('none')}
                className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                title="收起侧栏"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </header>
          {/* Radix Viewport 内层默认 display:table 会按内容最大宽度撑开，抽屉拖窄时表单被裁切；改 block 让内容随抽屉宽度换行 */}
          <ScrollArea className="flex-1 overflow-auto [&>div>div]:!block">
            <div className={activeDrawer === 'form' ? 'min-w-0 p-3' : 'min-w-0'}>
              {activeDrawer === 'form' ? NoteForm : History}
            </div>
          </ScrollArea>

          {/* 右侧拖拽调宽手柄 */}
          <div
            onMouseDown={startResize}
            title="按住左右拖动调整侧栏宽度"
            className="group absolute top-0 right-0 z-30 flex h-full w-1.5 cursor-col-resize items-center justify-center transition-colors hover:bg-primary/40"
          >
            <div className="h-8 w-0.5 rounded-full bg-border group-hover:bg-primary/60" />
          </div>
        </aside>
      ) : null}

      {/* 主工作区：占据全部剩余空间，聚焦「视频播放 + Wiki + AI 对话」 */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
        {Preview}
      </main>

      {/* 知识库全屏独立面板：由侧边栏「知识库」或章节页签全屏按钮唤起 */}
      <WikiKnowledgePanel
        open={wikiPanelOpen}
        initialCourse={wikiPanelCourse}
        initialPage={wikiPanelPage}
        onClose={() => {
          setWikiPanelOpen(false)
          setWikiPanelPage(undefined)
        }}
      />

      {/* 关联看板独立弹层（z-60，压在 Wiki 抽屉之上）：跳来源词条时关看板开面板 */}
      {boardCourse !== null && (
        <CourseBindingBoard
          courseName={boardCourse}
          onClose={() => setBoardCourse(null)}
          onOpenPage={slug => {
            setBoardCourse(null)
            setWikiPanelCourse(boardCourse)
            setWikiPanelPage(slug)
            setWikiPanelOpen(true)
          }}
        />
      )}

      {/* 消息中心右抽屉：由底部用户菜单唤起 */}
      <NotificationCenterPanel open={notifOpen} onClose={() => setNotifOpen(false)} />

      {/* 学习中心全屏独立面板：学情 / FSRS 记忆卡片 / 错题本 / AI 陪练 / 知识图谱 / 批注 */}
      <LearningCenterPanel
        open={learningOpen}
        initialTab={learningInitialTab}
        currentTaskId={currentTask?.id}
        currentCourse={courses.find(c => c.id === activeCourseId)?.name || 'kcsm'}
        currentChapterTitle={currentTask?.audioMeta?.title || ''}
        currentNoteContext={
          typeof currentTask?.markdown === 'string'
            ? currentTask.markdown
            : Array.isArray(currentTask?.markdown) && currentTask.markdown.length > 0
              ? currentTask.markdown[currentTask.markdown.length - 1]?.content || ''
              : ''
        }
        onOpenWikiPage={(path, course) => {
          setLearningOpen(false)
          setWikiPanelCourse(course || undefined)
          setWikiPanelPage(path)
          setWikiPanelOpen(true)
        }}
        onJumpVideo={(tid, sec) => {
          setLearningOpen(false)
          setCurrentTask(tid)
          window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent('bilinote-video-seek', { detail: sec }))
          }, 300)
        }}
        onClose={() => setLearningOpen(false)}
      />

      {/* 全局跨模态搜索弹窗（Ctrl+K） */}
      <GlobalSearchModal
        open={searchOpen}
        course={courses.find(c => c.id === activeCourseId)?.name || 'kcsm'}
        onClose={() => setSearchOpen(false)}
        onSelectItem={(item: CrossModalSearchItem) => {
          if (item.type === 'wiki') {
            setWikiPanelCourse(item.meta?.course || undefined)
            setWikiPanelPage(item.meta?.path || item.meta?.slug)
            setWikiPanelOpen(true)
          } else if (item.type === 'note' && item.meta?.task_id) {
            setCurrentTask(item.meta.task_id)
            window.dispatchEvent(new CustomEvent('bilinote-set-right-tab', { detail: { tab: 'note' } }))
          } else if (item.type === 'transcript' && item.meta?.task_id) {
            setCurrentTask(item.meta.task_id)
            const sec = Number(item.meta?.timestamp_sec || 0)
            window.setTimeout(() => {
              window.dispatchEvent(new CustomEvent('bilinote-video-seek', { detail: sec }))
            }, 300)
          } else if (item.type === 'flashcard') {
            setLearningInitialTab('flashcards')
            setLearningOpen(true)
          }
        }}
      />
    </div>
  )
}

export default HomeLayout

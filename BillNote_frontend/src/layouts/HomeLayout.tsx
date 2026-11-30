import React, { FC, useRef, useState } from 'react'
import {
  SlidersHorizontal,
  History as HistoryIcon,
  FilePlus2,
  X,
  LogOut,
  Shield,
  GraduationCap,
} from 'lucide-react'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip.tsx'
import { Link } from 'react-router-dom'
import { ScrollArea } from '@/components/ui/scroll-area.tsx'
import { useTaskStore } from '@/store/taskStore'
import { useAuthStore } from '@/store/authStore'
import logo from '@/assets/icon.svg'

interface IProps {
  NoteForm: React.ReactNode
  Preview: React.ReactNode
  History: React.ReactNode
}

type LeftDrawer = 'none' | 'form' | 'history'

const HomeLayout: FC<IProps> = ({ NoteForm, Preview, History }) => {
  const currentTask = useTaskStore(state => state.getCurrentTask())
  const user = useAuthStore(state => state.user)
  const logout = useAuthStore(state => state.logout)
  const isAdmin = user?.role === 'admin'

  // 管理员无任务时默认展开新建表单；学员始终不展开新建表单，默认聚焦课程学习
  const [activeDrawer, setActiveDrawer] = useState<LeftDrawer>(() =>
    isAdmin && !currentTask ? 'form' : 'none',
  )
  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('bilinote-left-drawer-width'))
      if (saved >= 240 && saved <= 560) return saved
    } catch {
      // ignore
    }
    return 320
  })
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
        localStorage.setItem('bilinote-left-drawer-width', String(finalW))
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
    setActiveDrawer(prev => (prev === drawer ? 'none' : drawer))
  }

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-slate-50">
      {/* 极窄常驻导航条：前端表单设置 / 生成历史 / 后端全局设置 */}
      <nav className="flex w-12 shrink-0 flex-col items-center justify-between border-r border-slate-200 bg-white py-3">
        <div className="flex flex-col items-center gap-3">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <div className="flex h-8 w-8 items-center justify-center overflow-hidden rounded-xl">
                  <img src={logo} alt="BiliNote" className="h-full w-full object-contain" />
                </div>
              </TooltipTrigger>
              <TooltipContent side="right">BiliNote</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          <div className="h-px w-6 bg-slate-200" />

          {isAdmin && (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => toggleDrawer('form')}
                    className={`flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
                      activeDrawer === 'form'
                        ? 'bg-blue-600 text-white shadow-xs'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    <FilePlus2 className="h-4 w-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">新建章节 / 前端参数设置（管理员）</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => toggleDrawer('history')}
                  className={`flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
                    activeDrawer === 'history'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <HistoryIcon className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">课程与章节</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>

        {/* 底部：管理员设置 + 角色身份 + 退出登录 */}
        <div className="flex flex-col items-center gap-2">
          {isAdmin && (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Link
                    to="/settings"
                    className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-blue-600"
                  >
                    <SlidersHorizontal className="h-4 w-4" />
                  </Link>
                </TooltipTrigger>
                <TooltipContent side="right">管理员后台设置（模型/存储/学员管理）</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <div
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold ${
                    isAdmin ? 'bg-violet-100 text-violet-700' : 'bg-emerald-100 text-emerald-700'
                  }`}
                >
                  {isAdmin ? <Shield className="h-4 w-4" /> : <GraduationCap className="h-4 w-4" />}
                </div>
              </TooltipTrigger>
              <TooltipContent side="right">
                {user?.name} ({isAdmin ? '管理员' : '学员'}) · {user?.email}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={logout}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600"
                >
                  <LogOut className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">退出登录</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </nav>

      {/* 按需展开的左侧抽屉（前端表单 或 课程与章节），右侧边支持鼠标拖拽调宽 */}
      {activeDrawer !== 'none' && (
        <aside
          style={{ width: `${drawerWidth}px` }}
          className="relative flex shrink-0 flex-col border-r border-slate-200 bg-white shadow-xs"
        >
          <header className="flex h-11 shrink-0 items-center justify-between border-b border-slate-100 px-3">
            <span className="text-sm font-semibold text-slate-700">
              {activeDrawer === 'form' ? '新建章节 & 前端设置' : '课程与章节'}
            </span>
            <button
              type="button"
              onClick={() => setActiveDrawer('none')}
              className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              title="收起侧栏"
            >
              <X className="h-4 w-4" />
            </button>
          </header>
          <ScrollArea className="flex-1 overflow-auto">
            <div className={activeDrawer === 'form' ? 'p-3' : ''}>
              {activeDrawer === 'form' ? NoteForm : History}
            </div>
          </ScrollArea>

          {/* 右侧拖拽调宽手柄 */}
          <div
            onMouseDown={startResize}
            title="按住左右拖动调整侧栏宽度"
            className="group absolute top-0 right-0 z-30 flex h-full w-1.5 cursor-col-resize items-center justify-center transition-colors hover:bg-blue-400/70"
          >
            <div className="h-8 w-0.5 rounded-full bg-slate-300 group-hover:bg-white" />
          </div>
        </aside>
      )}

      {/* 主工作区：占据全部剩余空间，聚焦「视频播放 + Wiki + AI 对话」 */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-white">
        {Preview}
      </main>
    </div>
  )
}

export default HomeLayout

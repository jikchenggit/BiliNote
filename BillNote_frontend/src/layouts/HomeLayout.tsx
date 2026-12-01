import React, { FC, useRef, useState } from 'react'
import {
  SlidersHorizontal,
  X,
  LogOut,
  Shield,
  GraduationCap,
  LayoutDashboard,
  Library,
  FilePlus2,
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
    <div className="flex h-screen w-screen overflow-hidden bg-background">
      {/* 左侧分组导航栏：工作台 / 管理 分组 + 图标文字 + 柔和选中态 */}
      <nav className="flex w-52 shrink-0 flex-col border-r border-border bg-card py-3">
        {/* Logo */}
        <div className="flex items-center gap-2.5 px-4 pb-3">
          <div className="flex h-8 w-8 items-center justify-center overflow-hidden rounded-lg bg-primary shadow-sm shadow-primary/30">
            <img src={logo} alt="BiliNote" className="h-5 w-5 object-contain invert" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-foreground">BiliNote</span>
        </div>

        <div className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-2.5">
          {/* 工作台分组 */}
          <div className="px-2 pb-1 pt-2 text-[11px] font-medium text-muted-foreground/70">工作台</div>

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => setActiveDrawer('none')}
                  className={`group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors ${
                    activeDrawer === 'none'
                      ? 'bg-primary-light text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {activeDrawer === 'none' && (
                    <span className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r bg-primary" />
                  )}
                  <LayoutDashboard className="h-[18px] w-[18px] shrink-0" />
                  <span>学习工作区</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">聚焦视频播放 + Wiki + AI 对话</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => toggleDrawer('history')}
                  className={`group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors ${
                    activeDrawer === 'history'
                      ? 'bg-primary-light text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {activeDrawer === 'history' && (
                    <span className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r bg-primary" />
                  )}
                  <Library className="h-[18px] w-[18px] shrink-0" />
                  <span>课程与章节</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">课程与章节列表</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          {isAdmin && (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => toggleDrawer('form')}
                    className={`group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors ${
                      activeDrawer === 'form'
                        ? 'bg-primary-light text-primary'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                    }`}
                  >
                    {activeDrawer === 'form' && (
                      <span className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r bg-primary" />
                    )}
                    <FilePlus2 className="h-[18px] w-[18px] shrink-0" />
                    <span>新建章节</span>
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">新建章节 / 前端参数设置（管理员）</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}

          {/* 管理分组 */}
          {isAdmin && (
            <>
              <div className="px-2 pb-1 pt-4 text-[11px] font-medium text-muted-foreground/70">管理</div>
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Link
                      to="/settings"
                      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <SlidersHorizontal className="h-[18px] w-[18px] shrink-0" />
                      <span>系统设置</span>
                    </Link>
                  </TooltipTrigger>
                  <TooltipContent side="right">管理员后台设置（模型/存储/学员管理）</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </>
          )}
        </div>

        {/* 底部：用户信息 + 退出 */}
        <div className="mt-2 flex flex-col gap-1 border-t border-border px-2.5 pt-2">
          <div className="flex items-center gap-2.5 rounded-lg px-2.5 py-2">
            <div
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                isAdmin ? 'bg-violet-100 text-violet-700' : 'bg-emerald-100 text-emerald-700'
              }`}
            >
              {isAdmin ? <Shield className="h-3.5 w-3.5" /> : <GraduationCap className="h-3.5 w-3.5" />}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12px] font-medium text-foreground">{user?.name}</div>
              <div className="text-[10px] text-muted-foreground">{isAdmin ? '管理员' : '学员'}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={logout}
            className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-red-50 hover:text-red-600"
          >
            <LogOut className="h-[18px] w-[18px] shrink-0" />
            <span>退出登录</span>
          </button>
        </div>
      </nav>

      {/* 按需展开的左侧抽屉（前端表单 或 课程与章节），右侧边支持鼠标拖拽调宽 */}
      {activeDrawer !== 'none' && (
        <aside
          style={{ width: `${drawerWidth}px` }}
          className="relative flex shrink-0 flex-col border-r border-border bg-card shadow-sm"
        >
          <header className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
            <span className="text-sm font-semibold text-foreground">
              {activeDrawer === 'form' ? '新建章节 & 前端设置' : '课程与章节'}
            </span>
            <button
              type="button"
              onClick={() => setActiveDrawer('none')}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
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
            className="group absolute top-0 right-0 z-30 flex h-full w-1.5 cursor-col-resize items-center justify-center transition-colors hover:bg-primary/40"
          >
            <div className="h-8 w-0.5 rounded-full bg-border group-hover:bg-white" />
          </div>
        </aside>
      )}

      {/* 主工作区：占据全部剩余空间，聚焦「视频播放 + Wiki + AI 对话」 */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
        {Preview}
      </main>
    </div>
  )
}

export default HomeLayout

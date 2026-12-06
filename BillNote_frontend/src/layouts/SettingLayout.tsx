import React, { useEffect } from 'react'
import { Outlet, useNavigate } from 'react-router-dom'
import { ArrowLeft, X } from 'lucide-react'
import logo from '@/assets/icon.svg'

interface ISettingLayoutProps {
  Menu: React.ReactNode
}

const SettingLayout = ({ Menu }: ISettingLayoutProps) => {
  const navigate = useNavigate()

  // 按 Esc 键快速关闭设置弹窗返回主界面
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') navigate('/')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [navigate])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-3 backdrop-blur-[2px] sm:p-6"
      onClick={() => navigate('/')}
    >
      {/* 居中弹出窗口，不打断底层视频与课程学习界面 */}
      <div
        className="flex h-[88vh] w-[94vw] max-w-[1180px] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-lg"
        onClick={e => e.stopPropagation()}
      >
        {/* 弹窗顶栏：明显的返回键 + 标题 + 关闭键 */}
        <header className="flex h-13 shrink-0 items-center justify-between border-b border-slate-200 dark:border-border bg-slate-50/80 dark:bg-background/80 px-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => navigate('/')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-foreground shadow-2xs transition-colors hover:border-primary/40 hover:bg-primary-light hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              title="返回课程学习主页 (Esc)"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>返回</span>
            </button>

            <div className="flex items-center gap-2">
              <div className="flex h-6 w-6 items-center justify-center overflow-hidden rounded-lg">
                <img src={logo} alt="logo" className="h-full w-full object-contain" />
              </div>
              <span className="text-sm font-bold text-slate-800 dark:text-foreground">Knote 系统设置</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => navigate('/')}
            title="关闭设置窗口 (Esc)"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-200/70 dark:hover:bg-accent/70 hover:text-slate-900 dark:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {/* 主体：左侧导航菜单 + 右侧设置内容 */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <aside className="flex w-[240px] shrink-0 flex-col border-r border-slate-200 dark:border-border bg-white dark:bg-card">
            <div className="flex-1 overflow-y-auto p-3">{Menu}</div>
          </aside>

          <main className="min-w-0 flex-1 overflow-y-auto bg-slate-50/50 dark:bg-background/50">
            <Outlet />
          </main>
        </div>
      </div>
    </div>
  )
}

export default SettingLayout

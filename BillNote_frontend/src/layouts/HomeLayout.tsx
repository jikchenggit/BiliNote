import React, { FC, useState } from 'react'
import {
  SlidersHorizontal,
  History as HistoryIcon,
  FilePlus2,
  X,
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
import logo from '@/assets/icon.svg'

interface IProps {
  NoteForm: React.ReactNode
  Preview: React.ReactNode
  History: React.ReactNode
}

type LeftDrawer = 'none' | 'form' | 'history'

const HomeLayout: FC<IProps> = ({ NoteForm, Preview, History }) => {
  const currentTask = useTaskStore(state => state.getCurrentTask())
  // 无任务时默认展开新建表单；已有笔记时默认收起，把主屏幕留给「视频播放 + Wiki + AI 对话」
  const [activeDrawer, setActiveDrawer] = useState<LeftDrawer>(() =>
    currentTask ? 'none' : 'form',
  )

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
              <TooltipContent side="right">新建笔记 / 前端参数设置</TooltipContent>
            </Tooltip>
          </TooltipProvider>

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

        {/* 底部：后端 / 全局设置 */}
        <div className="flex flex-col items-center gap-2">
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
              <TooltipContent side="right">后端与模型设置</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </nav>

      {/* 按需展开的左侧抽屉（前端表单 或 生成历史） */}
      {activeDrawer !== 'none' && (
        <aside className="flex w-72 shrink-0 flex-col border-r border-slate-200 bg-white shadow-xs">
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

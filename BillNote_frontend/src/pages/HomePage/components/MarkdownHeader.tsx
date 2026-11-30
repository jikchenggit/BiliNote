'use client'

import { useEffect, useState } from 'react'
import { Copy, Download, BrainCircuit, MessageSquare, BookOpen, FileText } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { Badge } from '@/components/ui/badge'

interface VersionNote {
  ver_id: string
  model_name?: string
  style?: string
  created_at?: string
}

interface NoteHeaderProps {
  currentTask?: {
    markdown: VersionNote[] | string
  }
  isMultiVersion: boolean
  currentVerId: string
  setCurrentVerId: (id: string) => void
  modelName: string
  style: string
  noteStyles: { value: string; label: string }[]
  onCopy: () => void
  onDownload: () => void
  createAt?: string | Date
  rightTab: 'pdf' | 'map' | 'wiki' | 'chat' | 'note' | 'transcript'
  setRightTab: (tab: 'pdf' | 'map' | 'wiki' | 'chat' | 'note' | 'transcript') => void
}

export function MarkdownHeader({
  currentTask,
  isMultiVersion,
  currentVerId,
  setCurrentVerId,
  modelName,
  style,
  noteStyles,
  onCopy,
  onDownload,
  createAt,
  rightTab,
  setRightTab,
}: NoteHeaderProps) {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let timer: NodeJS.Timeout
    if (copied) {
      timer = setTimeout(() => setCopied(false), 2000)
    }
    return () => clearTimeout(timer)
  }, [copied])

  const handleCopy = () => {
    onCopy()
    setCopied(true)
  }

  const styleName = noteStyles.find(v => v.value === style)?.label || style

  const reversedMarkdown: VersionNote[] = Array.isArray(currentTask?.markdown)
    ? [...currentTask!.markdown].reverse()
    : []

  const formatDate = (date: string | Date | undefined) => {
    if (!date) return ''
    const d = typeof date === 'string' ? new Date(date) : date
    if (isNaN(d.getTime())) return ''
    return d
      .toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
      .replace(/\//g, '-')
  }

  return (
    <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 border-b bg-white/95 px-4 py-2 backdrop-blur-sm">
      {/* 左侧区域：版本 + 标签 + 创建时间 */}
      <div className="flex flex-wrap items-center gap-3">
        {isMultiVersion && (
          <Select value={currentVerId} onValueChange={setCurrentVerId}>
            <SelectTrigger className="h-8 w-[160px] text-sm">
              <div className="flex items-center">
                {(() => {
                  const idx = currentTask?.markdown.findIndex(v => v.ver_id === currentVerId)
                  return idx !== -1 ? `版本（${currentVerId.slice(-6)}）` : ''
                })()}
              </div>
            </SelectTrigger>

            <SelectContent>
              {(currentTask?.markdown || []).map((v, idx) => {
                const shortId = v.ver_id.slice(-6)
                return (
                  <SelectItem key={v.ver_id} value={v.ver_id}>
                    {`版本（${shortId}）`}
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
        )}

        <Badge variant="secondary" className="bg-pink-100 text-pink-700 hover:bg-pink-200">
          {modelName}
        </Badge>
        <Badge variant="secondary" className="bg-cyan-100 text-cyan-700 hover:bg-cyan-200">
          {styleName}
        </Badge>

        {createAt && (
          <div className="text-muted-foreground text-sm">创建时间: {formatDate(createAt)}</div>
        )}
      </div>

      {/* 右侧章节选项卡（配套 PDF / 思维导图 / 演进 Wiki / AI 对话 / 笔记正文 / 原文参照） */}
      <div className="flex flex-wrap items-center gap-1">
        <div className="mr-2 flex flex-wrap items-center gap-0.5 rounded-lg bg-slate-100 p-0.5">
          <Button
            onClick={() => setRightTab('pdf')}
            variant={rightTab === 'pdf' ? 'default' : 'ghost'}
            size="sm"
            className={`h-7 px-2 text-xs ${rightTab === 'pdf' ? 'bg-emerald-600 text-white hover:bg-emerald-700' : ''}`}
          >
            <FileText className="mr-1 h-3.5 w-3.5" />
            <span>配套 PDF</span>
          </Button>
          <Button
            onClick={() => setRightTab('map')}
            variant={rightTab === 'map' ? 'default' : 'ghost'}
            size="sm"
            className="h-7 px-2 text-xs"
          >
            <BrainCircuit className="mr-1 h-3.5 w-3.5" />
            <span>思维导图</span>
          </Button>
          <Button
            onClick={() => setRightTab('wiki')}
            variant={rightTab === 'wiki' ? 'default' : 'ghost'}
            size="sm"
            className={`h-7 px-2 text-xs ${rightTab === 'wiki' ? 'bg-violet-600 text-white hover:bg-violet-700' : ''}`}
          >
            <BookOpen className="mr-1 h-3.5 w-3.5" />
            <span>演进 Wiki</span>
          </Button>
          <Button
            onClick={() => setRightTab('chat')}
            variant={rightTab === 'chat' ? 'default' : 'ghost'}
            size="sm"
            className="h-7 px-2 text-xs"
          >
            <MessageSquare className="mr-1 h-3.5 w-3.5" />
            <span>AI 对话</span>
          </Button>
          <Button
            onClick={() => setRightTab('note')}
            variant={rightTab === 'note' ? 'default' : 'ghost'}
            size="sm"
            className="h-7 px-2 text-xs"
          >
            <span>笔记正文</span>
          </Button>
          <Button
            onClick={() => setRightTab('transcript')}
            variant={rightTab === 'transcript' ? 'default' : 'ghost'}
            size="sm"
            className="h-7 px-2 text-xs"
          >
            <span>原文参照</span>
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

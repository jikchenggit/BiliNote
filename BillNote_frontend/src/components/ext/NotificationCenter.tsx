import React, { useMemo, useState } from 'react'
import {
  Bell,
  X,
  CheckCheck,
  Trash2,
  Video,
  BookOpen,
  Inbox,
} from 'lucide-react'
import {
  useNotificationStore,
  type NotificationItem,
  type NotificationKind,
} from '@/store/notificationStore'
import { useTaskStore } from '@/store/taskStore'

type FilterTab = 'all' | NotificationKind | 'archive'

const FILTER_TABS: { key: FilterTab; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'video', label: '视频笔记' },
  { key: 'wiki', label: '课件摄入' },
  { key: 'archive', label: '归档' },
]

export const NotificationCenterButton: React.FC<{ collapsed?: boolean }> = ({
  collapsed = false,
}) => {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<FilterTab>('all')

  const items = useNotificationStore(state => state.items)
  const archived = useNotificationStore(state => state.archived)
  const markAsRead = useNotificationStore(state => state.markAsRead)
  const markAllAsRead = useNotificationStore(state => state.markAllAsRead)
  const removeNotification = useNotificationStore(state => state.removeNotification)
  const clearAll = useNotificationStore(state => state.clearAll)
  const removeArchived = useNotificationStore(state => state.removeArchived)
  const clearArchived = useNotificationStore(state => state.clearArchived)

  const unreadCount = useMemo(
    () => items.reduce((acc, it) => (it.read ? acc : acc + 1), 0),
    [items],
  )

  const isArchiveView = filter === 'archive'

  const filteredItems = useMemo(() => {
    if (filter === 'archive') return archived
    if (filter === 'all') return items
    return items.filter(it => it.kind === filter)
  }, [items, archived, filter])

  const handleOpen = () => {
    setOpen(true)
  }

  const handleItemClick = (item: NotificationItem) => {
    if (!item.read) {
      markAsRead(item.id)
    }
    if (item.taskId) {
      useTaskStore.getState().setCurrentTask(item.taskId)
      setOpen(false)
    }
  }

  const badgeText = unreadCount > 99 ? '99+' : String(unreadCount)

  return (
    <>
      {collapsed ? (
        <button
          type="button"
          onClick={handleOpen}
          className="relative flex h-9 w-9 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          title={unreadCount > 0 ? `消息中心（${unreadCount} 条未读）` : '消息中心'}
        >
          <Bell className={`h-[18px] w-[18px] ${unreadCount > 0 ? 'text-blue-600' : 'text-slate-500'}`} />
          {unreadCount > 0 && (
            <span className="absolute -top-0.5 -right-0.5 inline-flex min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 py-0 text-[9px] leading-4 font-semibold text-white">
              {badgeText}
            </span>
          )}
        </button>
      ) : (
        <button
          type="button"
          onClick={handleOpen}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100"
          title="查看视频笔记生成与课件 Wiki 摄入成功消息"
        >
          <span className="flex items-center gap-2">
            <Bell className={`h-4 w-4 ${unreadCount > 0 ? 'text-blue-600' : 'text-slate-500'}`} />
            <span>消息中心</span>
          </span>
          {unreadCount > 0 ? (
            <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-semibold text-white">
              {badgeText}
            </span>
          ) : items.length > 0 ? (
            <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-slate-200 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
              {items.length}
            </span>
          ) : null}
        </button>
      )}

      {open && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/25 backdrop-blur-[1px]">
          <div className="flex-1" onClick={() => setOpen(false)} />
          <div className="flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-lg">
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between border-b border-slate-200 px-4 py-3">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-blue-600" />
                <h2 className="text-sm font-semibold text-slate-900">消息中心</h2>
                {unreadCount > 0 && (
                  <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-600">
                    {unreadCount} 条未读
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1">
                {unreadCount > 0 && !isArchiveView && (
                  <button
                    type="button"
                    onClick={markAllAsRead}
                    title="全部标为已读"
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                  >
                    <CheckCheck className="h-3.5 w-3.5" />
                    <span>全部已读</span>
                  </button>
                )}
                {(isArchiveView ? archived.length > 0 : items.length > 0) && (
                  <button
                    type="button"
                    onClick={isArchiveView ? clearArchived : clearAll}
                    title={isArchiveView ? '清空归档' : '清空消息'}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-red-50 hover:text-red-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>清空</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  title="关闭"
                  className="rounded-md p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* 分类过滤 */}
            <div className="flex shrink-0 items-center gap-1 border-b border-slate-100 bg-slate-50/70 px-4 py-2">
              {FILTER_TABS.map(tab => {
                const count =
                  tab.key === 'archive'
                    ? archived.length
                    : tab.key === 'all'
                      ? items.length
                      : items.filter(it => it.kind === tab.key).length
                const active = filter === tab.key
                return (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setFilter(tab.key)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      active
                        ? 'bg-white text-blue-600 shadow-xs ring-1 ring-slate-200'
                        : 'text-slate-600 hover:bg-white/70 hover:text-slate-900'
                    }`}
                  >
                    {tab.label}
                    {count > 0 && <span className="ml-1 text-[10px] opacity-70">({count})</span>}
                  </button>
                )
              })}
            </div>

            {/* 消息列表 */}
            <div className="flex-1 overflow-y-auto p-3">
              {filteredItems.length === 0 ? (
                <div className="flex h-48 flex-col items-center justify-center gap-2 text-xs text-slate-400">
                  <Inbox className="h-8 w-8 text-slate-300" />
                  <span>{isArchiveView ? '暂无归档消息' : '暂无通知消息'}</span>
                  <span className="text-[11px] text-slate-400/80">
                    {isArchiveView
                      ? '消息全部已读后会自动归档到这里，可随时回查'
                      : archived.length > 0
                        ? '已读消息已自动归档，可切换到「归档」页查看'
                        : '视频笔记生成与课件摄入完成后将在此汇总提示'}
                  </span>
                </div>
              ) : (
                <div className="space-y-2">
                  {filteredItems.map(item => {
                    const isVideo = item.kind === 'video'
                    const Icon = isVideo ? Video : BookOpen
                    const badgeClass = isVideo
                      ? 'bg-blue-50 text-blue-700'
                      : 'bg-emerald-50 text-emerald-700'
                    const badgeLabel = isVideo ? '视频笔记' : '课件摄入'

                    return (
                      <div
                        key={item.id}
                        onClick={() => handleItemClick(item)}
                        className={`group relative rounded-xl border p-3 transition-colors ${
                          item.taskId ? 'cursor-pointer' : ''
                        } ${
                          item.read
                            ? 'border-slate-200 bg-white hover:border-slate-300'
                            : 'border-blue-200 bg-blue-50/35 hover:border-blue-300'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="mb-1 flex flex-wrap items-center gap-1.5">
                              {!item.read && (
                                <span
                                  className="h-2 w-2 shrink-0 rounded-full bg-primary"
                                  title="未读"
                                />
                              )}
                              <span
                                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${badgeClass}`}
                              >
                                <Icon className="h-3 w-3" />
                                {badgeLabel}
                              </span>
                              {item.course && (
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                                  {item.course}
                                </span>
                              )}
                            </div>
                            <p className="truncate text-xs font-semibold text-slate-800" title={item.title}>
                              {item.title}
                            </p>
                            {item.detail && (
                              <p className="mt-1 line-clamp-2 text-[11px] text-slate-600">
                                {item.detail}
                              </p>
                            )}
                            <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-400">
                              <span>{item.createdAt}</span>
                              {item.taskId && (
                                <span className="text-blue-600 opacity-0 transition-opacity group-hover:opacity-100">
                                  点击查看章节 →
                                </span>
                              )}
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation()
                              if (isArchiveView) removeArchived(item.id)
                              else removeNotification(item.id)
                            }}
                            title="删除此消息"
                            className="shrink-0 rounded p-1 text-slate-300 opacity-0 transition-opacity hover:bg-slate-100 hover:text-slate-600 group-hover:opacity-100"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}

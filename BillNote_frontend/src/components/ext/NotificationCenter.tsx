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
import { useAuthStore } from '@/store/authStore'

type FilterTab = 'all' | NotificationKind | 'archive'

const FILTER_TABS: { key: FilterTab; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'video', label: '视频笔记' },
  { key: 'wiki', label: '课件摄入' },
  { key: 'archive', label: '归档' },
]

export const NotificationCenterPanel: React.FC<{ open: boolean; onClose: () => void }> = ({
  open,
  onClose,
}) => {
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

  const handleItemClick = (item: NotificationItem) => {
    if (!item.read) {
      markAsRead(item.id)
    }
    if (item.taskId) {
      // 凡有目标任务的消息一律跳任务中心定位高亮（成功/失败同口径）；
      // 看章节诉求由任务中心行内「查看笔记」按钮承担；
      // 学员无任务中心，仅已读关闭不跳转
      if (useAuthStore.getState().user?.role === 'admin') {
        window.dispatchEvent(
          new CustomEvent('bilinote-open-task-center', { detail: { taskId: item.taskId } }),
        )
      }
      onClose()
    }
  }

  return (
    <>
      {open && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/25 backdrop-blur-[1px]">
          <div className="flex-1" onClick={onClose} />
          <div className="flex h-full w-full max-w-md flex-col border-l border-slate-200 dark:border-border bg-white dark:bg-card shadow-lg">
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between border-b border-slate-200 dark:border-border px-4 py-3">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-foreground">消息中心</h2>
                {unreadCount > 0 && (
                  <span className="rounded-full bg-rose-50 dark:bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-600 dark:text-rose-400">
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
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-900 dark:hover:text-foreground"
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
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 dark:text-muted-foreground hover:bg-red-50 dark:hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>清空</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  title="关闭"
                  className="rounded-md p-1.5 text-slate-500 dark:text-muted-foreground transition-colors hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-800 dark:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* 分类过滤 */}
            <div className="flex shrink-0 items-center gap-1 border-b border-slate-100 dark:border-border bg-slate-50/70 dark:bg-background/70 px-4 py-2">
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
                        ? 'bg-white dark:bg-card text-blue-600 dark:text-blue-400 shadow-xs ring-1 ring-slate-200 dark:ring-border'
                        : 'text-slate-600 dark:text-muted-foreground hover:bg-white/70 dark:hover:bg-card/70 hover:text-slate-900 dark:hover:text-foreground'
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
                <div className="flex h-48 flex-col items-center justify-center gap-2 text-xs text-slate-400 dark:text-muted-foreground">
                  <Inbox className="h-8 w-8 text-slate-300 dark:text-muted-foreground" />
                  <span>{isArchiveView ? '暂无归档消息' : '暂无通知消息'}</span>
                  <span className="text-[11px] text-slate-400/80 dark:text-muted-foreground">
                    {isArchiveView
                      ? '消息全部已读后会自动归档到这里，可随时回查'
                      : archived.length > 0
                        ? '已读消息已自动归档，可切换到「归档」页查看'
                        : '视频笔记生成与课件摄入的完成 / 失败将在此汇总提示'}
                  </span>
                </div>
              ) : (
                <div className="space-y-2">
                  {filteredItems.map(item => {
                    const isVideo = item.kind === 'video'
                    const Icon = isVideo ? Video : BookOpen
                    const badgeClass = isVideo
                      ? 'bg-blue-50 dark:bg-blue-500/10 text-blue-700 dark:text-blue-400'
                      : 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                    const badgeLabel = isVideo ? '视频笔记' : '课件摄入'

                    return (
                      <div
                        key={item.id}
                        onClick={() => handleItemClick(item)}
                        className={`group relative rounded-xl border p-3 transition-colors ${
                          item.taskId ? 'cursor-pointer' : ''
                        } ${
                          item.read
                            ? 'border-slate-200 dark:border-border bg-white dark:bg-card hover:border-slate-300 dark:hover:border-border'
                            : item.failed
                              ? 'border-red-200 dark:border-red-500/30 bg-red-50/35 dark:bg-red-500/10 hover:border-red-300 dark:hover:border-red-500/30'
                              : 'border-blue-200 dark:border-blue-500/30 bg-blue-50/35 dark:bg-blue-500/10 hover:border-blue-300 dark:hover:border-blue-500/30'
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
                              {item.failed && (
                                <span className="rounded bg-red-100 dark:bg-red-500/10 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:text-red-400">
                                  失败
                                </span>
                              )}
                              {item.course && (
                                <span className="rounded bg-slate-100 dark:bg-muted px-1.5 py-0.5 text-[10px] text-slate-600 dark:text-muted-foreground">
                                  {item.course}
                                </span>
                              )}
                            </div>
                            <p className="truncate text-xs font-semibold text-slate-800 dark:text-foreground" title={item.title}>
                              {item.title}
                            </p>
                            {item.detail && (
                              <p
                                className={`mt-1 line-clamp-2 text-[11px] ${
                                  item.failed ? 'text-red-600 dark:text-red-400' : 'text-slate-600 dark:text-muted-foreground'
                                }`}
                              >
                                {item.detail}
                              </p>
                            )}
                            <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-400 dark:text-muted-foreground">
                              <span>{item.createdAt}</span>
                              {item.taskId && (
                                <span className="text-blue-600 dark:text-blue-400 opacity-0 transition-opacity group-hover:opacity-100">
                                  {item.failed ? '点击定位任务 →' : '点击查看章节 →'}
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
                            className="shrink-0 rounded p-1 text-slate-300 dark:text-muted-foreground opacity-0 transition-opacity hover:bg-slate-100 dark:hover:bg-accent hover:text-slate-600 dark:hover:text-muted-foreground group-hover:opacity-100"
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

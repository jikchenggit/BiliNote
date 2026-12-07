import { useEffect, useState } from 'react'
import {
  Flame,
  BookCheck,
  Award,
  Layers,
  AlertTriangle,
  Bookmark,
  Users,
  BarChart3,
  Radio,
  RefreshCw,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useAuthStore } from '@/store/authStore'
import {
  fetchAdminAnalytics,
  fetchMyAnalytics,
  fetchOnlineUsers,
  type AdminAnalyticsResponse,
  type MyAnalyticsResponse,
  type OnlineUsersResponse,
} from '@/services/learning'

function heatColor(count: number): string {
  if (count <= 0) return 'bg-muted/70'
  if (count === 1) return 'bg-emerald-200 dark:bg-emerald-900/60'
  if (count <= 3) return 'bg-emerald-400 dark:bg-emerald-700/80'
  return 'bg-emerald-600 dark:bg-emerald-500'
}

export function AnalyticsDashboard() {
  const isAdmin = useAuthStore(state => state.user?.role === 'admin')
  const [scope, setScope] = useState<'me' | 'admin'>('me')
  const [myData, setMyData] = useState<MyAnalyticsResponse | null>(null)
  const [adminData, setAdminData] = useState<AdminAnalyticsResponse | null>(null)
  const [onlineData, setOnlineData] = useState<OnlineUsersResponse | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setLoading(true)
    if (scope === 'me') {
      fetchMyAnalytics()
        .then(setMyData)
        .catch(e => toast.error(e instanceof Error ? e.message : '加载学情统计失败'))
        .finally(() => setLoading(false))
    } else {
      Promise.all([fetchAdminAnalytics(), fetchOnlineUsers()])
        .then(([adm, onl]) => {
          setAdminData(adm)
          setOnlineData(onl)
        })
        .catch(e => toast.error(e instanceof Error ? e.message : '加载班组大盘失败'))
        .finally(() => setLoading(false))
    }
  }, [scope])

  // 管理员大盘每 15 秒自动刷新在线学员状态
  useEffect(() => {
    if (!isAdmin || scope !== 'admin') return
    const timer = window.setInterval(() => {
      fetchOnlineUsers().then(setOnlineData).catch(() => {})
    }, 15000)
    return () => window.clearInterval(timer)
  }, [isAdmin, scope])

  return (
    <ScrollArea className="h-full [&>div>div]:!block">
      <div className="mx-auto max-w-5xl space-y-5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <BarChart3 className="h-4 w-4 text-primary" />
            <span>{scope === 'me' ? '我的学习仪表盘' : '管理员班组学情大盘'}</span>
          </div>
          {isAdmin && (
            <div className="flex items-center gap-1 rounded-lg border border-border bg-card p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setScope('me')}
                className={`rounded-md px-3 py-1 font-medium transition-colors ${
                  scope === 'me' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                个人学情
              </button>
              <button
                type="button"
                onClick={() => setScope('admin')}
                className={`flex items-center gap-1 rounded-md px-3 py-1 font-medium transition-colors ${
                  scope === 'admin' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Users className="h-3.5 w-3.5" />
                <span>班组教学大盘</span>
              </button>
            </div>
          )}
        </div>

        {loading && (
          <div className="py-12 text-center text-xs text-muted-foreground">正在加载学情数据…</div>
        )}

        {!loading && scope === 'me' && myData && (
          <>
            {/* KPI 卡片 */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {[
                {
                  label: '连续学习',
                  value: `${myData.summary.streak_days} 天`,
                  icon: Flame,
                  cls: 'text-orange-500',
                },
                {
                  label: '已学章节',
                  value: `${myData.summary.completed_chapters} 节`,
                  icon: BookCheck,
                  cls: 'text-emerald-500',
                },
                {
                  label: '测验均分',
                  value: `${myData.summary.avg_quiz_score} 分`,
                  icon: Award,
                  cls: 'text-blue-500',
                },
                {
                  label: '已掌握卡片',
                  value: `${myData.summary.flashcard_mastered}/${myData.summary.flashcard_total}`,
                  icon: Layers,
                  cls: 'text-violet-500',
                },
                {
                  label: '待攻克错题',
                  value: `${myData.summary.unmastered_wrong_count} 题`,
                  icon: AlertTriangle,
                  cls: 'text-rose-500',
                },
                {
                  label: '书签与批注',
                  value: `${myData.summary.annotation_count} 条`,
                  icon: Bookmark,
                  cls: 'text-amber-500',
                },
              ].map(card => (
                <div
                  key={card.label}
                  className="rounded-xl border border-border bg-card p-3.5 shadow-xs"
                >
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>{card.label}</span>
                    <card.icon className={`h-4 w-4 ${card.cls}`} />
                  </div>
                  <div className="mt-2 text-lg font-bold text-foreground">{card.value}</div>
                </div>
              ))}
            </div>

            {/* 近 30 天热力图 */}
            <div className="rounded-xl border border-border bg-card p-4">
              <div className="mb-3 flex items-center justify-between text-xs">
                <span className="font-semibold text-foreground">近 30 天学习活跃度</span>
                <span className="text-[11px] text-muted-foreground">
                  综合章节完成、测验、记忆复习、陪练与批注
                </span>
              </div>
              <div className="grid grid-cols-15 gap-1.5 sm:grid-cols-30">
                {myData.heatmap.map(day => (
                  <div
                    key={day.date}
                    title={`${day.date}：${day.count} 次学习动作`}
                    className={`h-5 rounded-sm transition-colors ${heatColor(day.count)}`}
                  />
                ))}
              </div>
            </div>

            {/* 测验趋势 + 薄弱知识点 */}
            <div className="grid gap-4 md:grid-cols-2">
              <div className="rounded-xl border border-border bg-card p-4">
                <div className="mb-3 text-xs font-semibold text-foreground">近期随堂测验趋势</div>
                {myData.quiz_trend.length === 0 ? (
                  <div className="py-8 text-center text-xs text-muted-foreground">
                    暂无已交卷测验记录
                  </div>
                ) : (
                  <div className="flex h-36 items-end gap-2 pt-4">
                    {myData.quiz_trend.map((q, i) => (
                      <div key={`${q.date}-${i}`} className="flex flex-1 flex-col items-center gap-1">
                        <span className="text-[10px] font-medium text-foreground">{q.score}</span>
                        <div className="flex h-24 w-full items-end rounded bg-muted/50">
                          <div
                            style={{ height: `${Math.max(8, q.score)}%` }}
                            title={`${q.chapter_title} (${q.date}): ${q.score}分`}
                            className={`w-full rounded ${
                              q.score >= 80
                                ? 'bg-emerald-500'
                                : q.score >= 60
                                  ? 'bg-blue-500'
                                  : 'bg-rose-500'
                            }`}
                          />
                        </div>
                        <span className="w-full truncate text-center text-[9px] text-muted-foreground">
                          {q.date.slice(5)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-border bg-card p-4">
                <div className="mb-3 text-xs font-semibold text-foreground">薄弱知识点排行</div>
                {myData.weak_concepts.length === 0 ? (
                  <div className="py-8 text-center text-xs text-muted-foreground">
                    暂无未掌握的薄弱知识点
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {myData.weak_concepts.map(wc => (
                      <div key={wc.concept} className="space-y-1 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="truncate font-medium text-foreground">{wc.concept}</span>
                          <span className="shrink-0 text-[11px] text-rose-500">
                            累计错 {wc.wrong_count} 次
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-rose-500"
                            style={{ width: `${Math.min(100, wc.wrong_count * 20)}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {!loading && scope === 'admin' && adminData && (
          <>
            {/* 实时在线学员监控面板 */}
            {onlineData && (
              <div className="rounded-xl border border-emerald-300/60 bg-emerald-50/30 p-4 dark:border-emerald-500/30 dark:bg-emerald-500/5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <Radio className="h-4 w-4 text-emerald-500 animate-pulse" />
                    <span>实时在线学员</span>
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                      当前在线 {onlineData.online_count} / {onlineData.total_users} 人
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      fetchOnlineUsers()
                        .then(d => {
                          setOnlineData(d)
                          toast.success('在线状态已刷新')
                        })
                        .catch(() => {})
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>刷新</span>
                  </button>
                </div>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {onlineData.items.map(u => (
                    <div
                      key={u.user_id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                            u.online ? 'bg-emerald-500 ring-2 ring-emerald-500/30' : 'bg-slate-300 dark:bg-slate-600'
                          }`}
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">{u.name}</span>
                            <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[9px] text-muted-foreground">
                              {u.role === 'admin' ? '管理员' : '学员'}
                            </span>
                          </div>
                          <div className="truncate text-[10px] text-muted-foreground">
                            {u.online
                              ? u.chapter
                                ? `正在学习：${u.course ? `${u.course} · ` : ''}${u.chapter}`
                                : u.course
                                  ? `正在浏览：${u.course}`
                                  : '在线活跃'
                              : u.last_seen_at
                                ? `离线 · 上次活跃 ${new Date(u.last_seen_at).toLocaleTimeString()}`
                                : '尚未上线'}
                          </div>
                        </div>
                      </div>
                      <span
                        className={`shrink-0 text-[10px] font-medium ${
                          u.online ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'
                        }`}
                      >
                        {u.online ? '在线' : '离线'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                { label: '活跃学员 / 总人数', value: `${adminData.overview.active_learners} / ${adminData.overview.total_learners}` },
                { label: '累计完课章节', value: `${adminData.overview.total_completed_chapters} 节` },
                { label: '全员测验均分', value: `${adminData.overview.avg_quiz_score} 分（${adminData.overview.total_quizzes} 次）` },
                { label: '全员待攻克错题', value: `${adminData.overview.total_wrong_unmastered} 题` },
              ].map(item => (
                <div key={item.label} className="rounded-xl border border-border bg-card p-3.5">
                  <div className="text-[11px] text-muted-foreground">{item.label}</div>
                  <div className="mt-1.5 text-base font-bold text-foreground">{item.value}</div>
                </div>
              ))}
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-border bg-card p-4">
                <div className="mb-3 text-xs font-semibold text-foreground">
                  全员高频错题知识点 Top 10
                </div>
                {adminData.top_weak_concepts.length === 0 ? (
                  <div className="py-8 text-center text-xs text-muted-foreground">暂无错题数据</div>
                ) : (
                  <div className="space-y-2 text-xs">
                    {adminData.top_weak_concepts.map((c, idx) => (
                      <div
                        key={c.concept}
                        className="flex items-center justify-between rounded-lg bg-muted/40 px-3 py-2"
                      >
                        <span className="truncate font-medium text-foreground">
                          {idx + 1}. {c.concept}
                        </span>
                        <span className="shrink-0 text-[11px] text-rose-500">
                          错 {c.wrong_count} 次 · {c.affected_users} 人
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-border bg-card p-4">
                <div className="mb-3 text-xs font-semibold text-foreground">学员进度明细</div>
                <div className="max-h-72 overflow-y-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border text-[11px] text-muted-foreground">
                      <tr>
                        <th className="py-1.5">学员</th>
                        <th className="py-1.5">完课</th>
                        <th className="py-1.5">测验均分</th>
                        <th className="py-1.5">错题</th>
                        <th className="py-1.5">复习次数</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/60">
                      {adminData.learners.map(u => (
                        <tr key={u.user_id}>
                          <td className="py-2 font-medium text-foreground">{u.name}</td>
                          <td className="py-2">{u.completed_chapters}</td>
                          <td className="py-2">{u.quiz_count > 0 ? `${u.avg_score}分` : '-'}</td>
                          <td className="py-2 text-rose-500">{u.unmastered_wrong}</td>
                          <td className="py-2">{u.flashcard_reps}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </ScrollArea>
  )
}

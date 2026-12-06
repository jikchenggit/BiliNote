import { useEffect, useState } from 'react'
import { Users, UserPlus, Trash2, KeyRound, Shield, GraduationCap, Copy, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useAuthStore } from '@/store/authStore'
import toast from 'react-hot-toast'

interface UserRow {
  id: number
  email: string
  name: string
  role: 'admin' | 'student'
  enabled: number
  created_at: string
}

export default function UsersSettings() {
  const { user: currentUser, getAuthHeaders } = useAuthStore()
  const [users, setUsers] = useState<UserRow[]>([])
  const [loading, setLoading] = useState(true)

  // 批量注册表单
  const [batchText, setBatchText] = useState('')
  const [defaultPassword, setDefaultPassword] = useState('123456')
  const [batchRole, setBatchRole] = useState<'student' | 'admin'>('student')
  const [submitting, setSubmitting] = useState(false)
  const [lastResult, setLastResult] = useState<{
    created: Array<{ email: string; name: string; role: string; initial_password: string }>
    skipped: Array<{ email: string; reason: string }>
  } | null>(null)

  // 修改管理员自身密码
  const [oldPwd, setOldPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')

  const fetchUsers = async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/auth/users', { headers: getAuthHeaders() })
      const data = await res.json()
      if (res.ok) setUsers(data.users || [])
      else toast.error(data.detail || '加载账号列表失败')
    } catch {
      toast.error('无法连接后端')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchUsers()
  }, [])

  const handleBatchRegister = async () => {
    const lines = batchText
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean)
    if (lines.length === 0) {
      toast.error('请至少输入一个学员邮箱')
      return
    }
    const payloadUsers = lines.map(line => {
      const parts = line.split(/[,，\t]+/).map(s => s.trim())
      return {
        email: parts[0] || '',
        name: parts[1] || undefined,
        password: parts[2] || undefined,
        role: batchRole,
      }
    })

    setSubmitting(true)
    try {
      const res = await fetch('/api/auth/users/batch-register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          users: payloadUsers,
          default_password: defaultPassword.trim() || '123456',
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        toast.error(data.detail || '批量注册失败')
        return
      }
      setLastResult(data)
      setBatchText('')
      toast.success(`成功注册 ${data.created?.length || 0} 个账号`)
      await fetchUsers()
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleEnabled = async (u: UserRow) => {
    const res = await fetch(`/api/auth/users/${u.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ enabled: !u.enabled }),
    })
    if (res.ok) {
      toast.success(u.enabled ? '已禁用账号' : '已启用账号')
      fetchUsers()
    } else {
      const d = await res.json()
      toast.error(d.detail || '操作失败')
    }
  }

  const handleResetPassword = async (u: UserRow) => {
    const pwd = window.prompt(`为 ${u.email} 设置新密码（至少 6 位）：`, '123456')
    if (!pwd || pwd.length < 6) return
    const res = await fetch(`/api/auth/users/${u.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ new_password: pwd }),
    })
    if (res.ok) toast.success(`已重置 ${u.email} 的密码`)
    else toast.error('重置失败')
  }

  const handleDeleteUser = async (u: UserRow) => {
    if (!window.confirm(`确定删除账号 ${u.email} 吗？`)) return
    const res = await fetch(`/api/auth/users/${u.id}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    })
    if (res.ok) {
      toast.success('已删除账号')
      fetchUsers()
    } else {
      const d = await res.json()
      toast.error(d.detail || '删除失败')
    }
  }

  const handleChangeOwnPassword = async () => {
    if (!oldPwd || newPwd.length < 6) {
      toast.error('请填写原密码，且新密码不少于 6 位')
      return
    }
    const res = await fetch('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ old_password: oldPwd, new_password: newPwd }),
    })
    const d = await res.json()
    if (res.ok) {
      toast.success('密码已更新')
      setOldPwd('')
      setNewPwd('')
    } else {
      toast.error(d.detail || '修改失败')
    }
  }

  return (
    <div className="h-full overflow-y-auto bg-white dark:bg-card p-6">
      <div className="mx-auto max-w-4xl space-y-6">
        <div className="flex items-center justify-between border-b pb-4">
          <div>
            <h1 className="flex items-center gap-2 text-xl font-semibold text-slate-900 dark:text-foreground">
              <Users className="h-5 w-5 text-blue-600 dark:text-blue-400" />
              <span>学员与权限管理</span>
            </h1>
            <p className="mt-1 text-sm text-slate-500 dark:text-muted-foreground">
              管理员通过邮箱批量辅助注册学员账号；学员登录后仅看到学习视图（视频、PDF、导图、Wiki、AI 对话与评论）。
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={fetchUsers} disabled={loading}>
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新列表
          </Button>
        </div>

        {/* 批量辅助注册 */}
        <section className="rounded-xl border border-slate-200 dark:border-border bg-slate-50/70 dark:bg-background/70 p-4">
          <div className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-slate-800 dark:text-foreground">
            <UserPlus className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            <span>批量邮箱辅助注册</span>
          </div>
          <p className="mb-2 text-xs text-slate-500 dark:text-muted-foreground">
            每行一个账号，支持格式：<code className="rounded bg-white dark:bg-card px-1">邮箱</code> 或{' '}
            <code className="rounded bg-white dark:bg-card px-1">邮箱,姓名,自定义密码</code>
          </p>
          <textarea
            rows={4}
            value={batchText}
            onChange={e => setBatchText(e.target.value)}
            placeholder={'zhangsan@company.com,张三\nlisi@company.com,李四,Pass2026\nwangwu@company.com'}
            className="w-full rounded-lg border border-slate-300 dark:border-border bg-white dark:bg-card p-2.5 font-mono text-xs text-slate-800 dark:text-foreground outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
          />
          <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="text-slate-600 dark:text-muted-foreground">默认初始密码：</span>
              <Input
                value={defaultPassword}
                onChange={e => setDefaultPassword(e.target.value)}
                className="h-8 w-36 bg-white dark:bg-card font-mono text-xs"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-slate-600 dark:text-muted-foreground">分配角色：</span>
              <select
                value={batchRole}
                onChange={e => setBatchRole(e.target.value as 'student' | 'admin')}
                className="h-8 rounded-md border border-slate-300 dark:border-border bg-white dark:bg-card px-2 text-xs"
              >
                <option value="student">学员（仅学习视图）</option>
                <option value="admin">管理员（完整后台权限）</option>
              </select>
            </div>
            <Button size="sm" onClick={handleBatchRegister} disabled={submitting} className="ml-auto">
              <UserPlus className="mr-1.5 h-3.5 w-3.5" />
              {submitting ? '注册中...' : '一键批量注册'}
            </Button>
          </div>

          {lastResult && (
            <div className="mt-3 rounded-lg border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/70 dark:bg-emerald-500/10 p-3 text-xs">
              <div className="mb-1.5 flex items-center justify-between font-semibold text-emerald-800 dark:text-emerald-400">
                <span>
                  本次新建 {lastResult.created.length} 人，跳过 {lastResult.skipped.length} 人
                </span>
                {lastResult.created.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const txt = lastResult.created
                        .map(c => `${c.email}  密码: ${c.initial_password}  (${c.name})`)
                        .join('\n')
                      navigator.clipboard.writeText(txt)
                      toast.success('已复制新账号清单')
                    }}
                    className="flex items-center gap-1 rounded bg-white dark:bg-card px-2 py-0.5 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-500/10"
                  >
                    <Copy className="h-3 w-3" />
                    <span>复制账号清单</span>
                  </button>
                )}
              </div>
              {lastResult.created.map(c => (
                <div key={c.email} className="font-mono text-emerald-900 dark:text-emerald-300">
                  + {c.email} ({c.name}) / 初始密码：{c.initial_password}
                </div>
              ))}
              {lastResult.skipped.map((s, idx) => (
                <div key={idx} className="text-amber-700 dark:text-amber-400">
                  - {s.email}：{s.reason}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 已有账号列表 */}
        <section className="overflow-hidden rounded-xl border border-slate-200 dark:border-border">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="border-b border-slate-200 dark:border-border bg-slate-50 dark:bg-background text-slate-600 dark:text-muted-foreground">
              <tr>
                <th className="px-3 py-2.5">邮箱</th>
                <th className="px-3 py-2.5">姓名</th>
                <th className="px-3 py-2.5">角色</th>
                <th className="px-3 py-2.5">状态</th>
                <th className="px-3 py-2.5">创建时间</th>
                <th className="px-3 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-border">
              {users.map(u => (
                <tr key={u.id} className="hover:bg-slate-50/70 dark:hover:bg-accent/70">
                  <td className="px-3 py-2 font-mono text-slate-800 dark:text-foreground">{u.email}</td>
                  <td className="px-3 py-2 text-slate-700 dark:text-foreground">{u.name}</td>
                  <td className="px-3 py-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        u.role === 'admin'
                          ? 'bg-violet-100 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400'
                          : 'bg-emerald-100 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                      }`}
                    >
                      {u.role === 'admin' ? (
                        <Shield className="h-3 w-3" />
                      ) : (
                        <GraduationCap className="h-3 w-3" />
                      )}
                      {u.role === 'admin' ? '管理员' : '学员'}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      disabled={u.id === currentUser?.id}
                      onClick={() => handleToggleEnabled(u)}
                      className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                        u.enabled ? 'bg-blue-50 dark:bg-blue-500/10 text-blue-700 dark:text-blue-400' : 'bg-slate-200 dark:bg-accent text-slate-500 dark:text-muted-foreground'
                      }`}
                    >
                      {u.enabled ? '正常' : '已禁用'}
                    </button>
                  </td>
                  <td className="px-3 py-2 text-slate-400 dark:text-muted-foreground">{u.created_at}</td>
                  <td className="px-3 py-2 text-right">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleResetPassword(u)}
                        title="重置密码"
                        className="rounded p-1 text-slate-500 dark:text-muted-foreground hover:bg-slate-100 dark:hover:bg-accent hover:text-blue-600 dark:hover:text-blue-400"
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                      </button>
                      {u.id !== currentUser?.id && (
                        <button
                          type="button"
                          onClick={() => handleDeleteUser(u)}
                          title="删除账号"
                          className="rounded p-1 text-slate-500 dark:text-muted-foreground hover:bg-red-50 dark:hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        {/* 修改当前管理员密码 */}
        <section className="rounded-xl border border-slate-200 dark:border-border bg-slate-50/50 dark:bg-background/50 p-4">
          <div className="mb-2 text-sm font-semibold text-slate-800 dark:text-foreground">修改当前登录账号密码</div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="password"
              value={oldPwd}
              onChange={e => setOldPwd(e.target.value)}
              placeholder="原密码"
              className="h-8 w-44 bg-white dark:bg-card text-xs"
            />
            <Input
              type="password"
              value={newPwd}
              onChange={e => setNewPwd(e.target.value)}
              placeholder="新密码（至少 6 位）"
              className="h-8 w-48 bg-white dark:bg-card text-xs"
            />
            <Button size="sm" variant="outline" onClick={handleChangeOwnPassword}>
              更新密码
            </Button>
          </div>
        </section>
      </div>
    </div>
  )
}


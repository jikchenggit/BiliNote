import React, { useState } from 'react'
import { Lock, Mail, LogIn, UserPlus, User, ShieldCheck } from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import logo from '@/assets/icon.svg'

export default function LoginPage() {
  const setAuth = useAuthStore(state => state.setAuth)
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!email.trim() || !password) return
    setError('')

    if (mode === 'register') {
      if (password.length < 6) {
        setError('密码长度至少为 6 位')
        return
      }
      if (password !== confirmPassword) {
        setError('两次输入的密码不一致')
        return
      }
    }

    setLoading(true)
    try {
      const endpoint = mode === 'login' ? '/api/auth/login' : '/api/auth/register'
      const body =
        mode === 'login'
          ? { email: email.trim(), password }
          : { email: email.trim(), name: name.trim() || undefined, password }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json()
      if (!res.ok) {
        setError(data.detail || (mode === 'login' ? '登录失败，请检查邮箱与密码' : '注册失败'))
        return
      }
      setAuth(data.token, data.user)
    } catch {
      setError('无法连接到后端服务，请确认服务已启动')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="flex min-h-screen w-screen items-center justify-center bg-gradient-to-br from-slate-50 via-blue-50/40 to-violet-50/40 dark:from-background dark:via-card dark:to-card p-4">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-border bg-white dark:bg-card p-8 shadow-lg">
        <div className="mb-5 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center overflow-hidden rounded-2xl bg-primary-light">
            <img src={logo} alt="Knote" className="h-9 w-9 object-contain" />
          </div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-foreground">Knote 课程学习与知识平台</h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-muted-foreground">
            管理者与学员统一邮箱登录 · 自动按角色加载对应工作台
          </p>
        </div>

        {/* 登录 / 注册 切换 */}
        <div className="mb-5 grid grid-cols-2 rounded-lg bg-slate-100 dark:bg-muted p-1 text-xs font-semibold">
          <button
            type="button"
            onClick={() => {
              setMode('login')
              setError('')
            }}
            className={`rounded-md py-1.5 transition-colors ${
              mode === 'login' ? 'bg-white dark:bg-card text-primary shadow-xs' : 'text-slate-600 dark:text-muted-foreground hover:text-slate-900 dark:hover:text-foreground'
            }`}
          >
            邮箱登录
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register')
              setError('')
            }}
            className={`rounded-md py-1.5 transition-colors ${
              mode === 'register'
                ? 'bg-white dark:bg-card text-primary shadow-xs'
                : 'text-slate-600 dark:text-muted-foreground hover:text-slate-900 dark:hover:text-foreground'
            }`}
          >
            学员注册
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5">
          {mode === 'register' && (
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-foreground">姓名 / 昵称（可选）</label>
              <div className="relative">
                <User className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-muted-foreground" />
                <input
                  type="text"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder="张三"
                  className="w-full rounded-lg border border-slate-300 dark:border-border bg-white dark:bg-card py-2 pr-3 pl-9 text-sm text-slate-800 dark:text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
                />
              </div>
            </div>
          )}

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-foreground">邮箱</label>
            <div className="relative">
              <Mail className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-muted-foreground" />
              <input
                type="email"
                required
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="name@company.com"
                className="w-full rounded-lg border border-slate-300 dark:border-border bg-white dark:bg-card py-2 pr-3 pl-9 text-sm text-slate-800 dark:text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-foreground">密码</label>
            <div className="relative">
              <Lock className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-muted-foreground" />
              <input
                type="password"
                required
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder={mode === 'register' ? '请设置至少 6 位密码' : '请输入密码'}
                className="w-full rounded-lg border border-slate-300 dark:border-border bg-white dark:bg-card py-2 pr-3 pl-9 text-sm text-slate-800 dark:text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
              />
            </div>
          </div>

          {mode === 'register' && (
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-foreground">确认密码</label>
              <div className="relative">
                <Lock className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-muted-foreground" />
                <input
                  type="password"
                  required
                  value={confirmPassword}
                  onChange={e => setConfirmPassword(e.target.value)}
                  placeholder="请再次输入密码"
                  className="w-full rounded-lg border border-slate-300 dark:border-border bg-white dark:bg-card py-2 pr-3 pl-9 text-sm text-slate-800 dark:text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
                />
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-400">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-primary py-2.5 text-sm font-semibold text-white shadow-sm shadow-primary/25 transition-all hover:bg-primary/90 hover:shadow-md disabled:opacity-50"
          >
            {mode === 'login' ? <LogIn className="h-4 w-4" /> : <UserPlus className="h-4 w-4" />}
            <span>
              {loading
                ? mode === 'login'
                  ? '正在登录...'
                  : '正在注册...'
                : mode === 'login'
                  ? '登录'
                  : '注册学员账号并登录'}
            </span>
          </button>
        </form>

        <div className="mt-5 rounded-lg border border-slate-100 dark:border-border bg-slate-50 dark:bg-background p-3 text-[11px] leading-5 text-slate-500 dark:text-muted-foreground">
          <div className="mb-1 flex items-center gap-1 font-semibold text-slate-600 dark:text-muted-foreground">
            <ShieldCheck className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
            <span>账号说明</span>
          </div>
          <p>· 学员可在此通过邮箱自助注册，也可由管理员在后台批量辅助注册。</p>
          <p>
            · 首次部署管理员账号：<code className="rounded bg-white dark:bg-card px-1">admin@knote.local</code>，
            初始密码为随机生成并打印在后端启动日志中（也可在首次启动前用环境变量{' '}
            <code className="rounded bg-white dark:bg-card px-1">ADMIN_PASSWORD</code> 指定），登录后请及时修改。
          </p>
        </div>
      </div>
    </div>
  )
}

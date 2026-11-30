import React, { useState } from 'react'
import { Lock, Mail, LogIn, ShieldCheck } from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import logo from '@/assets/icon.svg'

export default function LoginPage() {
  const setAuth = useAuthStore(state => state.setAuth)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!email.trim() || !password) return
    setError('')
    setLoading(true)
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      })
      const data = await res.json()
      if (!res.ok) {
        setError(data.detail || '登录失败，请检查邮箱与密码')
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
    <div className="flex min-h-screen w-screen items-center justify-center bg-gradient-to-br from-slate-50 via-blue-50/40 to-violet-50/40 p-4">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-lg">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center overflow-hidden rounded-2xl bg-blue-50">
            <img src={logo} alt="BiliNote" className="h-9 w-9 object-contain" />
          </div>
          <h1 className="text-xl font-bold text-slate-900">BiliNote 课程学习与知识平台</h1>
          <p className="mt-1 text-xs text-slate-500">
            管理者与学员统一邮箱登录 · 自动按角色加载对应工作台
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-700">登录邮箱</label>
            <div className="relative">
              <Mail className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="email"
                required
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="name@company.com"
                className="w-full rounded-lg border border-slate-300 bg-white py-2 pr-3 pl-9 text-sm text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
              />
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-700">密码</label>
            <div className="relative">
              <Lock className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="password"
                required
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="请输入密码"
                className="w-full rounded-lg border border-slate-300 bg-white py-2 pr-3 pl-9 text-sm text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
              />
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-blue-600 py-2.5 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-blue-700 disabled:opacity-50"
          >
            <LogIn className="h-4 w-4" />
            <span>{loading ? '正在登录...' : '登录'}</span>
          </button>
        </form>

        <div className="mt-6 rounded-lg border border-slate-100 bg-slate-50 p-3 text-[11px] leading-5 text-slate-500">
          <div className="mb-1 flex items-center gap-1 font-semibold text-slate-600">
            <ShieldCheck className="h-3.5 w-3.5 text-blue-600" />
            <span>账号说明</span>
          </div>
          <p>· 学员账号由管理员在后台通过邮箱批量注册开通，无需自行注册。</p>
          <p>
            · 首次部署默认管理员：<code className="rounded bg-white px-1">admin@bilinote.local</code> /{' '}
            <code className="rounded bg-white px-1">admin123</code>（登录后请及时修改）。
          </p>
        </div>
      </div>
    </div>
  )
}


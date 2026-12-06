// 个人资料弹窗：改名 + 预设画廊 + 自定义上传（canvas 256px WebP 客户端压缩）。
// 自管理开关：监听 window 'knote-open-profile' 事件（HomeLayout 用户菜单派发）。
import React, { useEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { ImagePlus, Check } from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import { AVATAR_PRESETS } from './presets'
import UserAvatar from './UserAvatar'

export default function ProfileSettingsDialog() {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState('')
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const user = useAuthStore(s => s.user)
  const updateProfile = useAuthStore(s => s.updateProfile)
  const getAuthHeaders = useAuthStore(s => s.getAuthHeaders)

  useEffect(() => {
    const onOpen = () => {
      const u = useAuthStore.getState().user
      setName(u?.name || '')
      setAvatar(u?.avatar || '')
      setOpen(true)
      // 拉服务端最新资料（含 avatar）
      fetch('/api/auth/profile', { headers: getAuthHeaders() })
        .then(r => r.json())
        .then(j => {
          if (j?.code === 0 && j.data) {
            setName(j.data.name || '')
            setAvatar(j.data.avatar || '')
            updateProfile({ name: j.data.name, avatar: j.data.avatar })
          }
        })
        .catch(() => undefined)
    }
    window.addEventListener('knote-open-profile', onOpen)
    return () => window.removeEventListener('knote-open-profile', onOpen)
  }, [getAuthHeaders, updateProfile])

  if (!open) return null

  const save = async (nextAvatar?: string) => {
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 30) {
      toast.error('用户名需 1-30 个字符')
      return
    }
    setBusy(true)
    try {
      const body: Record<string, string> = { name: trimmed }
      const av = nextAvatar !== undefined ? nextAvatar : avatar
      if (av) body.avatar = av
      const res = await fetch('/api/auth/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify(body),
      })
      const j = await res.json()
      if (!res.ok || j?.code !== 0) throw new Error(j?.detail || j?.msg || '保存失败')
      updateProfile({ name: j.data.name, avatar: j.data.avatar })
      setAvatar(j.data.avatar || '')
      toast.success('个人资料已保存')
      if (nextAvatar === undefined) setOpen(false)
    } catch (e) {
      toast.error(String((e as Error).message || e))
    } finally {
      setBusy(false)
    }
  }

  const onUpload = async (file: File) => {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      toast.error('仅支持 png/jpeg/webp')
      return
    }
    if (file.size > 2 * 1024 * 1024) {
      toast.error('头像不能超过 2MB')
      return
    }
    setBusy(true)
    try {
      // 客户端压缩：canvas 256x256 -> WebP 0.85
      const bmp = await createImageBitmap(file)
      const canvas = document.createElement('canvas')
      canvas.width = 256
      canvas.height = 256
      const ctx = canvas.getContext('2d')!
      const side = Math.min(bmp.width, bmp.height)
      ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 256, 256)
      const blob: Blob = await new Promise((resolve, reject) =>
        canvas.toBlob(b => (b ? resolve(b) : reject(new Error('压缩失败'))), 'image/webp', 0.85),
      )
      const fd = new FormData()
      fd.append('file', blob, 'avatar.webp')
      const res = await fetch('/api/auth/avatar', { method: 'POST', headers: getAuthHeaders(), body: fd })
      const j = await res.json()
      if (!res.ok || j?.code !== 0) throw new Error(j?.detail || j?.msg || '上传失败')
      setAvatar(j.data.avatar)
      updateProfile({ avatar: j.data.avatar })
      toast.success('头像已上传')
    } catch (e) {
      toast.error(String((e as Error).message || e))
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4" onClick={() => setOpen(false)}>
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-5 shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="mb-4 flex items-center gap-3">
          <UserAvatar avatar={avatar} role={user?.role} className="h-12 w-12" />
          <div>
            <div className="text-sm font-semibold text-foreground">个人资料</div>
            <div className="text-xs text-muted-foreground">{user?.email}</div>
          </div>
        </div>
        <label className="mb-1 block text-xs font-medium text-muted-foreground">用户名</label>
        <input
          value={name}
          onChange={e => setName(e.target.value)}
          maxLength={30}
          className="mb-4 w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        />
        <div className="mb-2 text-xs font-medium text-muted-foreground">预设头像</div>
        <div className="mb-4 grid grid-cols-6 gap-2">
          {AVATAR_PRESETS.map(p => (
            <button
              key={p.id}
              type="button"
              onClick={() => setAvatar(`preset:${p.id}`)}
              className={`relative rounded-lg transition-transform hover:scale-105 ${avatar === `preset:${p.id}` ? 'ring-2 ring-primary' : ''}`}
            >
              <p.Component className="h-10 w-10" />
              {avatar === `preset:${p.id}` && (
                <Check className="absolute -right-1 -top-1 h-4 w-4 rounded-full bg-primary text-white" />
              )}
            </button>
          ))}
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={e => {
            const f = e.target.files?.[0]
            if (f) void onUpload(f)
            e.target.value = ''
          }}
        />
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
            className="flex items-center gap-1.5 rounded-md border border-border px-3 py-2 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
          >
            <ImagePlus className="h-4 w-4" />
            上传自定义头像
          </button>
          <div className="flex gap-2">
            <button type="button" onClick={() => setOpen(false)} className="rounded-md px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-accent">
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void save()}
              className="rounded-md bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
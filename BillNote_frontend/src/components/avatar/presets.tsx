// 内置预设头像注册表：12 个内联 SVG（零网络请求、跨平台渲染一致）。
// avatar 字段存 `preset:<id>`；清理/扩展预设只需增删本表。
import React from 'react'

type P = { className?: string }

const A01 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#4f46e5" /><circle cx="32" cy="24" r="10" fill="#e0e7ff" /><path d="M14 52c2-12 10-16 18-16s16 4 18 16z" fill="#e0e7ff" /></svg>
)
const A02 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#0ea5e9" /><path d="M32 12l18 10v20L32 52 14 42V22z" fill="#e0f2fe" /><circle cx="32" cy="32" r="7" fill="#0ea5e9" /></svg>
)
const A03 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#10b981" /><path d="M16 40c6-16 26-16 32 0" stroke="#d1fae5" strokeWidth="6" fill="none" strokeLinecap="round" /><circle cx="24" cy="24" r="5" fill="#d1fae5" /><circle cx="40" cy="24" r="5" fill="#d1fae5" /></svg>
)
const A04 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#f59e0b" /><rect x="16" y="16" width="32" height="32" rx="8" fill="#fef3c7" /><path d="M24 32h16M32 24v16" stroke="#f59e0b" strokeWidth="5" strokeLinecap="round" /></svg>
)
const A05 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#ef4444" /><path d="M32 14l6 12 13 2-9 9 2 13-12-6-12 6 2-13-9-9 13-2z" fill="#fee2e2" /></svg>
)
const A06 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#8b5cf6" /><circle cx="32" cy="32" r="16" fill="#ede9fe" /><circle cx="26" cy="28" r="3" fill="#8b5cf6" /><circle cx="38" cy="28" r="3" fill="#8b5cf6" /><path d="M25 38c4 4 10 4 14 0" stroke="#8b5cf6" strokeWidth="3" fill="none" strokeLinecap="round" /></svg>
)
const A07 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#14b8a6" /><path d="M18 44V20l14 12 14-12v24" stroke="#ccfbf1" strokeWidth="6" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
)
const A08 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#f97316" /><circle cx="32" cy="32" r="14" fill="#ffedd5" /><path d="M32 18v28M18 32h28" stroke="#f97316" strokeWidth="4" /></svg>
)
const A09 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#64748b" /><path d="M20 46V18h12a10 10 0 010 20H20" stroke="#f1f5f9" strokeWidth="6" fill="none" strokeLinecap="round" /></svg>
)
const A10 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#ec4899" /><path d="M32 46s-16-9-16-20a9 9 0 0116-5 9 9 0 0116 5c0 11-16 20-16 20z" fill="#fce7f3" /></svg>
)
const A11 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#22c55e" /><path d="M16 32l10 10 22-22" stroke="#dcfce7" strokeWidth="7" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
)
const A12 = ({ className }: P) => (
  <svg viewBox="0 0 64 64" className={className}><rect width="64" height="64" rx="14" fill="#c9252b" /><path d="M22 16v32M22 32l20-16M22 32l20 16" stroke="#fee2e2" strokeWidth="6" fill="none" strokeLinecap="round" /></svg>
)

export const AVATAR_PRESETS: { id: string; Component: React.FC<P> }[] = [
  { id: 'p01', Component: A01 },
  { id: 'p02', Component: A02 },
  { id: 'p03', Component: A03 },
  { id: 'p04', Component: A04 },
  { id: 'p05', Component: A05 },
  { id: 'p06', Component: A06 },
  { id: 'p07', Component: A07 },
  { id: 'p08', Component: A08 },
  { id: 'p09', Component: A09 },
  { id: 'p10', Component: A10 },
  { id: 'p11', Component: A11 },
  { id: 'p12', Component: A12 },
]

export function presetComponent(id: string): React.FC<P> | undefined {
  return AVATAR_PRESETS.find(p => p.id === id)?.Component
}
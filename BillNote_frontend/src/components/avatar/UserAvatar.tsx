// 统一头像渲染：preset:<id> -> 内联 SVG；URL -> img；空 -> 角色回退图标。
import React from 'react'
import { GraduationCap, ShieldCheck } from 'lucide-react'
import { presetComponent } from './presets'

interface IUserAvatarProps {
  avatar?: string
  role?: string
  className?: string
}

export default function UserAvatar({ avatar, role, className = 'h-8 w-8' }: IUserAvatarProps) {
  if (avatar && avatar.startsWith('preset:')) {
    const C = presetComponent(avatar.slice('preset:'.length))
    if (C) return <C className={`${className} rounded-lg`} />
  }
  if (avatar && (avatar.startsWith('/uploads/') || avatar.startsWith('http'))) {
    return <img src={avatar} alt="" loading="lazy" className={`${className} rounded-lg object-cover`} />
  }
  const Icon = role === 'admin' ? ShieldCheck : GraduationCap
  return (
    <span className={`${className} flex items-center justify-center rounded-lg bg-primary/10 text-primary`}>
      <Icon className="h-[60%] w-[60%]" />
    </span>
  )
}
import { Monitor, Moon, Sun } from 'lucide-react'
import { useTheme } from 'next-themes'

// 三档主题分段控件（参照用户菜单顶部设计）：跟随系统 / 浅色 / 深色。
// 新组件无浅色遗产，直接使用语义令牌类，双主题自适应。
const OPTIONS = [
  { value: 'system', label: '跟随系统', Icon: Monitor },
  { value: 'light', label: '浅色', Icon: Sun },
  { value: 'dark', label: '深色', Icon: Moon },
] as const

export default function ThemeSegment() {
  const { theme, setTheme } = useTheme()
  const current = theme ?? 'system'
  return (
    <div className="grid grid-cols-3 rounded-lg bg-muted p-1" role="radiogroup" aria-label="主题模式">
      {OPTIONS.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={current === value}
          title={label}
          aria-label={label}
          onClick={() => setTheme(value)}
          className={`flex items-center justify-center rounded-md py-1.5 transition-colors ${
            current === value ? 'bg-card text-primary shadow-xs' : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <Icon className="h-4 w-4" />
        </button>
      ))}
    </div>
  )
}
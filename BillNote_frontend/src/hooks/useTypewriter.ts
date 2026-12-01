import { useEffect, useRef, useState } from 'react'

interface TypewriterOptions {
  /** 是否启用逐字显示；false 时直接整段显示 */
  enabled?: boolean
  /** 变化时重新开始（例如切换到另一条消息） */
  resetKey?: unknown
  /** 每帧至少揭示多少个字符 */
  charsPerFrame?: number
}

/**
 * 把一段完整文本「逐字揭示」出来，模拟流式输出。
 *
 * 为什么需要：
 * 后端问答是一次性返回整段答案的，直接渲染会让内容瞬间铺满、滚动条直接跳到末尾，
 * 用户既不知道请求什么时候结束，也会丢掉阅读位置。逐字显示可以让：
 *   1. 有明确的「正在输出」过程；
 *   2. 内容向下生长，滚动条平滑跟随，而不是一次跳到底。
 *
 * 速度按文本长度自适应：短答案几十帧内完成，长答案也不会等太久（约 1.5~2.5 秒）。
 */
export function useTypewriter(text: string, options: TypewriterOptions = {}) {
  const { enabled = true, resetKey, charsPerFrame } = options
  const [shown, setShown] = useState(enabled ? '' : text || '')
  const rafRef = useRef<number>(0)

  useEffect(() => {
    if (!enabled) {
      setShown(text || '')
      return
    }
    if (!text) {
      setShown('')
      return
    }
    // 极短文本没必要逐字
    if (text.length <= 16) {
      setShown(text)
      return
    }

    const total = text.length
    const step = charsPerFrame ?? Math.max(1, Math.ceil(total / 110))
    let index = 0
    setShown('')

    const tick = () => {
      index = Math.min(total, index + step)
      setShown(text.slice(0, index))
      if (index < total) {
        rafRef.current = requestAnimationFrame(tick)
      }
    }
    rafRef.current = requestAnimationFrame(tick)

    return () => cancelAnimationFrame(rafRef.current)
  }, [text, enabled, resetKey, charsPerFrame])

  return {
    text: shown,
    done: shown.length >= (text || '').length,
    /** 已经显示了多少字符，可直接作为滚动 effect 的依赖 */
    length: shown.length,
  }
}

export default useTypewriter

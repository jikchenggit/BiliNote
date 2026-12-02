import type { ReactNode, FC } from 'react'
// import "@/global.css"
import { Toaster } from 'react-hot-toast'

interface RootLayoutProps {
  children: ReactNode
}

export const metadata = {
  title: 'BiliNote - 视频笔记生成器',
  description: '通过视频链接结合大模型自动生成对应的笔记',
}

const RootLayout: FC<RootLayoutProps> = ({ children }) => {
  return (
    <div className="min-h-screen bg-background font-sans text-foreground">
      <Toaster
        position="top-center" // 顶部居中显示
        toastOptions={{
          style: {
            borderRadius: '10px',
            background: '#18181b',
            color: '#fafafa',
            fontSize: '13px',
            padding: '10px 14px',
            boxShadow: '0 12px 32px rgba(16, 24, 40, 0.12)',
          },
        }}
      />
      {children}
    </div>
  )
}

export default RootLayout

import '@/utils/storageMigrate' // 必须第一个 import：旧 LS 键迁移先于 store/组件读键
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ThemeProvider } from 'next-themes'
import './index.css'
import App from './App.tsx'
import RootLayout from './layouts/RootLayout.tsx'
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      storageKey="knote-theme"
      disableTransitionOnChange
      themes={['light', 'dark', 'system']}
    >
      <RootLayout>
        <App />
      </RootLayout>
    </ThemeProvider>
  </StrictMode>
)

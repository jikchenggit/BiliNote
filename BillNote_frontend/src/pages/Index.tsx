import { Outlet } from 'react-router-dom'
import { HomePage } from '@/pages/HomePage/Home.tsx'
import { useClientStateSync } from '@/hooks/useClientStateSync'

const Index = () => {
  // 课程树云同步：登录水合 / 变更防抖推送（跨域名/设备跟随账号）
  useClientStateSync()
  return (
    <>
      <HomePage />
      <Outlet />
    </>
  )
}
export default Index

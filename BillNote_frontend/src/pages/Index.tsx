import { Outlet } from 'react-router-dom'
import { HomePage } from '@/pages/HomePage/Home.tsx'

const Index = () => {
  return (
    <>
      <HomePage />
      <Outlet />
    </>
  )
}
export default Index

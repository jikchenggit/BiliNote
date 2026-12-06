import Provider from '@/components/Form/modelForm/Provider.tsx'
import { Outlet } from 'react-router-dom'

const Model = () => {
  return (
    <div className="flex h-full min-h-0 bg-white dark:bg-card">
      <div className="w-[235px] shrink-0 overflow-y-auto border-r border-slate-200 dark:border-border bg-slate-50/60 dark:bg-background/60 p-3">
        <Provider />
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto bg-white dark:bg-card">
        <Outlet />
      </div>
    </div>
  )
}
export default Model

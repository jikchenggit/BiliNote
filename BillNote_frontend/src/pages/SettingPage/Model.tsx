import Provider from '@/components/Form/modelForm/Provider.tsx'
import { Outlet } from 'react-router-dom'

const Model = () => {
  return (
    <div className="flex h-full min-h-0 bg-white">
      <div className="w-[235px] shrink-0 overflow-y-auto border-r border-slate-200 bg-slate-50/60 p-3">
        <Provider />
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto bg-white">
        <Outlet />
      </div>
    </div>
  )
}
export default Model

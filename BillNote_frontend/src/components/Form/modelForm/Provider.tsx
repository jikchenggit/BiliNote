import ProviderCard from '@/components/Form/modelForm/components/providerCard.tsx'
import { Button } from '@/components/ui/button.tsx'
import { useProviderStore } from '@/store/providerStore'
import { useNavigate } from 'react-router-dom'

const Provider = () => {
  const providers = useProviderStore(state => state.provider)
  const navigate = useNavigate()
  const handleClick = () => {
    navigate(`/settings/model/new`)
  }

  return (
    <div className="flex flex-col gap-2.5">
      <Button
        type="button"
        onClick={handleClick}
        className="w-full rounded-lg bg-blue-600 text-xs font-medium text-white shadow-xs hover:bg-blue-700"
      >
        + 添加模型供应商
      </Button>
      <div className="px-1 text-[11px] font-semibold tracking-wide text-slate-400 dark:text-muted-foreground">
        模型供应商列表（{providers?.length || 0}）
      </div>
      <div className="space-y-1.5">
        {providers &&
          providers.map((provider, index) => {
            return (
              <ProviderCard
                key={provider.id || index}
                providerName={provider.name}
                Icon={provider.logo}
                id={provider.id}
                enable={provider.enabled}
              />
            )
          })}
      </div>
    </div>
  )
}
export default Provider

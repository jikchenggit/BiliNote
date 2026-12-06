import { Switch } from '@/components/ui/switch'
import { FC } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import AILogo from '@/components/Form/modelForm/Icons'
import { useProviderStore } from '@/store/providerStore'

export interface IProviderCardProps {
  id: string
  providerName: string
  Icon: string
  enable: number
}

const ProviderCard: FC<IProviderCardProps> = ({
  providerName,
  Icon,
  id,
}: IProviderCardProps) => {
  const navigate = useNavigate()
  const updateProvider = useProviderStore(state => state.updateProvider)
  const enabled = useProviderStore(state => state.provider.find(p => p.id === id)?.enabled)

  const isChecked = enabled === 1

  const handleToggle = (checked: boolean) => {
    const allProviders = useProviderStore.getState().provider
    const provider = allProviders.find(p => p.id === id)
    if (!provider) return
    updateProvider({
      ...provider,
      enabled: checked ? 1 : 0,
    })
  }

  // @ts-ignore
  const { id: currentId } = useParams()
  const isActive = currentId === id

  return (
    <div
      className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-2.5 py-2 transition-all ${
        isActive
          ? 'border-primary/40 bg-primary-light/90 text-primary shadow-2xs ring-1 ring-primary/15'
          : 'border-border bg-card text-slate-700 dark:text-foreground hover:border-slate-300 dark:hover:border-border hover:bg-muted/60'
      }`}
      onClick={() => navigate(`/settings/model/${id}`)}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-muted/80">
          <AILogo name={Icon} size={18} />
        </div>
        <div
          className="truncate text-[13px] font-semibold"
          title={providerName}
        >
          {providerName}
        </div>
      </div>

      {/* Switch 自己的点击不应该冒泡触发整行跳转 */}
      <div className="shrink-0" onClick={e => e.stopPropagation()}>
        <Switch
          checked={isChecked}
          onCheckedChange={handleToggle}
        />
      </div>
    </div>
  )
}
export default ProviderCard

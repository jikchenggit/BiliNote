import {
  BotMessageSquare,
  Captions,
  HardDriveDownload,
  Info,
  Activity,
  FolderOpen,
  Users,
} from 'lucide-react'
import MenuBar, { IMenuProps } from '@/pages/SettingPage/components/menuBar.tsx'

const Menu = () => {
  const menuList: IMenuProps[] = [
    {
      id: 'model',
      name: 'AI 模型设置',
      icon: <BotMessageSquare className="h-4 w-4" />,
      path: '/settings/model',
    },
    {
      id: 'transcriber',
      name: '音频转写配置',
      icon: <Captions className="h-4 w-4" />,
      path: '/settings/transcriber',
    },
    {
      id: 'download',
      name: '下载配置',
      icon: <HardDriveDownload className="h-4 w-4" />,
      path: '/settings/download',
    },
    {
      id: 'storage',
      name: '存储与模型分工',
      icon: <FolderOpen className="h-4 w-4" />,
      path: '/settings/storage',
    },
    {
      id: 'users',
      name: '学员与权限管理',
      icon: <Users className="h-4 w-4" />,
      path: '/settings/users',
    },
    // //其他配置
    // {
    //   id: 'prompt',
    //   name: '提示词设置',
    //   icon: <SquareChevronRight />,
    //   path: '/settings/prompt',
    // },
    {
      id: 'monitor',
      name: '部署监控',
      icon: <Activity className="h-4 w-4" />,
      path: '/settings/monitor',
    },
    {
      id: 'about',
      name: '关于',
      icon: <Info className="h-4 w-4" />,
      path: '/settings/about',
    },
    // {
    //   id: 'other',
    //   name: '其他配置',
    //   icon: <Wrench />,
    //   path: '/settings/other',
    // },
  ]
  return (
    <div className="flex h-full flex-col">
      <div className={'flex w-full flex-col gap-2'}>
        <div className="text-xl font-semibold tracking-tight text-foreground">设置</div>
        <div className="text-sm text-muted-foreground">全局配置与模型设置</div>
      </div>
      <div className="mt-6 flex flex-1 flex-col gap-0.5">
        {menuList &&
          menuList.map(item => {
            return <MenuBar key={item.id} menuItem={item} />
          })}
      </div>
    </div>
  )
}
export default Menu

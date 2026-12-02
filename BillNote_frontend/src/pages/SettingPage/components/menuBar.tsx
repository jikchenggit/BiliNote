import styles from './index.module.css'
import { FC, JSX } from 'react'
import { Link, useLocation } from 'react-router-dom'

export interface IMenuProps {
  id: string
  name: string
  icon: JSX.Element
  path: string
}

interface IMenuItem {
  menuItem: IMenuProps
}

const MenuBar: ({ menuItem }: { menuItem: any }) => JSX.Element = ({ menuItem }) => {
  const location = useLocation()
  const isActive =
    location.pathname.startsWith(menuItem.path + '/') || location.pathname === menuItem.path

  return (
    <Link to={menuItem.path} className="w-full">
      <div
        className={
          styles.menuBar +
          ' flex h-11 w-full items-center gap-2 rounded-md px-2.5 transition-colors' +
          (isActive ? ' bg-primary-light font-semibold text-primary' : ' text-muted-foreground')
        }
      >
        <div className="flex h-5 w-5 items-center justify-center">{menuItem.icon}</div>
        <div className="text-sm">{menuItem.name}</div>
      </div>
    </Link>
  )
}

export default MenuBar

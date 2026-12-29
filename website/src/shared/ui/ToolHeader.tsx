import type { ReactNode } from 'react'
import { ArrowLeftIcon, StarIcon } from '@radix-ui/react-icons'
import { Link } from 'react-router-dom'
import './tool-header.css'

export function ToolHeader({ info, children }: { info: string; children?: ReactNode }) {
  return (
    <header className="tool-header">
      <nav aria-label="工具导航">
        <Link className="tool-logo" to="/">
          <StarIcon aria-hidden="true" />
          菜包宇宙
        </Link>
        {children}
        <Link to={info}>使用说明</Link>
        <Link to="/" className="tool-return">
          <ArrowLeftIcon /> 回到工具箱
        </Link>
      </nav>
    </header>
  )
}

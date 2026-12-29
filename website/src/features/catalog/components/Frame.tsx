import { useEffect, useState } from 'react'
import { NavLink, Link, useLocation, useMatch } from 'react-router-dom'
import { inQuickAccess, useWorks } from '../lib/catalog'
import { StarIcon } from '@radix-ui/react-icons'
import { useBackLayer } from '../../../shared/mobile/back'
import { WorkSwitcher } from './WorkSwitcher'

export function Frame({ children }: { children: React.ReactNode }) {
  const works = useWorks()
  const [open, setOpen] = useState(false)
  const [compact, setCompact] = useState(false)
  const location = useLocation()
  useBackLayer(open ? 1 : 0, () => setOpen(false), 20)
  const about = useMatch('/about')
  const currentWork = works.find(
    (entry) => entry.slug === location.pathname.match(/^\/works\/([^/]+)/)?.[1],
  )
  const action = currentWork
    ? currentWork.kind === 'collection'
      ? { to: `/works/${currentWork.slug}#plugins`, label: '浏览插件' }
      : {
          to: currentWork.appPath ?? `/works/${currentWork.slug}#download`,
          label: currentWork.appPath ? '立即使用' : '下载',
        }
    : null

  useEffect(() => {
    setOpen(false)
  }, [location.pathname])

  useEffect(() => {
    const onScroll = () => {
      const next = window.scrollY > 8
      setCompact(next)
      document.documentElement.style.setProperty('--nav', next ? '64px' : '78px')
    }
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    document.body.classList.toggle('menu-open', open)
    return () => document.body.classList.remove('menu-open')
  }, [open])

  if (location.pathname === '/') return <>{children}</>

  return (
    <>
      <Link
        className="skip"
        to="#content"
        onClick={() => document.getElementById('content')?.focus({ preventScroll: true })}
      >
        跳到正文
      </Link>
      <header className={compact ? 'nav is-compact' : 'nav'}>
        <div className="nav-inner">
          <Link to="/" className="brand" aria-label="菜包宇宙，回到首页">
            <StarIcon className="brand-mark" aria-hidden="true" />
            <strong>菜包宇宙</strong>
          </Link>
          <nav className="nav-links" aria-label="主导航">
            {about ? (
              <NavLink to="/works" end>
                全部产品
              </NavLink>
            ) : (
              <WorkSwitcher />
            )}
            <NavLink to="/about">关于</NavLink>
            {action ? (
              <Link to={action.to} className="nav-cta">
                {action.label}
              </Link>
            ) : null}
          </nav>
          <div className="nav-actions">
            {action && (
              <Link to={action.to} className="nav-cta" onClick={() => setOpen(false)}>
                {action.label}
              </Link>
            )}
            <button
              type="button"
              className="menu-button"
              aria-expanded={open}
              aria-controls="mobile-nav"
              onClick={() => setOpen((value) => !value)}
            >
              {open ? '关闭' : '菜单'}
            </button>
          </div>
        </div>
      </header>
      {open && (
        <div className="mobile-panel" id="mobile-nav" data-skip-snapshot="" data-back-surface="">
          <p className="mobile-label">产品</p>
          <NavLink to="/works" end onClick={() => setOpen(false)}>
            全部产品
          </NavLink>
          {works.filter(inQuickAccess).map((work) => (
            <NavLink key={work.slug} to={`/works/${work.slug}`} onClick={() => setOpen(false)}>
              {work.name}
            </NavLink>
          ))}
          <NavLink to="/about" onClick={() => setOpen(false)}>
            关于
          </NavLink>
        </div>
      )}
      <main id="content" tabIndex={-1}>
        {children}
      </main>
    </>
  )
}

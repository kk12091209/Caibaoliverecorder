import { useEffect, useId, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useBackLayer } from '../../../shared/mobile/back'
import { inQuickAccess, useWorks } from '../lib/catalog'

export function WorkSwitcher() {
  const works = useWorks().filter(inQuickAccess)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const hoverTimer = useRef(0)
  const pinned = useRef(false)
  function cancelHover() {
    window.clearTimeout(hoverTimer.current)
  }
  function dismiss() {
    cancelHover()
    pinned.current = false
    setOpen(false)
  }
  useBackLayer(open ? 1 : 0, dismiss, 15)
  useEffect(() => cancelHover, [])
  const { pathname } = useLocation()
  const current = works.find((entry) => entry.slug === pathname.match(/^\/works\/([^/]+)/)?.[1])

  useEffect(() => {
    dismiss()
  }, [pathname])

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) dismiss()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismiss()
        rootRef.current?.querySelector('button')?.focus()
      }
    }
    window.addEventListener('pointerdown', onPointer)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onPointer)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div
      className="switcher"
      ref={rootRef}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse') return
        cancelHover()
        if (!open) hoverTimer.current = window.setTimeout(() => setOpen(true), 135)
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse') return
        cancelHover()
        if (!pinned.current && !rootRef.current?.querySelector('.switcher-panel :focus'))
          hoverTimer.current = window.setTimeout(dismiss, 190)
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) dismiss()
      }}
    >
      <button
        type="button"
        className={open ? 'switcher-button is-open' : 'switcher-button'}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => {
          cancelHover()
          if (pinned.current) {
            dismiss()
            return
          }
          pinned.current = true
          setOpen(true)
        }}
      >
        <small>产品</small>
        <strong>{current?.name ?? '选择产品'}</strong>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M3.5 6.5 8 11l4.5-4.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      </button>
      {open && (
        <div
          className="switcher-panel"
          data-skip-snapshot=""
          data-back-surface=""
          id={menuId}
          role="menu"
          aria-label="切换产品"
        >
          <Link className="switcher-all" role="menuitem" to="/works" onClick={dismiss}>
            全部产品
          </Link>
          {works.map((work) => (
            <Link
              key={work.slug}
              role="menuitem"
              to={`/works/${work.slug}`}
              onClick={dismiss}
              className={work.slug === current?.slug ? 'switcher-item is-current' : 'switcher-item'}
              aria-current={work.slug === current?.slug ? 'page' : undefined}
            >
              <strong>{work.name}</strong>
              <em>{work.version}</em>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}

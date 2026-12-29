import { rememberPage, forgetPage, homeStill } from './snapshots'
export { useSwipeFrame } from './surfaces'
import { useLayoutEffect, useRef, useState } from 'react'
import { useLocation, type createBrowserRouter, type Location } from 'react-router-dom'
import { listenForSwipes, pageCommitted, type BackPlan } from './swipe'

type Router = ReturnType<typeof createBrowserRouter>
type Layer = { path: string; depth: number; priority: number; back: () => void }
type Marker = { depth: number; base: string }
const layers = new Map<symbol, Layer>()
let changed = () => {}

/** Only register meaningful steps, never typing, slider changes or tab switches. */
export function useBackLayer(depth: number, back: () => void, priority = 10) {
  const { pathname } = useLocation()
  const latest = useRef(back)
  useLayoutEffect(() => {
    latest.current = back
  })
  useLayoutEffect(() => {
    if (depth < 1) return
    const id = Symbol()
    layers.set(id, { path: pathname, depth, priority, back: () => latest.current() })
    changed()
    return () => {
      layers.delete(id)
      changed()
    }
  }, [depth, priority, pathname])
}

const marker = (l: Location): Marker | undefined => l.state?.__cbBack
const level = (l: Location) => marker(l)?.depth ?? 0
const pageId = (l: Location) => marker(l)?.base ?? l.key
const url = (l: Location) => l.pathname + l.search + l.hash
const scroll = new Map<string, number>()

export function useHomeStill() {
  const location = useLocation()
  const [still] = useState(() => (isMobile() ? homeStill(pageId(location)) : undefined))
  return still
}

// Remember only public display choices, never draft text or media.
const displays = new Map<string, boolean | string | null>()
export function usePageChoice<T extends boolean | string | null>(name: string, initial: T) {
  const loc = useLocation()
  const key = pageId(loc) + '/' + name
  const [value, set] = useState<T>(() =>
    isMobile() && displays.has(key) ? (displays.get(key) as T) : initial,
  )
  useLayoutEffect(() => {
    if (!isMobile()) return
    displays.set(key, value)
    if (displays.size > 80) displays.delete(displays.keys().next().value!)
  }, [key, value])
  return [value, set] as const
}

let restoring = 0
export function restorePage(l: Location) {
  if (!scroll.has(pageId(l)) || !isMobile()) return false
  const id = pageId(l)
  const y = scroll.get(id)!
  // A lazy page can finish mounting after the router has changed the URL.
  const sequence = ++restoring
  const html = document.documentElement
  html.classList.add('cb-restoring')
  let tries = 0
  function restore() {
    if (sequence !== restoring) return
    if (location.pathname === l.pathname && location.hash === l.hash) {
      window.scrollTo({ top: y, behavior: 'instant' })
      if (++tries < 6 && (tries <= 3 || y > html.scrollHeight - innerHeight + 2)) {
        requestAnimationFrame(restore)
        return
      }
    }
    html.classList.remove('cb-restoring')
  }
  restore()
  return true
}
const mobile = window.matchMedia('(any-pointer: coarse), (max-width: 760px)')
function isMobile() {
  return mobile.matches
}
function fallback(path: string) {
  if (path.startsWith('/works/browser-plugins/')) return '/works/browser-plugins'
  if (path.startsWith('/works/')) return '/works'
  return '/'
}
function stack(path: string) {
  let top: Layer | undefined,
    depth = 0
  for (const layer of layers.values())
    if (layer.path === path) {
      depth += layer.depth
      if (!top || layer.priority >= top.priority) top = layer
    }
  return { depth, top }
}

export function installMobileBack(router: Router) {
  const abort = new AbortController()
  const restoration = history.scrollRestoration
  function manageScroll() {
    history.scrollRestoration = isMobile() ? 'manual' : restoration
  }
  manageScroll()
  mobile.addEventListener('change', manageScroll, { signal: abort.signal })
  let current = router.state.location
  let index = Number(history.state?.idx ?? 0)
  let scheduled = 0
  let travel = 0
  let closingTo: number | undefined
  const groups = new Map<number, string>()
  groups.set(index, pageId(current))
  const blocked = () =>
    Array.from(router.state.blockers.values()).some((b) => b.state !== 'unblocked')
  function pop(n: number, closingLayer = false) {
    if (travel) return
    closingTo = closingLayer ? index - n : undefined
    travel = window.setTimeout(() => {
      travel = 0
    }, 650)
    void router.navigate(-n)
  }
  // Keep React Router's index intact, including when useBlocker cancels a POP.
  // Each real overlay step gets one otherwise identical same-document entry.
  function sync() {
    scheduled = 0
    if (travel || blocked() || router.state.navigation.state !== 'idle') return
    const { depth } = stack(current.pathname)
    const saved = level(current)
    if (!isMobile() && !saved) return
    const want = isMobile() ? depth : 0
    if (want > saved) {
      const state = { ...current.state, __cbBack: { base: pageId(current), depth: saved + 1 } }
      void router.navigate(url(current), { state, preventScrollReset: true })
    } else if (want < saved && index > 0) pop(Math.min(index, saved - want), true)
  }
  function enqueue() {
    if (!scheduled) scheduled = requestAnimationFrame(sync)
  }
  changed = enqueue
  mobile.addEventListener('change', enqueue, { signal: abort.signal })
  const unsub = router.subscribe((state) => {
    const next = state.location
    if (next.key === current.key) {
      if (blocked() && travel) {
        pageCommitted()
        clearTimeout(travel)
        travel = 0
      }
      return
    }
    const prev = current,
      prevIndex = index
    const nextIndex = Number(history.state?.idx ?? 0)
    const internal = url(prev) === url(next) && (level(prev) > 0 || level(next) > 0)
    const goingBack = state.historyAction === 'POP' && nextIndex < prevIndex
    if (isMobile() && !internal) {
      scroll.set(pageId(prev), scrollY)
      if (scroll.size > 45) scroll.delete(scroll.keys().next().value!)
      if (state.historyAction === 'PUSH') {
        rememberPage(pageId(prev), prev.pathname)
        for (const i of groups.keys()) if (i >= nextIndex) groups.delete(i)
      } else if (goingBack) forgetPage(pageId(prev))
    }
    current = next
    index = nextIndex
    groups.set(index, pageId(next))
    const syncedClose = travel !== 0 && closingTo === nextIndex
    if (travel) {
      clearTimeout(travel)
      travel = 0
    }
    if (internal && goingBack && !syncedClose) {
      // A POP requested by sync() acknowledges a layer already closed by the UI.
      // A new layer may have opened in the meantime. Only a distinct native Back
      // should dismiss it. enqueue() restores the new layer's history entry.
      const { depth, top } = stack(prev.pathname)
      if (depth > level(next)) top?.back()
    }
    enqueue()
  })
  function plan(): BackPlan | null {
    if (!isMobile() || travel) return null
    const confirm = document.querySelector<HTMLDialogElement>(
      'dialog[open][data-navigation-blocked]',
    )
    if (confirm)
      return {
        layer: true,
        run: () => {
          if (confirm.dispatchEvent(new Event('cancel', { cancelable: true }))) confirm.close()
        },
      }
    if (blocked()) return null
    const { top, depth } = stack(current.pathname)
    if (top)
      return {
        layer: true,
        run: () => {
          const active = stack(current.pathname)
          if (active.top === top && active.depth === depth) top.back()
        },
      }
    if (current.pathname === '/' || level(current) > 0) return null
    const at = current.key
    return {
      layer: false,
      preview: groups.get(index - 1),
      run: () => {
        if (current.key !== at || stack(current.pathname).depth) return
        if (index > 0) pop(1)
        else void router.navigate(fallback(current.pathname), { replace: true })
      },
    }
  }
  const stop = listenForSwipes(plan)
  enqueue()
  return () => {
    abort.abort()
    history.scrollRestoration = restoration
    stop()
    unsub()
    clearTimeout(travel)
    cancelAnimationFrame(scheduled)
    changed = () => {}
  }
}

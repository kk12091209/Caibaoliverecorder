import { previousPage, discardPages } from './snapshots'
import { foreground, frameAllows, watchFrames } from './surfaces'
import './swipe.css'

export type BackPlan = { layer: boolean; preview?: string; run: () => void }
const reduce = matchMedia('(prefers-reduced-motion: reduce)')

// A router POP can finish before or after two animation frames. Keep the
// destination pinned until the new tree has committed its layout.
let pending: (() => void) | undefined
export function pageCommitted() {
  pending?.()
}

// Move only the current surface. Keep transitions compositor-only and restore
// the exact previous inline styles on release or gesture cancellation.
function reveal(doc: Document, plan: BackPlan, clientY: number) {
  const el = foreground(doc, plan.layer)
  const root = el.id === 'root'
  const base = el.style.translate
  const under = document.createElement('div')
  under.className = 'cb-behind'
  under.inert = true
  const prev = plan.preview && previousPage(plan.preview)
  if (prev && prev.width === innerWidth) {
    under.append(prev.body)
    prev.body.style.transform = 'translateY(-' + prev.offset + 'px)'
  } else {
    const home = document.createElement('span')
    home.textContent = '★'
    under.append(home)
  }
  const badge = document.createElement('div')
  badge.className = 'cb-back-indicator'
  badge.setAttribute('aria-hidden', 'true')
  badge.textContent = '‹'
  badge.style.top = Math.min(innerHeight - 62, Math.max(28, clientY - 19)) + 'px'
  if (root && !reduce.matches) {
    document.body.insertBefore(under, el)
    el.classList.add('cb-sliding')
  }
  document.body.append(badge)
  let removed = false
  let timeout = 0
  const clear = () => {
    if (removed) return
    removed = true
    clearTimeout(timeout)
    if (pending === clear) pending = undefined
    el.style.translate = base
    el.classList.remove('cb-sliding')
    under.remove()
    badge.remove()
  }
  const paint = (dx: number, ready: boolean) => {
    if (!reduce.matches) {
      el.style.translate = dx + 'px 0'
      under.style.transform = 'translateX(' + Math.min(0, (dx - innerWidth) * 0.12) + 'px)'
    }
    badge.classList.toggle('cb-armed', ready)
    badge.style.opacity = String(Math.min(1, dx / 36))
  }
  const finish = (commit: boolean) => {
    if (reduce.matches || !el.isConnected || !el.animate) {
      clear()
      if (commit) plan.run()
      return Promise.resolve()
    }
    const from = el.style.translate
    const to = commit ? Math.max(innerWidth, el.offsetWidth) + 'px 0' : '0px 0'
    const time = commit ? 145 : 180
    const opts = {
      duration: time,
      easing: commit ? 'cubic-bezier(.25,.65,.3,1)' : 'cubic-bezier(.16,.85,.3,1)',
    }
    if (commit) under.classList.add('cb-settled')
    const anim = el.animate([{ translate: from }, { translate: to }], opts)
    badge.animate([{ opacity: badge.style.opacity }, { opacity: '0' }], {
      duration: time,
      fill: 'forwards',
    })
    if (under.isConnected)
      under.animate(
        [
          { transform: under.style.transform },
          { transform: commit ? 'translateX(0)' : 'translateX(-12%)' },
        ],
        { ...opts, fill: 'forwards' },
      )
    return anim.finished.then(() => {
      if (!commit) return clear()
      if (root && !plan.layer) {
        el.style.translate = to
        pending = clear
        // Covers cancelled navigation and external browser interruptions.
        timeout = window.setTimeout(clear, 900)
      } else clear()
      plan.run()
    }, clear)
  }
  return { paint, finish, clear }
}

function protectedTarget(el: Element) {
  if (
    el.closest(
      '[data-no-back],input,textarea,select,video,audio,[role=slider],[contenteditable=true]',
    )
  )
    return true
  for (let n: Element | null = el; n && n !== el.ownerDocument.body; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 3 && /^(scroll|auto)$/.test(getComputedStyle(n).overflowX))
      return true
  }
  return false
}

type Drag = {
  doc: Document
  plan: BackPlan
  x: number
  y: number
  time: number
  threshold: number
  lastX: number
  lastT: number
  v: number
  view?: ReturnType<typeof reveal>
}
export function listenForSwipes(plan: () => BackPlan | null) {
  const ctrl = new AbortController()
  const capture = { capture: true, signal: ctrl.signal }
  const passive = { ...capture, passive: true }
  let drag: Drag | undefined
  let busy = false
  function reset() {
    drag?.view?.clear()
    drag = undefined
  }
  function begin(e: TouchEvent) {
    reset()
    if (
      busy ||
      pending ||
      e.touches.length !== 1 ||
      (window.visualViewport && window.visualViewport.scale > 1.01)
    )
      return
    const next = plan()
    const target = e.target as Element | null
    if (!next || !target?.closest || protectedTarget(target)) return
    const p = e.touches[0]
    if (p.clientX < 24 || p.clientX > innerWidth - 24) return
    const doc = target.ownerDocument
    const win = doc.defaultView
    if (!win || win.getSelection()?.toString() || p.clientY > win.innerHeight - 16) return
    if (doc !== document && !frameAllows(win, target, p.clientX, p.clientY)) return
    const y = p.clientY + (win.frameElement?.getBoundingClientRect().top ?? 0)
    drag = {
      doc,
      plan: next,
      x: p.screenX,
      y: p.screenY,
      time: e.timeStamp,
      // A thumb starting near the right side has much less travel left.
      threshold: Math.min(
        144,
        Math.max(64, Math.min(innerWidth * 0.26, (innerWidth - p.clientX) * 0.7)),
      ),
      lastX: p.screenX,
      lastT: e.timeStamp,
      v: 0,
    }
    if (y < 30) drag = undefined
  }
  function move(e: TouchEvent) {
    const g = drag
    if (!g) return
    if (e.touches.length !== 1) return reset()
    const p = e.touches[0],
      dx = p.screenX - g.x,
      dy = Math.abs(p.screenY - g.y)
    if (!g.view) {
      if (Math.hypot(dx, dy) < 10) return
      if (!e.cancelable || dx < dy * 1.55 || dx <= 0) return reset()
      const offset = g.doc.defaultView?.frameElement?.getBoundingClientRect().top ?? 0
      g.view = reveal(g.doc, g.plan, p.clientY + offset)
    }
    if (e.cancelable) e.preventDefault()
    e.stopImmediatePropagation()
    if (e.timeStamp > g.lastT) {
      g.v = (p.screenX - g.lastX) / (e.timeStamp - g.lastT)
      g.lastX = p.screenX
      g.lastT = e.timeStamp
    }
    g.view.paint(Math.max(0, Math.min(innerWidth, dx - 6)), dx >= g.threshold)
  }
  function end(e: TouchEvent) {
    const g = drag
    drag = undefined
    if (!g?.view) return
    if (e.cancelable) e.preventDefault()
    e.stopImmediatePropagation()
    const dx = (e.changedTouches[0]?.screenX ?? g.lastX) - g.x
    const flick = dx >= 54 && e.timeStamp - g.lastT < 85 && g.v > 0.64 && e.timeStamp - g.time < 460
    const commit = e.type === 'touchend' && (dx >= g.threshold || flick) && g.v > -0.45
    busy = true
    void g.view.finish(commit).finally(() => {
      busy = false
    })
  }

  function attach(doc: Document) {
    const listeners = new AbortController()
    const options = { capture: true, signal: listeners.signal }
    doc.addEventListener('touchstart', begin, { ...options, passive: true })
    doc.addEventListener('touchmove', move, { ...options, passive: false })
    doc.addEventListener('touchend', end, { ...options, passive: false })
    doc.addEventListener('touchcancel', end, options)
    return () => {
      if (drag?.doc === doc) reset()
      listeners.abort()
    }
  }
  const detach = attach(document)
  const unwatch = watchFrames(attach)
  window.addEventListener('pagehide', reset, passive)
  window.addEventListener('popstate', reset, passive)
  window.addEventListener('orientationchange', reset, passive)
  return () => {
    ctrl.abort()
    unwatch()
    detach()
    reset()
    pageCommitted()
    discardPages()
  }
}

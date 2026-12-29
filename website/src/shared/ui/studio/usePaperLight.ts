import { useEffect } from 'react'

// Follow the pointer on the current paper surface. This is visual only: never submit,
// play, select, read a clipboard, or request permissions when entering a region.
const surfaces = [
  '.detail-feature',
  '.plugin-card',
  '.md-empty p',
  '.tp-panel',
  '.md-recent',
  '.md-form',
  '.md-link-queue',
  '.tp-recording',
  '.plugin-features>div',
  '.detail-steps li',
  '.tp-setting',
  '.tp-segment',
  '.md-recent li',
  '.work-index-row',
].join(',')
export function usePaperLight(path: string) {
  useEffect(() => {
    if (path === '/') return
    const pointer = window.matchMedia(
      '(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)',
    )
    let active: HTMLElement | null = null
    let raf = 0,
      x = 0,
      y = 0
    let tracking = false
    function reset() {
      tracking = false
      if (active) {
        delete active.dataset.lit
        active.style.removeProperty('--light-x')
        active.style.removeProperty('--light-y')
        active = null
      }
      if (raf) cancelAnimationFrame(raf)
      raf = 0
    }
    function paint() {
      raf = 0
      // Scrolling may move a new card under a stationary pointer. Hit-test the
      // actual painted surface rather than clearing the most recent move.
      const surface = document.elementFromPoint(x, y)?.closest<HTMLElement>(surfaces) ?? null
      if (surface !== active) {
        reset()
        tracking = true
        active = surface
      }
      if (!active) return
      const rect = active.getBoundingClientRect()
      active.style.setProperty('--light-x', Math.round(x - rect.left) + 'px')
      active.style.setProperty('--light-y', Math.round(y - rect.top) + 'px')
      active.dataset.lit = ''
    }
    function move(e: PointerEvent) {
      if (!pointer.matches || e.pointerType === 'touch' || !(e.target instanceof Element)) return
      tracking = true
      x = e.clientX
      y = e.clientY
      if (!raf) raf = requestAnimationFrame(paint)
    }
    const events = new AbortController()
    const opts = { signal: events.signal, passive: true }
    document.addEventListener('pointermove', move, opts)
    document.addEventListener('pointerleave', reset, opts)
    window.addEventListener('blur', reset, opts)
    window.addEventListener(
      'scroll',
      () => {
        if (tracking && !raf) raf = requestAnimationFrame(paint)
      },
      { ...opts, capture: true },
    )
    pointer.addEventListener('change', reset, opts)
    return () => {
      events.abort()
      reset()
    }
  }, [path])
}

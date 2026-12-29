import { useLayoutEffect, useRef, type RefObject } from 'react'

type Gate = (win: Window, target: Element, x: number, y: number) => boolean
type Attach = (doc: Document) => () => void
type FrameEntry = { allows: Gate; detach?: () => void }
const frames = new Map<HTMLIFrameElement, FrameEntry>()
let attach: Attach | undefined

function refresh(frame: HTMLIFrameElement, entry: FrameEntry) {
  entry.detach?.()
  entry.detach = frame.contentDocument ? attach?.(frame.contentDocument) : undefined
}

// Only an explicitly registered same-origin frame participates. Each owner
// defines where swiping can start, without exposing its private layout to the shell.
export function useSwipeFrame(ref: RefObject<HTMLIFrameElement | null>, allows: Gate) {
  const latest = useRef(allows)
  useLayoutEffect(() => {
    latest.current = allows
  })
  useLayoutEffect(() => {
    const frame = ref.current
    if (!frame) return
    const entry: FrameEntry = { allows: (...args) => latest.current(...args) }
    const load = () => refresh(frame, entry)
    frames.set(frame, entry)
    frame.addEventListener('load', load)
    load()
    return () => {
      frame.removeEventListener('load', load)
      frames.delete(frame)
      entry.detach?.()
    }
  }, [ref])
}
export function watchFrames(next: Attach) {
  attach = next
  frames.forEach((entry, frame) => refresh(frame, entry))
  return () => {
    attach = undefined
    for (const entry of frames.values()) entry.detach?.()
  }
}
export function frameAllows(win: Window, target: Element, x: number, y: number) {
  const frame = win.frameElement
  return frame instanceof HTMLIFrameElement && !!frames.get(frame)?.allows(win, target, x, y)
}

function surface(doc: Document) {
  return (
    Array.from(doc.querySelectorAll<HTMLElement>('dialog[open]')).at(-1) ??
    doc.querySelector<HTMLElement>('[data-back-surface="focus"]:not([hidden])') ??
    doc.querySelector<HTMLElement>('[data-back-surface]:not([hidden]):not(dialog)')
  )
}
export function foreground(doc: Document, layer: boolean) {
  const root = document.getElementById('root')!
  if (!layer) return root
  const active = surface(doc)
  if (active) return active
  // A swipe starting on the tool bar can still dismiss a sheet in its frame.
  for (const [frame] of frames) {
    const target = frame.contentDocument && surface(frame.contentDocument)
    if (target) return target
  }
  return root
}

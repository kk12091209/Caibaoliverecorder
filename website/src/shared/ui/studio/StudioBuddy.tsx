import { productFor } from '../../data/products'
import { useEffect, useRef } from 'react'
import { pictures } from './pictures'
import type { startStudio, StudioGesture } from './motion'
import './buddy.css'

type BuddyProps = { slug: string; quiet?: boolean; gesture?: StudioGesture }
export function StudioBuddy({ slug, quiet = false, gesture }: BuddyProps) {
  const animation = useRef<ReturnType<typeof startStudio> | null>(null)
  const el = useRef<HTMLDivElement>(null)
  const which = productFor(slug)?.pose ?? 2
  useEffect(() => {
    const node = el.current
    if (!node || quiet) return
    let disposed = false
    void import('./motion')
      .then(({ startStudio }) => {
        if (disposed) return
        animation.current = startStudio(node, which)
        animation.current.perform()
      })
      .catch(() => {
        /* The static artwork stays visible offline. */
      })
    return () => {
      disposed = true
      animation.current?.destroy()
      animation.current = null
      node.classList.remove('ready')
    }
  }, [which, quiet])
  useEffect(() => {
    animation.current?.perform()
  }, [gesture])
  return (
    <div
      className="studio-buddy"
      ref={el}
      data-gesture={gesture}
      aria-hidden="true"
      data-response="character"
    >
      <img src={pictures[which]} alt="" draggable={false} />
      <canvas width="360" height="360" />
    </div>
  )
}

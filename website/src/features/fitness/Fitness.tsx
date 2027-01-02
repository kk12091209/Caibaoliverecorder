import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ToolHeader } from '../../shared/ui/ToolHeader'
import { StudioBuddy } from '../../shared/ui/studio/StudioBuddy'
import { useBackLayer, useSwipeFrame } from '../../shared/mobile/back'
import { fitnessDocument } from './asset'
import './fitness.css'

type Viewer = Window & {
  caibaoBack?: () => void
  caibaoDepth?: () => number
  caibaoCanSwipe?: (target: Element, x: number, y: number) => boolean
}

export default function FitnessPage() {
  const navigate = useNavigate()
  const frame = useRef<HTMLIFrameElement>(null)
  const [depth, setDepth] = useState(0)
  useSwipeFrame(
    frame,
    (win, target, x, y) => (win as Viewer).caibaoCanSwipe?.(target, x, y) ?? false,
  )
  useBackLayer(depth, () => (frame.current?.contentWindow as Viewer | null)?.caibaoBack?.(), 30)

  useEffect(() => {
    document.title = '菜包健身助手 · 菜包宇宙'
    const node = frame.current!
    const sync = () => setDepth((node.contentWindow as Viewer | null)?.caibaoDepth?.() ?? 0)
    const closeLink = () => {
      void navigate(
        { search: window.location.search, hash: '' },
        { replace: true, preventScrollReset: true },
      )
    }
    node.addEventListener('caibao-close-link', closeLink)
    node.addEventListener('load', sync)
    node.addEventListener('caibao-stack', sync)
    sync()
    return () => {
      node.removeEventListener('caibao-close-link', closeLink)
      node.removeEventListener('load', sync)
      node.removeEventListener('caibao-stack', sync)
    }
  }, [navigate])

  return (
    <main id="content" className="fitness-app">
      <ToolHeader info="/works/fitness">
        <StudioBuddy slug="fitness" />
      </ToolHeader>
      {/* Keep the viewer's gestures, viewport and sheets isolated from the site layout. */}
      <iframe data-swipe-frame="" ref={frame} title="菜包健身助手" srcDoc={fitnessDocument} />
    </main>
  )
}

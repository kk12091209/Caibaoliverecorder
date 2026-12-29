import { useEffect, useId, useRef, type ReactNode } from 'react'
import { useBackLayer } from '../../../shared/mobile/back'
import { Cross2Icon } from '@radix-ui/react-icons'

export function Modal({
  title,
  children,
  close,
  wide = false,
  navigationBlocked = false,
  dirty = false,
  popPane,
}: {
  title: string
  children: ReactNode
  close: () => void
  wide?: boolean
  navigationBlocked?: boolean
  dirty?: boolean
  popPane?: () => void
}) {
  const dismiss = () => {
    if (!dirty || window.confirm('本次编辑尚未保存。放弃修改并返回吗？')) close()
  }
  const goBack = popPane ?? dismiss
  // A router blocker already owns a pending navigation. Do not add history
  // entries while the user is deciding whether to stay or leave.
  useBackLayer(navigationBlocked ? 0 : popPane ? 2 : 1, goBack, 40)
  const ref = useRef<HTMLDialogElement>(null)
  const label = useId()
  const backdropPress = useRef<{
    pointerId: number
    x: number
    y: number
    released: boolean
  } | null>(null)
  const outside = (x: number, y: number) => {
    const rect = ref.current!.getBoundingClientRect()
    return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom
  }
  useEffect(() => {
    const element = ref.current!
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    element.showModal()
    return () => {
      element.close()
      document.body.style.overflow = previous
    }
  }, [])
  return (
    <dialog
      ref={ref}
      data-navigation-blocked={navigationBlocked || undefined}
      className={`tp-modal ${wide ? 'tp-modal-wide' : ''}`}
      aria-labelledby={label}
      onCancel={(event) => {
        event.preventDefault()
        goBack()
      }}
      onPointerDownCapture={(event) => {
        backdropPress.current =
          event.button === 0 &&
          event.target === ref.current &&
          outside(event.clientX, event.clientY)
            ? {
                pointerId: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                released: false,
              }
            : null
      }}
      onPointerUpCapture={(event) => {
        const press = backdropPress.current
        if (press)
          press.released =
            press.pointerId === event.pointerId &&
            event.target === ref.current &&
            outside(event.clientX, event.clientY) &&
            Math.hypot(event.clientX - press.x, event.clientY - press.y) < 8
      }}
      onPointerCancelCapture={() => {
        backdropPress.current = null
      }}
      onClick={(event) => {
        const press = backdropPress.current
        backdropPress.current = null
        if (
          press?.released &&
          event.target === ref.current &&
          outside(event.clientX, event.clientY)
        )
          dismiss()
      }}
    >
      <header className="tp-modal-head">
        <div>
          <small>菜包口播助手</small>
          <h2 id={label}>{title}</h2>
        </div>
        <button type="button" className="tp-icon" aria-label="关闭弹窗" onClick={dismiss}>
          <Cross2Icon />
        </button>
      </header>
      {children}
    </dialog>
  )
}

import { useEffect, useMemo, useRef, useState } from 'react'
import { useBackLayer } from '../../../shared/mobile/back'
import {
  defaultAppearance,
  parseAppearance,
  PROMPT_APPEARANCE_KEY,
  resolvePromptTheme,
} from '../model/prompt-style'

export function usePreview(playing: boolean, editingLocked: boolean) {
  const [immersive, setImmersive] = useState(false)
  const [mirror, setMirror] = useState(false)

  const [appearance, setAppearance] = useState(() => {
    try {
      return parseAppearance(localStorage.getItem(PROMPT_APPEARANCE_KEY))
    } catch {
      return defaultAppearance()
    }
  })
  const [adjusting, setAdjusting] = useState(false)

  const theme = useMemo(
    () => resolvePromptTheme(appearance),
    [appearance.theme, appearance.customColors],
  )

  const previewRef = useRef<HTMLElement>(null)

  function focusMode(on: boolean) {
    setImmersive(on)
    setAdjusting(false)
    if (on) {
      previewRef.current?.focus()
      if (document.fullscreenEnabled)
        void document.documentElement.requestFullscreen().catch(() => {})
    } else if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
  }
  useEffect(() => {
    if (!immersive) return
    const preview = previewRef.current!
    let timer: number
    function wake() {
      preview.classList.remove('tp-idle')
      clearTimeout(timer)
      if (playing) timer = window.setTimeout(() => preview.classList.add('tp-idle'), 2600)
    }
    function exit() {
      if (!document.fullscreenElement) setImmersive(false)
    }
    wake()
    document.addEventListener('fullscreenchange', exit)
    const events = ['pointermove', 'pointerdown', 'keydown', 'focusin']
    events.forEach((name) => preview.addEventListener(name, wake))
    return () => {
      clearTimeout(timer)
      document.removeEventListener('fullscreenchange', exit)
      events.forEach((name) => preview.removeEventListener(name, wake))
      preview.classList.remove('tp-idle')
    }
  }, [immersive, playing])

  useEffect(
    () => () => {
      if (
        immersive &&
        document.fullscreenElement === document.documentElement &&
        previewRef.current === null
      )
        void document.exitFullscreen().catch(() => {})
    },
    [immersive],
  )

  useEffect(() => {
    try {
      localStorage.setItem(PROMPT_APPEARANCE_KEY, JSON.stringify(appearance))
    } catch {
      /* Appearance remains usable when storage is unavailable. */
    }
  }, [appearance])
  useEffect(() => {
    if (editingLocked) setAdjusting(false)
  }, [editingLocked])

  useBackLayer(immersive ? 1 : 0, () => focusMode(false), 20)
  useBackLayer(adjusting ? 1 : 0, () => setAdjusting(false), 25)

  return {
    previewRef,
    immersive,
    focusMode,
    adjusting,
    setAdjusting,
    mirror,
    setMirror,
    appearance,
    setAppearance,
    theme,
  }
}
export type Preview = ReturnType<typeof usePreview>

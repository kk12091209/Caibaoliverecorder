import { useEffect, useRef, useState } from 'react'
import { mediaPost, type MediaResult, type GallerySettings } from './lib/media-downloader'
import { galleryDelivery, galleryDefaults, mediaRoute } from './lib/download-plan'
import { prefersPhotoLibrary } from './lib/media-save'
import { parseLinks } from './lib/link-queue'
import type { RecentDownload } from './lib/recent-downloads'
import type { useDownloadHistory } from './useDownloadHistory'

const saveModeKey = 'caibao.downloader.saveMode'
// Keep preview, selection, gallery hydration and preference changes scoped to
// one media session. This hook never starts a file transfer.
export function useMediaSession(
  {
    remember,
    updateSelection,
  }: Pick<ReturnType<typeof useDownloadHistory>, 'remember' | 'updateSelection'>,
  setError: (message: string) => void,
  pending: boolean,
) {
  const appleMobile = prefersPhotoLibrary()
  const [settings, setSettings] = useState<GallerySettings>(galleryDefaults)
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<MediaResult | null>(null)
  const [selected, writeSelected] = useState<Set<number>>(() => new Set()),
    [multiple, setMultiple] = useState(false),
    [preview, writePreview] = useState<number | null>(null)
  const [chosenSaveMode, chooseMode] = useState<'file' | 'album'>(() => {
    try {
      if (localStorage.getItem(saveModeKey) === 'file') return 'file'
    } catch {
      /* private window */
    }
    return 'album'
  })
  const [motionPlayer, setMotionPlayer] = useState<{ index: number; url: string } | null>(null)
  const saveMode = appleMobile ? chosenSaveMode : 'file'
  const [liveGuideId, setLiveGuideId] = useState<string | null>(null)
  const activeCheck = useRef<AbortController | null>(null),
    lastResolve = useRef<{ text: string; result: MediaResult; ms: number; at: number }>(null),
    dialog = useRef<HTMLDialogElement>(null),
    opener = useRef<HTMLElement | null>(null),
    selectAll = useRef<HTMLInputElement>(null)

  useEffect(() => () => activeCheck.current?.abort(), [])
  const available =
    result?.assets.filter((asset) => !asset.unavailable).map((asset) => asset.index) || []
  const count = result?.assets.length || 0
  const all = available.length > 0 && selected.size === available.length
  const liveCount = result?.assets.filter((asset) => asset.type === 'livePhoto').length || 0
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selected.size > 0 && !all
  }, [selected, all, multiple])

  function setSaveMode(mode: 'album' | 'file') {
    chooseMode(mode)
    if (mode === 'album')
      setSettings((current) =>
        current.liveMode === 'pair'
          ? { ...current, liveMode: 'both', acceptStill: false }
          : current,
      )
    try {
      localStorage.setItem(saveModeKey, mode)
    } catch {
      /* keep in this tab */
    }
  }

  function resetConsent() {
    setSettings((current) => (current.acceptStill ? { ...current, acceptStill: false } : current))
  }

  function setSelected(next: Set<number>) {
    resetConsent()
    setLiveGuideId(null)
    writeSelected(next)
    if (result) updateSelection(result.sessionId, next)
  }

  function setPreview(index: number | null) {
    resetConsent()
    writePreview(index)
    setMotionPlayer(null)
  }

  function toggle(index: number) {
    const next = new Set(selected)
    next.has(index) ? next.delete(index) : next.add(index)
    setSelected(next)
  }

  function stopChecking() {
    activeCheck.current?.abort()
    activeCheck.current = null
    setChecking(false)
  }

  function resetSession() {
    setLiveGuideId(null)
    setPreview(null)
    dismissResult()
  }

  // Unlike editing the URL, stepping back must not abort file handoff or clear active jobs.
  function dismissResult() {
    stopChecking()
    lastResolve.current = null
    setResult(null)
    writeSelected(new Set())
    setMultiple(false)
    setSettings(galleryDefaults)
  }
  // A preview is usable immediately. Late desktop data may enrich only the same
  // work and the same selection. Changing input must never revive an old result.
  async function checkGallery() {
    const cached = lastResolve.current
    if (!cached || cached.result.kind !== 'images' || activeCheck.current) return
    const controller = new AbortController()
    activeCheck.current = controller
    setChecking(true)
    setError('')
    try {
      const media = await mediaPost(
        'resolve',
        { text: parseLinks(cached.text)[0] || cached.text },
        controller.signal,
      )
      if (controller.signal.aborted || cached !== lastResolve.current) return
      const previous = cached.result
      if (
        media.id !== previous.id ||
        media.kind !== previous.kind ||
        media.platform !== previous.platform
      )
        throw new Error('作品发生变化，请重新解析原链接。')
      lastResolve.current = { ...cached, result: media, at: performance.now() }
      const valid = new Set(media.assets.filter((a) => !a.unavailable).map((a) => a.index))
      writeSelected((current) => new Set([...current].filter((i) => valid.has(i))))
      resetConsent()
      setResult(media)
      updateSelection(previous.sessionId, undefined, media.sessionId, valid)
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : '暂时无法确认动态片段，请重新检查。')
    } finally {
      if (activeCheck.current === controller) {
        activeCheck.current = null
        setChecking(false)
      }
    }
  }

  function showMedia(value: MediaResult, text: string, ms: number, previous?: RecentDownload) {
    lastResolve.current = { text, result: value, ms, at: performance.now() }
    const selectable = value.kind === 'images' || value.assets.length > 1
    const initial = previous?.selected || (value.kind === 'video' ? [value.current || 1] : [])
    const available = new Set(value.assets.filter((a) => !a.unavailable).map((a) => a.index))
    const indices = initial.filter((i) => available.has(i))
    writeSelected(new Set(indices))
    setMultiple(value.kind === 'images' && indices.length > 0)
    setResult(value)
    if (selectable && !(previous?.kind === 'start' && value.linkedPart))
      remember(
        {
          id: value.sessionId,
          kind: 'session',
          route: mediaRoute(value),
          title: value.title,
          selected: indices,
          createdAt: previous?.createdAt || Date.now(),
        },
        previous?.id,
      )
    if (value.canHydrate) void checkGallery()
  }

  function openImage(index: number) {
    opener.current = document.activeElement as HTMLElement
    setPreview(index)
  }

  function closeImage() {
    dialog.current?.close()
    setPreview(null)
    opener.current?.focus()
  }
  useEffect(() => {
    if (preview !== null && !dialog.current?.open) dialog.current?.showModal()
  }, [preview])
  const image = preview !== null ? result?.assets.find((asset) => asset.index === preview) : null

  function restoreSelection(media: MediaResult, entry: RecentDownload) {
    stopChecking()
    setSettings(galleryDefaults)
    showMedia(media, media.url, 0, entry)
  }
  const selection = galleryDelivery(settings, result?.assets || [], selected, saveMode)
  const single = new Set(image ? [image.index] : [])
  const previewDelivery = galleryDelivery(settings, image ? [image] : [], single, saveMode)
  // An empty selection can preview ZIP format without overriding a later
  // single regular image's album preference.
  const galleryAction =
    !selected.size && liveCount && settings.liveMode === 'pvt'
      ? ({ mode: 'file', liveMode: 'pvt' } as const)
      : selection
  const galleryProps = {
    platform: result?.platform,
    hasDouyinMusic: result?.hasDouyinMusic,
    settings,
    onChange: (next: GallerySettings) => {
      setLiveGuideId(null)
      setSettings(next)
    },
    checking,
    onRecheck: checkGallery,
    album: saveMode === 'album',
    disabled: pending,
  }
  return {
    result,
    settings,
    saveMode,
    lastResolve,
    liveGuideId,
    setLiveGuideId,
    setMotionPlayer,
    resetSession,
    dismissResult,
    restoreSelection,
    showMedia,
    preferences: {
      appleMobile,
      saveMode,
      setSaveMode,
      checking,
      count,
      showZip: (image ? previewDelivery : galleryAction).liveMode === 'pvt',
      setMultiple,
    },
    media: result && {
      result,
      available,
      count,
      all,
      liveCount,
      selected,
      setSelected,
      selectAll,
      toggle,
      multiple,
      setMultiple,
      openImage,
      galleryProps,
      saveMode,
      delivery: { selection, galleryAction },
    },
    lightbox: {
      preview,
      dialog,
      closeImage,
      setPreview,
      count,
      image,
      motionPlayer,
      selected,
      setMultiple,
      toggle,
      galleryProps,
      delivery: { single, previewDelivery },
    },
  }
}

import { useEffect, useRef, useState } from 'react'
import {
  getDownloadJob,
  mediaPost,
  prepareDownloaderSession,
  supportsDownloadStart,
  type StartResult,
  type DownloadJob,
  type MediaResult,
} from './lib/media-downloader'
import { prepareParallelDownloads } from './lib/desktop-download'
import { clearAlbumProgress } from './lib/media-save'
import { useTransferGuard } from './useTransferGuard'
import { useFileTransfers, pauseDownload } from './useFileTransfers'
import { planDownload, mediaRoute } from './lib/download-plan'
import { useMediaSession } from './useMediaSession'
import { parseLinks, type QueueResult } from './lib/link-queue'
import {
  missingItems,
  partialNotice,
  resolveRetry,
  type ResolveRetry,
} from './lib/transfer-feedback'
import { newStartId, type RecentDownload } from './lib/recent-downloads'
import {
  awaitingReceipt,
  findRecentJob,
  invalidHistoryError,
  useDownloadHistory,
} from './useDownloadHistory'

export function useMediaDownloader() {
  const history = useDownloadHistory()
  const { recent, remember, forget, clearHistory: clearEntries } = history
  const [preparingFile, setPreparingFile] = useState(false)
  const [input, writeInput] = useState(''),
    [busy, setBusy] = useState(false),
    [error, writeError] = useState('')
  const [retryAction, setRetryAction] = useState<ResolveRetry | null>(null)
  function setError(message: string, action: ResolveRetry | null = null) {
    writeError(message)
    setRetryAction(action)
  }

  const [album, setAlbum] = useState<DownloadJob | null>(null)
  const [pending, setStarting] = useState(false)
  const activeResolve = useRef<AbortController | null>(null)
  const activeDownload = useRef<AbortController | null>(null)
  const session = useMediaSession(history, setError, pending)
  const {
    result,
    saveMode,
    settings,
    liveGuideId,
    setLiveGuideId,
    setMotionPlayer,
    lastResolve,
    showMedia,
    resetSession,
    restoreSelection,
    dismissResult,
    lightbox,
  } = session
  const {
    retryEntry,
    setRetryEntry,
    notice,
    setNotice,
    partsJob,
    restoreParts,
    partsSession,
    transferJobs,
    clearTransferList,
    deliverFile,
    guideFor,
    alreadyRequested,
    rememberDownload,
    cachedJob,
    forgetCached,
  } = useFileTransfers(history, setError)
  useTransferGuard(busy || pending)
  useEffect(() => {
    document.title = '菜包下载助手 · 菜包宇宙'
    void prepareParallelDownloads()
    void prepareDownloaderSession().catch(() => {})
    return () => {
      activeResolve.current?.abort()
      activeDownload.current?.abort()
    }
  }, [])
  function clearHistory() {
    clearAlbumProgress()
    clearEntries()
    if (retryAction?.kind === 'receipt') setRetryAction(null)
    setRetryEntry(null)
  }

  function cancelResolve() {
    // The independent service resolves first, then starts a separate file request.
    if (activeResolve.current) activeDownload.current?.abort()
    activeResolve.current?.abort()
    activeResolve.current = null
    setBusy(false)
    setPreparingFile(false)
  }

  function setInput(text: string, keepTransfers = false) {
    cancelResolve()
    activeDownload.current?.abort()
    activeDownload.current = null
    setStarting(false)
    setNotice('')
    setError('')
    setAlbum(null)
    clearTransferList(keepTransfers)
    setRetryEntry(null)
    writeInput(text)
    resetSession()
  }

  async function downloadLinkedVideo(media: MediaResult, resolveMs: number): Promise<QueueResult> {
    if (media.kind !== 'video') return 'select'
    const index = media.assets.length === 1 ? media.assets[0].index : media.linkedPart
    if (index === undefined) return 'select'
    return (await download([index], undefined, media, resolveMs)) ? 'sent' : 'failed'
  }

  async function resolve(
    text = input,
    startDownload = false,
    queued = false,
  ): Promise<QueueResult> {
    if (activeResolve.current || activeDownload.current) return 'cancelled'
    if (!text.trim()) {
      setError('请先粘贴一个分享链接。')
      return 'failed'
    }
    const cached = lastResolve.current
    if (startDownload && cached?.text === text && performance.now() - cached.at < 60000)
      return downloadLinkedVideo(cached.result, cached.ms)
    setInput(queued ? input : text, queued)
    const controller = new AbortController()
    activeResolve.current = controller
    setBusy(true)
    const source = parseLinks(text)[0] || text
    const combined = startDownload && saveMode === 'file' && supportsDownloadStart(source)
    setPreparingFile(combined)
    setRetryEntry(null)
    const began = performance.now()
    let receipt: RecentDownload | undefined
    try {
      let value: MediaResult, started: StartResult | undefined
      if (combined) {
        receipt = {
          id: newStartId(),
          kind: 'start',
          route: 'main',
          title: '待确认的作品',
          createdAt: Date.now(),
        }
        remember(receipt)
        started = await mediaPost(
          'start',
          { text: source, requestId: receipt.id, deferGallery: true },
          controller.signal,
        )
        value = started.media
      } else
        value = await mediaPost('resolve', { text: source, deferGallery: true }, controller.signal)
      if (controller.signal.aborted) return 'cancelled'
      const ms = Math.round(performance.now() - began)
      showMedia(value, text, ms, receipt)
      if (started?.job) {
        const index = value.assets.length === 1 ? value.assets[0].index : value.linkedPart
        const key = value.sessionId + ':' + index + ':file'
        await deliverFile(
          started.job,
          value.title,
          key,
          controller.signal,
          'main',
          true,
          { startMs: ms },
          receipt,
        )
        return 'sent'
      }
      if (startDownload && !combined) {
        const result = await downloadLinkedVideo(value, ms)
        return controller.signal.aborted ? 'cancelled' : result
      }
      return 'select'
    } catch (reason) {
      if (!controller.signal.aborted) {
        const action = resolveRetry(reason, startDownload, receipt)
        if (receipt && action.kind === 'resolve') forget(receipt.id)
        const message =
          reason instanceof TypeError
            ? '网络连接中断，已保留原链接。'
            : reason instanceof Error
              ? reason.message
              : '解析失败，请重试。'
        // Queues already keep a retry button next to each failed URL.
        setError(message, queued && action.kind === 'resolve' ? null : action)
        return 'failed'
      }
      return 'cancelled'
    } finally {
      if (activeResolve.current === controller) {
        activeResolve.current = null
        setBusy(false)
        setPreparingFile(false)
      }
    }
  }

  async function retryDownload(entry: RecentDownload) {
    if (activeDownload.current || activeResolve.current) return
    const controller = new AbortController()
    activeDownload.current = controller
    setStarting(true)
    setError('')
    setNotice('')
    setRetryEntry(null)
    try {
      const value = await findRecentJob(entry, controller.signal)
      controller.signal.throwIfAborted()
      if (value.state === 'pending') {
        setRetryEntry(entry)
        setNotice('服务器仍在解析，可以稍后在最近任务中继续。')
        return
      }
      if (value.state === 'failed') {
        forget(entry.id)
        throw new Error(value.error)
      }
      if (value.state === 'selection') {
        writeInput(value.media.url)
        clearTransferList()
        restoreSelection(value.media, entry)
        setNotice('已恢复选择，请确认后保存。')
        return
      }
      if (entry.album) {
        setAlbum(value.job)
        return
      }
      if (value.job.downloads) {
        if (value.job.status === 'failed' || value.job.status === 'cancelled') {
          forget(entry.id)
          throw new Error(value.job.error || '原任务已停止，请重新选择需要的分 P。')
        }
        restoreParts(value.job)
        return
      }
      await deliverFile(
        value.job,
        'media' in value ? value.media.title : entry.title,
        'retry:' + value.job.id,
        controller.signal,
        entry.route,
        true,
        {},
        entry,
      )
    } catch (e) {
      if (!controller.signal.aborted) {
        if (awaitingReceipt(entry, e)) {
          setRetryEntry(entry)
          setNotice('下载请求尚未确认，请稍后在最近任务中查看。')
        } else if (invalidHistoryError(e)) {
          forget(entry.id)
          setError('这个任务已过期或当前会话无法访问，请重新提交链接。')
        } else setError(e instanceof Error ? e.message : '暂时无法读取任务，请稍后重试。')
      }
    } finally {
      if (activeDownload.current === controller) {
        activeDownload.current = null
        setStarting(false)
      }
    }
  }

  function showAlbum(
    job: DownloadJob,
    title: string,
    route: RecentDownload['route'],
    sessionId?: string,
  ) {
    remember(
      { id: job.id, kind: 'job', album: true, route, title, createdAt: Date.now() },
      sessionId,
    )
    setAlbum(job)
    setNotice('')
  }

  async function retryFailed(job: DownloadJob, mode: 'album' | 'zip' | 'files' = 'files') {
    if (activeDownload.current || activeResolve.current || !job.failedIndices?.length) return
    // A recovery request creates a fresh job ID. Keep the original ID as the
    // in-flight key so a second tap cannot enqueue another recovery.
    const recoveryKey = 'recover:' + job.id
    if (mode !== 'album' && alreadyRequested(recoveryKey, false)) return
    const entry = recent.find((row) => row.id === job.id)
    const title = entry?.title || result?.title || '图集'
    const route = entry?.route || (result ? mediaRoute(result) : 'main')
    const controller = new AbortController()
    activeDownload.current = controller
    setStarting(true)
    setError('')
    setNotice('')
    setRetryEntry(null)
    setAlbum(null)
    try {
      const next = await mediaPost(
        `jobs/${job.id}/retry`,
        { rebuild: mode === 'zip', keepAnimations: !!job.animationLimits?.length },
        controller.signal,
      )
      controller.signal.throwIfAborted()
      if (mode === 'album') showAlbum(next, title + ' · 补下', route)
      else
        await deliverFile(
          next,
          title + (mode === 'zip' ? ' · 完整图集' : ' · 补下'),
          recoveryKey,
          controller.signal,
          route,
          true,
        )
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : '补下失败，请重试。')
    } finally {
      if (activeDownload.current === controller) {
        activeDownload.current = null
        setStarting(false)
      }
    }
  }

  async function download(
    indices: number[],
    requestedIntent?: 'download' | 'motion' | 'album',
    media = result,
    resolveMs = lastResolve.current?.ms,
  ) {
    if (!media || activeDownload.current) return
    const plan = planDownload(media, indices, settings, saveMode, requestedIntent)
    if (!plan) return
    const { intent, motion, request, key, liveZip, route } = plan
    setError('')
    setNotice('')
    if (intent !== 'motion' && lightbox.preview !== null) lightbox.closeImage()
    const showMotion = (job: DownloadJob) => {
      if (motion) setMotionPlayer({ index: motion.index, url: job.files[0].previewUrl })
    }
    if (intent === 'download' && alreadyRequested(key, request.delivery === 'parts')) return
    const controller = new AbortController()
    activeDownload.current = controller
    setStarting(true)
    try {
      let existing = cachedJob(key)
      if (existing) {
        try {
          existing = await getDownloadJob(existing.id, controller.signal)
        } catch {
          controller.signal.throwIfAborted()
          forgetCached(key)
          existing = undefined
        }
      }
      if (existing) {
        if (intent === 'album') showAlbum(existing, media.title, route, media.sessionId)
        else if (intent === 'motion') showMotion(existing)
        else {
          await deliverFile(existing, media.title, key, controller.signal, route, true, {
            resolveMs,
          })
          if (liveZip) setLiveGuideId(existing.id)
        }
        return true
      }
      const began = performance.now()
      let job = await mediaPost('jobs', request, controller.signal)
      if (controller.signal.aborted) return
      if (intent === 'download') {
        await deliverFile(
          job,
          media.title,
          key,
          controller.signal,
          route,
          media.kind === 'video' || indices.length > 1,
          { resolveMs, jobRequestMs: Math.round(performance.now() - began) },
        )
        if (liveZip) setLiveGuideId(job.id)
        return true
      }
      if (intent === 'album') {
        showAlbum(job, media.title, route, media.sessionId)
        return true
      }
      while (job.status === 'queued' || job.status === 'running') {
        setNotice('正在准备动态预览…')
        await pauseDownload(controller.signal, 900)
        job = await getDownloadJob(job.id, controller.signal)
      }
      controller.signal.throwIfAborted()
      if (job.status !== 'done') throw new Error(job.error || '下载已取消，请重试。')
      rememberDownload(key, job)
      showMotion(job)
      setNotice('')
      return true
    } catch (reason) {
      if (!controller.signal.aborted) {
        if (invalidHistoryError(reason) && lastResolve.current?.result === media)
          lastResolve.current = null
        setNotice('')
        setError(reason instanceof Error ? reason.message : '创建下载失败。')
      }
    } finally {
      if (activeDownload.current === controller) {
        activeDownload.current = null
        setStarting(false)
      }
    }
  }

  const guideJob = guideFor(liveGuideId)
  const currentTransfer = retryEntry && transferJobs.find((job) => job.id === retryEntry.id)
  const interrupted = currentTransfer && missingItems(currentTransfer) ? currentTransfer : null
  return {
    dismissResult,
    form: {
      ...session.preferences,
      input,
      setInput,
      setError,
      result,
      preparingFile,
      busy,
      pending,
      resolve,
      cancelResolve,
      runLink: (url: string, quick: boolean) => resolve(url, quick, true),
      matchesResult:
        !!result && lastResolve.current?.result === result && lastResolve.current.text === input,
    },
    feedback: {
      error,
      setError,
      notice: interrupted ? partialNotice(interrupted) : notice,
      retryEntry: interrupted ? null : retryEntry,
      retryAction,
      retryResolve: () => {
        if (!retryAction || busy || pending) return
        if (retryAction.kind === 'receipt') void retryDownload(retryAction.entry)
        else void resolve(input, retryAction.download)
      },
      recent,
      busy,
      pending,
      retryDownload,
      partsJob,
      partsSession,
      sessionId: result?.sessionId,
      download,
      preparingFile,
    },
    media: session.media && { ...session.media, pending, download, guideJob },
    transfers: { transferJobs, guideJob, busy, pending, retryFailed },
    history: { busy, pending, hasResult: !!result, error, recent, clearHistory, retryDownload },
    lightbox: { ...lightbox, download, pending, error, notice },
    album,
    setAlbum,
  }
}

export type DownloadView = ReturnType<typeof useMediaDownloader>

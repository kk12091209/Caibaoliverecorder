import { useEffect, useRef, useState } from 'react'
import { getDownloadJob, type DownloadJob } from './lib/media-downloader'
import { startBrowserDownload, type BrowserTransfer } from './lib/desktop-download'
import type { RecentDownload } from './lib/recent-downloads'
import { missingItems, partialNotice } from './lib/transfer-feedback'
import type { useDownloadHistory } from './useDownloadHistory'

const browserDownloadNotice = '已发出下载请求。浏览器下载列表出现任务后，可以关闭此页。'

export function pauseDownload(signal: AbortSignal, ms: number) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      timer = window.setTimeout(() => {
        signal.removeEventListener('abort', abort)
        resolve()
      }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}
type TransferJob = DownloadJob & {
  title?: string
  startMs?: number
  resolveMs?: number
  jobRequestMs?: number
  browser?: BrowserTransfer
}

// Once handed off, browser transfers live beyond any one media selection.
// Replacing a link or dismissing a panel must not stop active observers.
export function useFileTransfers(
  { remember, forget }: Pick<ReturnType<typeof useDownloadHistory>, 'remember' | 'forget'>,
  setError: (message: string) => void,
) {
  const [retryEntry, setRetryEntry] = useState<RecentDownload | null>(null)
  const [notice, setNotice] = useState(''),
    [partsJob, setPartsJob] = useState<DownloadJob | null>(null),
    [partsSession, setPartsSession] = useState<string | null>(null)
  const [transferJobs, setTransferJobs] = useState<TransferJob[]>([])
  const ready = useRef(new Map<string, DownloadJob>())
  const browserDownloads = useRef(new Map<string, AbortController>())
  const workerDownloads = useRef(new Set<string>())

  useEffect(() => {
    const downloads = browserDownloads.current
    return () => {
      for (const controller of downloads.values()) controller.abort()
      downloads.clear()
    }
  }, [])
  function rememberDownload(key: string, job: DownloadJob) {
    if (job.files.some((file) => file.douyinAudio === 'unavailable')) {
      ready.current.delete(key)
      return
    }
    ready.current.set(key, job)
    if (ready.current.size > 8) ready.current.delete(ready.current.keys().next().value!)
  }

  async function observeBrowserDownload(
    job: DownloadJob,
    key: string,
    title: string,
    controller: AbortController,
  ) {
    let failures = 0
    try {
      while (job.status === 'queued' || job.status === 'running') {
        await pauseDownload(controller.signal, Math.min(30000, 2000 * (failures + 1)))
        try {
          job = await getDownloadJob(job.id, controller.signal)
          controller.signal.throwIfAborted()
          setTransferJobs((current) =>
            current.map((value) =>
              value.id === job.id ? { ...value, ...job, monitoringError: undefined } : value,
            ),
          )
          if (job.downloads) setPartsJob((current) => (current?.id === job.id ? job : current))
          failures = 0
        } catch (reason) {
          if (controller.signal.aborted) return
          failures++
          if (failures >= 3)
            setTransferJobs((current) =>
              current.map((value) =>
                value.id === job.id
                  ? {
                      ...value,
                      monitoringError: '暂时无法读取任务状态，请同时查看浏览器下载列表。',
                    }
                  : value,
              ),
            )
          if (
            reason &&
            typeof reason === 'object' &&
            'status' in reason &&
            [401, 403, 404, 410].includes(Number(reason.status))
          ) {
            forget(job.id)
            setTransferJobs((rows) =>
              rows.map((row) =>
                row.id === job.id
                  ? {
                      ...row,
                      status: 'cancelled',
                      monitoringError: '任务已过期或当前会话无法访问，请重新解析链接。',
                    }
                  : row,
              ),
            )
            return
          }
        }
      }
      if (controller.signal.aborted) return
      if (job.status === 'done') rememberDownload(key, job)
      else if (!job.failedIndices?.length) {
        forget(job.id)
        setError(`“${title}”下载准备失败：${job.error || '任务已取消'}，请重新下载。`)
      }
    } catch {
      /* Leaving the page stops observation, not the browser's transfer. */
    } finally {
      browserDownloads.current.delete(key)
    }
  }

  async function handoffParts(job: DownloadJob, signal?: AbortSignal) {
    setPartsJob(job)
    for (const part of job.downloads || []) {
      await startBrowserDownload(part.url, part.name, { parallel: part.ready, signal })
    }
    setNotice(
      `已请求分别下载 ${job.downloads?.length || 0} 个 MP4。若浏览器询问，请允许下载多个文件，也可点击下方链接单独下载。所选任务都出现在浏览器下载列表后，可以关闭此页。`,
    )
  }

  async function deliverFile(
    job: DownloadJob,
    title: string,
    key: string,
    signal: AbortSignal,
    route: 'main' | 'xhs',
    parallel: boolean,
    timings: Pick<TransferJob, 'resolveMs' | 'jobRequestMs' | 'startMs'> = {},
    receipt?: RecentDownload,
  ) {
    if (missingItems(job)) {
      setTransferJobs((rows) =>
        [{ ...job, title }, ...rows.filter((row) => row.id !== job.id)].slice(0, 4),
      )
      setNotice(partialNotice(job))
      return
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      forget(job.id)
      if (receipt) forget(receipt.id)
      throw new Error(job.error || '原任务已停止，请重新提交链接。')
    }
    const entry: RecentDownload = {
      kind: 'job',
      id: job.id,
      title,
      route,
      createdAt: receipt?.createdAt || Date.now(),
    }
    remember(entry, receipt?.id || key.split(':')[0])
    setRetryEntry(entry)
    setTransferJobs((rows) =>
      [{ ...job, title, ...timings }, ...rows.filter((row) => row.id !== job.id)].slice(0, 4),
    )
    if (job.downloads) {
      setPartsSession(key.split(':')[0])
      await handoffParts(job, signal)
    } else {
      const file = job.status === 'done' ? job.archive || job.files[0] : undefined
      workerDownloads.current.add(key)
      try {
        const observed = await startBrowserDownload(
          file?.url || job.downloadUrl,
          file?.name || '',
          {
            parallel: file ? file.bytes >= 2 * 1024 ** 2 : parallel,
            signal,
            onTransfer: (browser) => {
              if (browser?.state !== 'running') workerDownloads.current.delete(key)
              if (browser)
                setTransferJobs((rows) =>
                  rows.map((row) => (row.id === job.id ? { ...row, browser } : row)),
                )
            },
          },
        )
        if (!observed) workerDownloads.current.delete(key)
      } catch (e) {
        workerDownloads.current.delete(key)
        throw e
      }
      setNotice(browserDownloadNotice)
    }
    signal.throwIfAborted()
    if (!browserDownloads.current.has(key)) {
      const observation = new AbortController()
      browserDownloads.current.set(key, observation)
      void observeBrowserDownload(job, key, title, observation)
    }
  }

  function clearTransferList(keepTransfers = false) {
    setPartsJob(null)
    if (!keepTransfers) setTransferJobs([])
  }

  // Recover links without asking the browser to download completed parts again.
  function restoreParts(job: DownloadJob) {
    if (partsJob?.id !== job.id) setPartsSession(null)
    setPartsJob(job)
    setNotice('请在下方选择尚未进入浏览器下载列表的分 P。')
  }

  function alreadyRequested(key: string, parts: boolean) {
    if (!browserDownloads.current.has(key) && !workerDownloads.current.has(key)) return false
    setNotice(
      parts
        ? '已请求分别下载所选分 P。所选任务都出现在浏览器下载列表后，可以关闭此页。'
        : browserDownloadNotice,
    )
    return true
  }

  function guideFor(liveGuideId: string | null) {
    const latest = transferJobs[0]
    return latest &&
      latest.id === liveGuideId &&
      !['failed', 'cancelled'].includes(latest.status) &&
      !['failed', 'cancelled'].includes(latest.browser?.state || '')
      ? latest.id
      : null
  }

  return {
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
    cachedJob: (key: string) => ready.current.get(key),
    forgetCached: (key: string) => ready.current.delete(key),
  }
}

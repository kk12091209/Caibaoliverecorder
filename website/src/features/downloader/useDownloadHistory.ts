import { useEffect, useState } from 'react'
import {
  getMediaSession,
  getDownloadJob,
  getDownloadStart,
  type DownloadJob,
} from './lib/media-downloader'
import {
  readRecentDownloads,
  updateRecentDownloads,
  storageKey,
  type RecentDownload,
} from './lib/recent-downloads'

export function invalidHistoryError(reason: unknown) {
  return (
    !!reason &&
    typeof reason === 'object' &&
    'status' in reason &&
    [401, 403, 404, 410].includes(Number(reason.status))
  )
}
// A second tab can read local storage while the first POST is still in transit.
export function awaitingReceipt(entry: RecentDownload, error: unknown) {
  return (
    entry.kind === 'start' &&
    Date.now() - entry.createdAt < 15000 &&
    !!error &&
    typeof error === 'object' &&
    'status' in error &&
    Number(error.status) === 404
  )
}
export async function findRecentJob(entry: RecentDownload, signal: AbortSignal) {
  if (entry.kind === 'session')
    return {
      state: 'selection' as const,
      media: await getMediaSession(entry.id, entry.route, signal),
      job: null,
    }
  if (entry.kind === 'start') return getDownloadStart(entry.id, signal)
  return { state: 'ready' as const, job: await getDownloadJob(entry.id, signal, entry.route) }
}
function usable(job: DownloadJob) {
  return (
    job.status !== 'cancelled' &&
    (job.status !== 'failed' || !!job.failedIndices?.length || !!job.files.length)
  )
}
export function useDownloadHistory() {
  const [recent, setRecent] = useState(readRecentDownloads)
  function change(fn: (rows: RecentDownload[]) => RecentDownload[]) {
    setRecent(updateRecentDownloads(fn))
  }
  const forget = (id: string) => change((rows) => rows.filter((row) => row.id !== id))
  function remember(entry: RecentDownload, previousId?: string) {
    change((rows) => [entry, ...rows.filter((row) => row.id !== entry.id && row.id !== previousId)])
  }
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    const refresh = () => setRecent(readRecentDownloads())
    const storage = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) refresh()
    }
    window.addEventListener('storage', storage)
    // Only recheck saved entries on entry. A temporary outage must leave the
    // recovery handle intact. Never trigger a native download in the background.
    for (const entry of readRecentDownloads()) {
      void findRecentJob(entry, signal)
        .then((result) => {
          if (signal.aborted || result.state === 'pending') return
          if (result.state === 'failed' || (result.state === 'ready' && !usable(result.job)))
            return forget(entry.id)
          if (entry.kind === 'start' && 'media' in result) {
            const row: RecentDownload = {
              ...entry,
              id: result.job?.id || result.media.sessionId,
              kind: result.job ? 'job' : 'session',
              title: result.media.title,
            }
            change((rows) =>
              rows.some((r) => r.id === entry.id)
                ? [row, ...rows.filter((r) => r.id !== entry.id && r.id !== row.id)]
                : rows,
            )
          }
        })
        .catch((e) => {
          if (!signal.aborted && !awaitingReceipt(entry, e) && invalidHistoryError(e))
            forget(entry.id)
        })
    }
    return () => {
      controller.abort()
      window.removeEventListener('storage', storage)
    }
  }, [])
  function updateSelection(id: string, selected?: Set<number>, newId = id, valid?: Set<number>) {
    change((rows) =>
      rows.map((row) =>
        row.kind === 'session' && row.id === id
          ? {
              ...row,
              id: newId,
              selected: selected ? [...selected] : row.selected?.filter((i) => valid?.has(i)),
            }
          : row,
      ),
    )
  }
  return { recent, remember, forget, updateSelection, clearHistory: () => change(() => []) }
}

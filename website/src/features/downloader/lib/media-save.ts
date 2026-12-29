import type { DownloadFile } from './media-downloader'

// Keep large movies out of a mobile tab's heap. Larger files still use the
// native downloader, from which iOS can share the file to Photos.
export const ALBUM_BATCH_BYTES = 128 * 1024 ** 2
export const ALBUM_BATCH_COUNT = 10
export function prefersPhotoLibrary(
  device: Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'> = navigator,
) {
  return (
    /iPhone|iPad/i.test(device.userAgent) ||
    (device.platform === 'MacIntel' && device.maxTouchPoints > 1)
  )
}
export function albumBatch(files: DownloadFile[], start: number) {
  const batch: DownloadFile[] = []
  let bytes = 0
  for (const file of files.slice(start)) {
    if (
      batch.length &&
      (batch.length >= ALBUM_BATCH_COUNT || bytes + file.bytes > ALBUM_BATCH_BYTES)
    )
      break
    batch.push(file)
    bytes += file.bytes
    if (bytes > ALBUM_BATCH_BYTES) break
  }
  return batch
}

// The share sheet doesn't report whether a photo was actually saved. Remember
// only the current group, never an inferred completion or a media URL.
const progressKey = 'caibao.downloader.album.v1'
const progressTtl = 2 * 60 * 60 * 1000
type AlbumPosition = { job: string; first: string; last: string; at: number }
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{36}$/.test(value)

export function clearAlbumProgress() {
  try {
    localStorage.removeItem(progressKey)
  } catch {
    // Storage can be disabled by the browser.
  }
}

function albumPositions(current?: AlbumPosition) {
  const rows: AlbumPosition[] = current ? [current] : []
  try {
    const raw = localStorage.getItem(progressKey)
    const now = Date.now()
    let saved: unknown
    try {
      saved = raw && raw.length < 8192 ? JSON.parse(raw) : []
    } catch {
      saved = []
    }
    if (Array.isArray(saved)) {
      for (const item of saved) {
        if (!item || typeof item !== 'object') continue
        const { job, first, last, at } = item
        if (
          validId(job) &&
          validId(first) &&
          validId(last) &&
          Number.isSafeInteger(at) &&
          at <= now &&
          at > now - progressTtl &&
          !rows.some((row) => row.job === job)
        )
          rows.push({ job, first, last, at })
        if (rows.length === 6) break
      }
    }
    const value = rows.length ? JSON.stringify(rows) : null
    if (value !== raw) {
      if (value) localStorage.setItem(progressKey, value)
      else clearAlbumProgress()
    }
  } catch {
    // The dialog remains usable when persistent storage is unavailable.
  }
  return rows
}

export function rememberAlbumGroup(job: string, first: string, last: string) {
  if (validId(job) && validId(first) && validId(last))
    albumPositions({ job, first, last, at: Date.now() })
}

export function restoreAlbumGroup(job: string, files: DownloadFile[]) {
  const position = albumPositions().find((row) => row.job === job)
  if (position) {
    const start = files.findIndex((file) => file.id === position.first)
    if (start >= 0) {
      const batch = albumBatch(files, start)
      const last = batch.findIndex((file) => file.id === position.last)
      if (last >= 0) return { start, batch: batch.slice(0, last + 1) }
    }
  }
  return { start: 0, batch: albumBatch(files, 0) }
}

// Keep the original order even when an iOS share target rejects mixed media.
// Zero means that even the first file must use the native download link.
export function albumShareCount(
  files: File[],
  canShare: (files: File[]) => boolean,
  rejected = false,
) {
  const supported = (group: File[]) => {
    try {
      return canShare(group)
    } catch {
      return false
    }
  }
  if (!files.length) return 0
  if (!rejected && supported(files)) return files.length
  const kind = files[0].type.split('/')[0]
  const different = files.findIndex((file) => file.type.split('/')[0] !== kind)
  for (let n = different < 0 ? files.length - 1 : different; n > 0; n--)
    if (supported(files.slice(0, n))) return n
  return 0
}

const rangeThreshold = 2 * 1024 ** 2
const rangeModule = '/downloader-range-transfer.mjs'
type RangeTransfer = {
  downloadAddress: (url: string, origin: string) => unknown
  acceleratedDownload: (request: Request, options: { parallel: number }) => Promise<Response>
}

function albumAddress(file: DownloadFile) {
  if (typeof window === 'undefined' || !file.etag || !/^"[^"\s]+"$/.test(file.etag)) return
  let url: URL
  try {
    url = new URL(file.url, window.location.origin)
  } catch {
    // The ordinary per-file error handler can keep the rest of this batch.
    return
  }
  const match = /^\/api\/downloader-xhs-v2\/jobs\/[a-f0-9]{36}\/files\/([a-f0-9]{36})$/.exec(
    url.pathname,
  )
  if (
    url.origin === window.location.origin &&
    match &&
    match[1] === file.id &&
    !url.username &&
    !url.password
  )
    return url
}

async function readAlbumFile(file: DownloadFile, url: URL | undefined, signal: AbortSignal) {
  if (url && file.bytes >= rangeThreshold && typeof AbortSignal.any === 'function') {
    // Deployed as a public module shared with the existing transfer worker.
    // Older workers or cached modules may still know only the main API.
    const ranges: RangeTransfer | undefined = await import(/* @vite-ignore */ rangeModule).catch(
      () => undefined,
    )
    signal.throwIfAborted()
    if (ranges?.downloadAddress(url.href, url.origin))
      return ranges.acceleratedDownload(new Request(url, { signal }), { parallel: 2 })
  }
  return fetch(file.url, { signal })
}

export async function fetchAlbumFiles(
  files: DownloadFile[],
  signal: AbortSignal,
  onProgress: (bytes: number, total: number) => void,
  cache?: Map<string, File>,
) {
  const total = files.reduce((n, file) => n + file.bytes, 0),
    result: File[] = []
  let received = 0
  if (total > ALBUM_BATCH_BYTES)
    throw new Error('这个文件较大，请使用“下载文件”，再从系统文件中分享到相册。')
  // The cache is owned by one open dialog. Bound it to this batch and keep
  // only files which passed the MIME and exact-length checks on the device.
  for (const [id, data] of cache || []) {
    if (
      !files.some(
        (f) => f.id === id && f.bytes === data.size && f.type === data.type && f.name === data.name,
      )
    )
      cache?.delete(id)
    else received += data.size
  }
  if (received) onProgress(received, total)
  const addresses = files.map(albumAddress)
  async function transfer(file: DownloadFile, url: URL | undefined) {
    const response = await readAlbumFile(file, url, signal)
    if (
      !response.ok ||
      response.headers.get('content-type')?.split(';')[0] !== file.type ||
      (url && response.headers.get('etag') !== file.etag)
    ) {
      await response.body?.cancel().catch(() => {})
      throw new Error('文件传输失败，请重新准备。')
    }
    const reader = response.body?.getReader()
    if (!reader) throw new Error('当前浏览器无法读取文件。')
    const chunks: Uint8Array<ArrayBuffer>[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        signal.throwIfAborted()
        if (done) break
        size += value.byteLength
        received += value.byteLength
        if (size > file.bytes || received > ALBUM_BATCH_BYTES)
          throw new Error('文件大小发生变化，请重新准备。')
        chunks.push(value)
        onProgress(received, total)
      }
      if (size !== file.bytes) throw new Error('文件没有传输完整，请重新准备。')
      return new File(chunks, file.name, { type: file.type })
    } catch (error) {
      // Only roll back this file. Its neighbour may have made progress meanwhile.
      received -= size
      throw error
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
  let failure: Error | undefined
  async function prepare(index: number) {
    signal.throwIfAborted()
    const file = files[index]
    const saved = cache?.get(file.id)
    if (saved) {
      result[index] = saved
      return
    }
    try {
      const data = await transfer(file, addresses[index])
      signal.throwIfAborted()
      if (file.id) cache?.set(file.id, data)
      result[index] = data
    } catch (reason) {
      signal.throwIfAborted()
      if (!cache) throw reason
      // Keep preparing subsequent files. Retrying only requests the holes.
      failure ??= reason instanceof Error ? reason : new Error('文件传输失败，请重试。')
      onProgress(received, total)
    }
  }
  const smallPhoto = (i: number) =>
    addresses[i] && files[i].type.startsWith('image/') && files[i].bytes < rangeThreshold
  // Two network readers at most, either two photos or two ranges of one file.
  for (let i = 0; i < files.length; i++) {
    if (cache && smallPhoto(i) && smallPhoto(i + 1)) {
      await Promise.all([prepare(i), prepare(i + 1)])
      i++
    } else await prepare(i)
  }
  if (failure) throw failure
  return result
}

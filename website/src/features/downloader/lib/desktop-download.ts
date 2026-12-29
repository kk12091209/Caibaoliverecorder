import { saveFile } from './media-downloader.ts'

export type BrowserTransfer = {
  state: 'running' | 'done' | 'failed' | 'cancelled'
  bytes: number
  firstDataMs: number | null
  firstMiBMs: number | null
  elapsedMs: number
  retries: number
}

export function supportsParallelDownload(
  agent = typeof navigator === 'undefined' ? undefined : navigator,
) {
  if (!agent) return false
  return (
    /Chrome\/|Chromium\/|Edg\//.test(agent.userAgent) &&
    !/Android|iPhone|iPad|iPod|Mobile/.test(agent.userAgent)
  )
}
type WorkerScope = '/api/downloader/' | '/api/downloader-xhs-v2/'
const workers = new Map<WorkerScope, Promise<boolean>>()
export function transferScope(url: URL, origin: string): WorkerScope | null {
  if (url.origin !== origin || url.username || url.password) return null
  const found =
    /^(\/api\/downloader(?:-xhs-v2)?\/)jobs\/[a-f0-9]{36}\/(?:download|stream|files\/[a-f0-9]{36})$/.exec(
      url.pathname,
    )
  return found ? (found[1] as WorkerScope) : null
}
const activeFrames = new Set<HTMLIFrameElement>()
async function supportsCompletion(worker: ServiceWorker | null) {
  if (!worker) return false
  return new Promise<boolean>((resolve) => {
    const channel = new MessageChannel()
    const done = (ready: boolean) => {
      clearTimeout(timer)
      channel.port1.close()
      resolve(ready)
    }
    const timer = window.setTimeout(() => done(false), 1500)
    channel.port1.onmessage = (event) => done(event.data === 'caibao-transfer-v3')
    try {
      worker.postMessage({ type: 'caibao-transfer-protocol' }, [channel.port2])
    } catch {
      channel.port2.close()
      done(false)
    }
  })
}
export function prepareParallelDownloads(
  scope: WorkerScope = '/api/downloader/',
): Promise<boolean> {
  if (
    !supportsParallelDownload() ||
    !('serviceWorker' in navigator) ||
    !window.isSecureContext ||
    !('any' in AbortSignal)
  )
    return Promise.resolve(false)
  const registered = workers.get(scope)
  if (registered) return registered
  const workerReady = navigator.serviceWorker
    .register('/downloader-transfer-worker.js', {
      type: 'module',
      scope,
      updateViaCache: 'none',
    })
    .then((registration) => {
      if (registration.active) return supportsCompletion(registration.active)
      const worker = registration.installing || registration.waiting
      if (!worker) return false
      return new Promise<boolean>((resolve) => {
        const done = (ready: boolean) => {
          clearTimeout(timer)
          worker.removeEventListener('statechange', changed)
          if (ready) void supportsCompletion(registration.active).then(resolve)
          else resolve(false)
        }
        const changed = () => {
          if (worker.state === 'activated') done(true)
          else if (worker.state === 'redundant') done(false)
        }
        const timer = window.setTimeout(() => done(false), 2000)
        worker.addEventListener('statechange', changed)
        changed()
      })
    })
    .catch(() => false)
    .then((ready) => {
      if (!ready) workers.delete(scope)
      return ready
    })
  workers.set(scope, workerReady)
  return workerReady
}
export async function startBrowserDownload(
  url: string,
  name: string,
  {
    parallel = true,
    signal,
    onTransfer,
  }: {
    parallel?: boolean
    signal?: AbortSignal
    onTransfer?: (stats: BrowserTransfer | null) => void
  } = {},
) {
  const target = new URL(url, window.location.origin)
  const scope = transferScope(target, window.location.origin)
  const ready = parallel && scope && (await prepareParallelDownloads(scope))
  signal?.throwIfAborted()
  // An old/stalled worker must not leave an unbounded number of hidden frames.
  // Native downloads remain available while the small active-frame budget is full.
  if (!ready || activeFrames.size >= 4) {
    saveFile(url, name)
    return false
  }
  // Version 1 workers only understand MP4 /stream responses. They must pass
  // new attachments through natively until the archive-aware worker activates.
  target.searchParams.set('parallel', '2')
  const transfer = crypto.randomUUID()
  target.searchParams.set('transfer', transfer)
  // A same-origin navigation lets the worker return an attachment to Chrome's
  // native download manager. No whole-file Blob, file picker, or extra task UI.
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.title = '下载文件'
  frame.src = target.href
  const dispose = () => {
    navigator.serviceWorker.removeEventListener('message', completed)
    signal?.removeEventListener('abort', dispose)
    activeFrames.delete(frame)
    frame.remove()
  }
  const retire = () => {
    dispose()
    onTransfer?.(null)
  }
  const completed = (event: MessageEvent) => {
    if (event.origin !== window.location.origin || event.data?.id !== transfer) return
    if (event.data.type === 'caibao-transfer-complete') {
      dispose()
      onTransfer?.(event.data.stats ?? null)
    } else if (event.data.type === 'caibao-transfer-progress' && event.data.stats) {
      onTransfer?.(event.data.stats)
    }
  }
  navigator.serviceWorker.addEventListener('message', completed)
  signal?.addEventListener('abort', dispose, { once: true })
  frame.addEventListener('error', retire, { once: true })
  // Non-attachment error pages finish loading in the frame. Attachments are
  // reclaimed only after the worker finishes/cancels the response stream.
  frame.addEventListener('load', () => {
    try {
      if (frame.contentDocument?.URL !== 'about:blank') retire()
    } catch {
      /* Navigation is still owned by the browser. */
    }
  })
  activeFrames.add(frame)
  document.body.appendChild(frame)
  return true
}

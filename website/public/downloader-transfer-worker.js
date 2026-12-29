import {
  acceleratedDownload,
  downloadAddress,
  observeDownload,
} from './downloader-range-transfer.mjs'

self.addEventListener('message', (event) => {
  if (event.data?.type === 'caibao-transfer-protocol')
    event.ports[0]?.postMessage('caibao-transfer-v3')
})

// Normal browsing, previews, iOS sharing and unflagged downloads bypass the worker.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (
    event.request.method !== 'GET' ||
    !['1', '2'].includes(url.searchParams.get('parallel')) ||
    !downloadAddress(url.href, self.location.origin)
  )
    return

  const id = url.searchParams.get('transfer')
  if (!/^[a-f0-9-]{36}$/.test(id || '')) {
    event.respondWith(acceleratedDownload(event.request))
    return
  }

  const started = performance.now()
  let bytes = 0
  let firstDataMs = null
  let firstMiBMs = null
  let retries = 0
  let lastReport = -Infinity
  let finish
  const finished = new Promise((resolve) => {
    finish = resolve
  })
  // The initiating page is outside the worker's API scope, and identifies
  // its own messages using the random transfer ID.
  const clients = self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const send = async (type, stats) => {
    for (const client of await clients) client.postMessage({ type, id, stats })
  }
  const snapshot = (state) => ({
    state,
    bytes,
    firstDataMs,
    firstMiBMs,
    retries,
    elapsedMs: Math.round(performance.now() - started),
  })
  const progress = (size) => {
    bytes += size
    const elapsed = performance.now() - started
    if (bytes > 1) firstDataMs ??= Math.round(elapsed)
    const reachedMiB = firstMiBMs === null && bytes >= 1024 ** 2
    if (reachedMiB) firstMiBMs = Math.round(elapsed)
    if (reachedMiB || elapsed - lastReport >= 750) {
      lastReport = elapsed
      void send('caibao-transfer-progress', snapshot('running')).catch(() => {})
    }
  }

  event.waitUntil(finished.then((state) => send('caibao-transfer-complete', snapshot(state))))
  event.respondWith(
    acceleratedDownload(event.request, {
      onRetry: () => {
        retries++
      },
    }).then(
      (response) => observeDownload(response, finish, progress),
      (error) => {
        finish('failed')
        throw error
      },
    ),
  )
})

const MiB = 1024 ** 2
const jobPath =
  /^(\/api\/downloader(?:-xhs-v2)?)\/jobs\/([a-f0-9]{36})\/(download|stream|files\/[a-f0-9]{36})$/
const streamVersion = 'X-Caibao-Stream-Version'
const streamOffset = 'X-Caibao-Stream-Offset'

export function downloadAddress(value, origin) {
  const url = new URL(value, origin)
  const match = jobPath.exec(url.pathname)
  if (url.origin !== origin || url.username || url.password || !match) return null
  url.searchParams.delete('parallel')
  url.searchParams.delete('transfer')
  return { url: url.href, api: match[1], job: match[2], stream: match[3] === 'stream' }
}

// Observe the bytes delivered to the browser without keeping a second copy.
export function observeDownload(response, complete, onBytes = () => {}) {
  if (!response.body) {
    complete(response.ok ? 'done' : 'failed')
    return response
  }
  const reader = response.body.getReader()
  let finished = false
  const finish = (status) => {
    if (finished) return
    finished = true
    complete(status)
  }
  return new Response(
    new ReadableStream(
      {
        async pull(controller) {
          try {
            const item = await reader.read()
            if (item.done) {
              finish(response.ok ? 'done' : 'failed')
              reader.releaseLock()
              controller.close()
            } else {
              if (response.ok) onBytes(item.value.byteLength)
              controller.enqueue(item.value)
            }
          } catch (error) {
            finish('failed')
            reader.releaseLock()
            controller.error(error)
          }
        },
        async cancel(reason) {
          finish('cancelled')
          try {
            await reader.cancel(reason)
          } finally {
            reader.releaseLock()
          }
        },
      },
      { highWaterMark: 0 },
    ),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  )
}

function rangeInfo(response) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '')
  if (!match) return null
  const [start, end, total] = match.slice(1).map(Number)
  return [start, end, total].every(Number.isSafeInteger) && start <= end && end < total
    ? { start, end, total }
    : null
}

function responseHeaders(response, total) {
  const headers = new Headers(response.headers)
  for (const key of ['content-range', 'content-encoding', 'transfer-encoding']) headers.delete(key)
  if (total !== undefined) headers.set('Content-Length', String(total))
  else headers.delete('Content-Length')
  headers.set('Cache-Control', 'private, no-store')
  return headers
}

function attachmentResponse(response) {
  // Worker navigations cannot return a fetched redirect to an attachment.
  return response.redirected
    ? new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    : response
}

function completedFile(state, attachmentType, part) {
  if (part !== null) return state.files?.find((file) => file.index === Number(part))
  if (state.status !== 'done') return undefined
  if (attachmentType === 'application/zip') return state.archive
  if (attachmentType === 'video/mp4' && !state.archive)
    return state.files?.find((file) => file.type === 'video/mp4')
}

export async function acceleratedDownload(
  request,
  {
    fetcher = fetch,
    parallel = 3,
    minBytes = 2 * MiB,
    chunkBytes,
    idleMs = 12000,
    retries = 2,
    pollMs = 4000,
    streamRetries = 6,
    retryDelayMs = 400,
    onRetry = () => {},
  } = {},
) {
  const origin = new URL(request.url).origin
  const address = downloadAddress(request.url, origin)
  if (!address) throw new Error('Invalid download address')
  // Older XHS servers support Range but do not identify the representation.
  // Never splice parts from those servers into an in-flight attachment.
  const xhs = address.api === '/api/downloader-xhs-v2'
  const versioned = (tag) => !xhs || /^"[^"]+"$/.test(tag || '')
  const sameJob = (other) => other?.api === address.api && other.job === address.job
  const read = (url, options = {}) =>
    fetcher(url, { credentials: 'same-origin', cache: 'no-store', ...options })
  const direct = async () =>
    attachmentResponse(
      await read(address.url, { headers: request.headers, signal: request.signal }),
    )
  if (request.method !== 'GET' || request.headers.has('range')) return direct()

  const operation = new AbortController()
  const { signal } = operation
  const abort = () => operation.abort(request.signal.reason)
  request.signal.addEventListener('abort', abort, { once: true })
  if (request.signal.aborted) abort()
  const detach = () => request.signal.removeEventListener('abort', abort)
  const finish = () => {
    operation.abort()
    detach()
  }
  const wait = (ms) =>
    new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer)
        reject(signal.reason)
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', stop)
        resolve()
      }, ms)
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) {
        signal.removeEventListener('abort', stop)
        stop()
      }
    })

  async function piece(url, start, end, total, etag) {
    let error
    const began = performance.now()
    for (let attempt = 0; attempt <= retries; attempt++) {
      signal.throwIfAborted()
      const timeout = new AbortController()
      const combined = AbortSignal.any([signal, timeout.signal])
      let timer, response, reader
      const touch = () => {
        clearTimeout(timer)
        timer = setTimeout(() => timeout.abort(new Error('下载分段停滞')), idleMs)
      }
      try {
        touch()
        const headers = { Range: `bytes=${start}-${end}` }
        if (etag && !etag.startsWith('W/')) headers['If-Range'] = etag
        response = await read(url, { headers, signal: combined })
        const range = rangeInfo(response)
        if (
          response.status !== 206 ||
          !range ||
          range.start !== start ||
          range.end !== end ||
          range.total !== total
        )
          throw new Error('下载分段范围不一致')
        if (etag && response.headers.get('etag') !== etag) throw new Error('下载文件发生变化')
        const size = end - start + 1
        if (
          response.headers.has('content-length') &&
          Number(response.headers.get('content-length')) !== size
        )
          throw new Error('下载分段长度不一致')
        const data = new Uint8Array(size)
        let offset = 0
        reader = response.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          touch()
          if (offset + value.length > size) throw new Error('下载分段超出范围')
          data.set(value, offset)
          offset += value.length
        }
        if (offset !== size) throw new Error('下载分段不完整')
        return { data, duration: performance.now() - began, retries: attempt }
      } catch (reason) {
        error = reason
        if (signal.aborted) throw signal.reason
        if ([401, 403, 404, 410, 412, 416].includes(response?.status)) throw reason
      } finally {
        clearTimeout(timer)
        timeout.abort()
        await (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => {})
      }
      if (attempt < retries) {
        onRetry()
        await wait(retryDelayMs * (attempt + 1))
      }
    }
    throw error
  }

  async function* parts(url, start, total, etag) {
    const window = []
    const smallBlock = 512 * 1024
    let next = start
    let size = chunkBytes ?? smallBlock
    let concurrency = chunkBytes ? parallel : Math.min(2, parallel)
    let clean = 0
    const fill = () => {
      while (window.length < concurrency && next < total) {
        const begin = next
        const end = Math.min(total - 1, begin + size - 1)
        next = end + 1
        window.push(
          piece(url, begin, end, total, etag).then(
            (value) => ({ value }),
            (error) => ({ error }),
          ),
        )
      }
    }
    try {
      fill()
      while (window.length) {
        const { value, error } = await window.shift()
        if (error) throw error
        if (!chunkBytes) {
          const measured = (value.data.length * 1200) / Math.max(1, value.duration)
          // Aim for a roughly one-second block and limit abrupt growth. A retry
          // frees capacity for the slower connection to recover.
          const target = value.retries ? size / 2 : Math.min(2 * size, measured)
          size = Math.min(
            16 * MiB,
            Math.max(smallBlock, Math.round(target / smallBlock) * smallBlock),
          )
          if (value.retries) {
            concurrency = Math.max(1, concurrency - 1)
            clean = 0
          } else if (++clean >= 3) {
            concurrency = Math.min(parallel, concurrency + 1)
            clean = 0
          }
        }
        yield value.data
        fill()
      }
    } finally {
      finish()
      await Promise.all(window)
    }
  }

  function asResponse(iterator, headers) {
    const body = new ReadableStream(
      {
        async pull(controller) {
          try {
            const item = await iterator.next()
            if (item.done) {
              finish()
              controller.close()
            } else controller.enqueue(item.value)
          } catch (error) {
            finish()
            controller.error(error)
          }
        },
        async cancel() {
          finish()
          await iterator.return?.()
        },
      },
      { highWaterMark: 0 },
    )
    return new Response(body, { status: 200, headers })
  }

  function growingResponse(initial) {
    let reader = initial.body.getReader()
    let ready, wakeForReady
    let position = 0
    async function untilReady(work) {
      const available = new Promise((resolve) => {
        wakeForReady = resolve
      })
      try {
        return await Promise.race([work, available])
      } finally {
        wakeForReady = undefined
      }
    }
    const type = initial.headers.get('content-type')?.split(';')[0]
    const part = new URL(address.url).searchParams.get('part')
    const version = initial.headers.get(streamVersion)
    const poll = (async () => {
      let polls = 0
      try {
        while (!signal.aborted) {
          try {
            const response = await read(`${origin}${address.api}/jobs/${address.job}`, {
              signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
            })
            if ([401, 403, 404, 410].includes(response.status)) return
            if (response.ok) {
              const state = await response.json()
              const file = completedFile(state, type, part)
              const target = file && downloadAddress(file.url, origin)
              if (
                sameJob(target) &&
                !target.stream &&
                versioned(file.etag) &&
                Number.isSafeInteger(file.bytes) &&
                // Only wake a pending read if ranges will take over. A wake-up
                // followed by resuming the same reader would discard that read.
                (!xhs || file.bytes - position >= minBytes) &&
                file.bytes > 0
              ) {
                ready = { url: target.url, total: file.bytes, etag: file.etag }
                wakeForReady?.()
                return
              }
              if (['done', 'failed', 'cancelled'].includes(state.status)) return
            }
          } catch {
            // A transient status error does not interrupt the active transfer.
          }
          await wait(xhs && polls++ < 3 ? Math.min(pollMs, 1200) : pollMs)
        }
      } catch {
        // The transfer completed or was cancelled.
      }
    })()

    let reconnects = 0
    async function reopen(position, cause) {
      let failure = cause
      while (version && reconnects < streamRetries) {
        if (ready) return
        onRetry()
        await untilReady(wait(retryDelayMs * 2 ** reconnects++))
        if (ready) return
        let response
        try {
          // Limit the wait for headers. Once open, the body is tied to the
          // download signal, so slow generation can continue normally.
          const connection = new AbortController()
          const timer = setTimeout(() => connection.abort(), idleMs)
          try {
            response = await read(address.url, {
              redirect: 'error',
              signal: AbortSignal.any([signal, connection.signal]),
              headers: { [streamVersion]: version, [streamOffset]: String(position) },
            })
          } finally {
            clearTimeout(timer)
          }
        } catch (error) {
          signal.throwIfAborted()
          failure = error
          continue
        }
        if (
          response.status === 200 &&
          response.body &&
          response.headers.get(streamVersion) === version &&
          response.headers.get(streamOffset) === String(position)
        ) {
          reader = response.body.getReader()
          return
        }
        await response.body?.cancel()
        if (response.status < 500 && ![408, 429].includes(response.status))
          throw new Error('服务器无法从原位置继续下载。')
      }
      throw failure
    }

    const iterator = (async function* () {
      try {
        for (;;) {
          if (ready) {
            await reader.cancel().catch(() => {})
            if (position > ready.total) throw new Error('文件长度不一致')
            if (position < ready.total) yield* parts(ready.url, position, ready.total, ready.etag)
            return
          }
          const item = await untilReady(
            reader.read().then(
              (value) => ({ value }),
              (error) => ({ error }),
            ),
          )
          if (!item) continue
          if (item.error) {
            await reader.cancel().catch(() => {})
            await reopen(position, item.error)
            continue
          }
          if (item.value.done) return
          position += item.value.value.length
          yield item.value.value
        }
      } finally {
        finish()
        await reader.cancel().catch(() => {})
        await poll
      }
    })()
    return asResponse(iterator, responseHeaders(initial))
  }

  try {
    if (address.stream) {
      // Attach early, without a HEAD that waits for the completed file.
      const initial = await read(address.url, { signal })
      const total = Number(initial.headers.get('content-length'))
      if (!initial.ok || !initial.body || (total && total < minBytes)) {
        detach()
        return attachmentResponse(initial)
      }
      if (total > 0 && initial.headers.get('accept-ranges') === 'bytes') {
        const resolved = downloadAddress(initial.url || address.url, origin)
        if (!sameJob(resolved)) throw new Error('下载地址不一致')
        if (!versioned(initial.headers.get('etag'))) {
          detach()
          return attachmentResponse(initial)
        }
        await initial.body.cancel()
        return asResponse(
          parts(resolved.url, 0, total, initial.headers.get('etag')),
          responseHeaders(initial, total),
        )
      }
      return growingResponse(initial)
    }
    const probe = await read(address.url, { headers: { Range: 'bytes=0-0' }, signal })
    const range = rangeInfo(probe)
    if (probe.status === 200) {
      detach()
      return attachmentResponse(probe)
    }
    if (
      probe.status !== 206 ||
      !range ||
      range.start !== 0 ||
      range.end !== 0 ||
      !versioned(probe.headers.get('etag')) ||
      range.total < minBytes
    ) {
      await probe.body?.cancel()
      finish()
      return direct()
    }
    const prefix = new Uint8Array(await probe.arrayBuffer())
    if (prefix.length !== 1) {
      finish()
      return direct()
    }
    const iterator = (async function* () {
      try {
        yield prefix
        yield* parts(address.url, 1, range.total, probe.headers.get('etag'))
      } finally {
        finish()
      }
    })()
    return asResponse(iterator, responseHeaders(probe, range.total))
  } catch (error) {
    finish()
    if (request.signal.aborted) throw error
    return direct()
  }
}

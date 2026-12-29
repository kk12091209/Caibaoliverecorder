import { Readable } from 'node:stream'

const MiB = 1024 ** 2
// Only help a slow connection. Two in-flight suffixes per process cap the
// additional memory at 8 MiB and never queue work behind a different visitor.
let inFlight = 0

async function readTail(url, start, total, etag, { open, headers, signal }) {
  const range = 'bytes=' + start + '-' + (total - 1)
  const part = await open(url, {
    headers: { ...headers, Range: range, 'If-Range': etag },
    timeout: 10000,
    signal,
  })
  try {
    const h = part.headers
    if (
      part.url !== url ||
      part.status !== 206 ||
      h.etag !== etag ||
      h['content-range'] !== 'bytes ' + start + '-' + (total - 1) + '/' + total ||
      (h['content-length'] != null && Number(h['content-length']) !== total - start) ||
      (h['content-encoding'] && h['content-encoding'] !== 'identity') ||
      /text\/|application\/(?:json|xml)/i.test(h['content-type'] || '')
    )
      return
    const data = Buffer.allocUnsafe(total - start)
    let offset = 0
    for await (const chunk of part.stream) {
      signal.throwIfAborted()
      if (offset + chunk.length > data.length) return
      data.set(chunk, offset)
      offset += chunk.length
    }
    if (offset === data.length) return data
  } finally {
    part.stream.destroy()
  }
}

// Keep the live GET as the fallback. An ignored Range, a changed file, or a
// failed second connection never restarts the job or selects a lower rendition.
export function helpSlowSource(response, { open, headers, signal, total, afterMs = 700 }) {
  const { url, stream, headers: h } = response
  if (
    response.status !== 200 ||
    !url ||
    !Number.isSafeInteger(total) ||
    total < 2 * MiB ||
    total >= 8 * MiB ||
    !/^bytes$/i.test(h['accept-ranges'] || '') ||
    !/^"[^"]+"$/.test(h.etag || '') ||
    (h['content-encoding'] && h['content-encoding'] !== 'identity')
  )
    return response

  const result = { ...response, parts: 1 }
  const extra = new AbortController()
  const stop = () => {
    extra.abort()
    stream.destroy()
  }
  async function* combine() {
    let received = 0,
      start = total,
      tail,
      pending
    const timer = setTimeout(() => {
      if (received >= total / 3 || inFlight >= 2 || signal?.aborted || extra.signal.aborted) return
      // Slightly bias the split toward the already open connection.
      start = received + Math.ceil((total - received) * 0.55)
      const combined = signal ? AbortSignal.any([signal, extra.signal]) : extra.signal
      inFlight++
      pending = readTail(url, start, total, h.etag, { open, headers, signal: combined })
        .then(
          (bytes) => {
            tail = bytes
          },
          () => {},
        )
        .finally(() => {
          inFlight--
        })
    }, afterMs)
    timer.unref?.()
    try {
      for await (const chunk of stream) {
        signal?.throwIfAborted()
        received += chunk.length
        yield chunk
        if (tail && received >= start && received < total) {
          result.parts = 2
          stream.destroy()
          yield tail.subarray(received - start)
          return
        }
      }
    } finally {
      clearTimeout(timer)
      stop()
      await pending
    }
  }
  result.stream = Readable.from(combine(), { objectMode: false })
  result.stream.once('close', stop)
  return result
}

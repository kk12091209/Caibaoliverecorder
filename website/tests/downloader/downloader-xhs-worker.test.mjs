import test from 'node:test'
import assert from 'node:assert/strict'
import { acceleratedDownload, downloadAddress } from '../../public/downloader-range-transfer.mjs'
import { transferScope } from '../../src/features/downloader/lib/desktop-download.ts'

const origin = 'https://caibao.media'
const id = 'b'.repeat(36)
const base = '/api/downloader-xhs-v2/jobs/' + id
const ready = base + '/files/' + 'f'.repeat(36) + '?download=1'
const data = Uint8Array.from({ length: 151329 }, (_, i) => i % 251)
const etag = '"good"'
const req = (p) => new Request(origin + p)
const headers = {
  'Content-Disposition': 'attachment; filename="test.mp4"',
  'Content-Type': 'video/mp4',
}
const read = async (r) => new Uint8Array(await r.arrayBuffer())

test('worker registration is specific to the approved service and job route', () => {
  for (const [p, scope] of [
    [ready, '/api/downloader-xhs-v2/'],
    [base + '/stream', '/api/downloader-xhs-v2/'],
    ['/api/downloader/jobs/' + id + '/download', '/api/downloader/'],
  ]) {
    assert.equal(transferScope(new URL(p, origin), origin), scope)
    assert.equal(downloadAddress(p, origin).api + '/', scope)
  }
  for (const p of [
    '/api/downloader-xhs-v2/config',
    '/api/downloader-xhs/jobs/' + id + '/stream',
    base + '/start',
    'https://other.example' + ready,
    'https://test:pass@caibao.media' + ready,
  ]) {
    assert.equal(transferScope(new URL(p, origin), origin), null)
    assert.equal(downloadAddress(p, origin), null)
  }
})
test('a growing XHS transfer polls its own job, then switches to the same immutable file at the exact offset', async () => {
  const prefix = 1024
  let wake,
    lookups = 0
  const stats = new Promise((r) => {
    wake = r
  })
  const ranges = []
  const fetcher = async (url, options) => {
    if (url === origin + base + '/stream')
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(data.slice(0, prefix))
          },
        }),
        { headers },
      )
    if (url === origin + base) {
      lookups++
      await stats
      return Response.json({
        status: 'done',
        files: [{ bytes: data.length, type: 'video/mp4', url: ready, etag }],
      })
    }
    assert.equal(url, origin + ready)
    const h = new Headers(options.headers)
    assert.equal(h.get('If-Range'), etag)
    const [, a, b] = h
      .get('Range')
      .match(/bytes=(\d+)-(\d+)/)
      .map(Number)
    ranges.push([a, b])
    return new Response(data.slice(a, b + 1), {
      status: 206,
      headers: {
        ...headers,
        ETag: etag,
        'Content-Range': 'bytes ' + a + '-' + b + '/' + data.length,
      },
    })
  }
  const res = await acceleratedDownload(req(base + '/stream'), {
    fetcher,
    minBytes: 500,
    chunkBytes: 32768,
  })
  const reader = res.body.getReader(),
    first = await reader.read(),
    chunks = [first.value]
  assert.deepEqual(first.value, data.slice(0, prefix))
  wake()
  for (;;) {
    const r = await reader.read()
    if (r.done) break
    chunks.push(r.value)
  }
  assert.equal(lookups, 1)
  assert.equal(ranges[0][0], prefix)
  assert.deepEqual(new Uint8Array(Buffer.concat(chunks)), data)
})
test('XHS legacy files and cross-service status responses keep their original stream', async () => {
  for (const alt of [
    { url: ready },
    { url: ready, etag: 'W/' + etag },
    { url: ready.replace('-xhs-v2', ''), etag },
    { url: ready.replace(id, 'e'.repeat(36)), etag },
  ]) {
    let other = 0
    const fetcher = async (url) => {
      if (url === origin + base + '/stream')
        return new Response(
          new ReadableStream({
            start(c) {
              setTimeout(() => {
                c.enqueue(data)
                c.close()
              }, 25)
            },
          }),
          { headers },
        )
      if (url === origin + base)
        return Response.json({
          status: 'done',
          files: [{ bytes: data.length, type: 'video/mp4', ...alt }],
        })
      other++
      throw Error('must not request another service')
    }
    const result = await acceleratedDownload(req(base + '/stream'), { fetcher, minBytes: 500 })
    assert.deepEqual(await read(result), data)
    assert.equal(other, 0)
  }
})
test('a range-capable legacy XHS service without an ETag is never stitched by the worker', async () => {
  const seen = []
  const file = await acceleratedDownload(req(ready), {
    minBytes: 500,
    fetcher: async (url, { headers: h }) => {
      const range = new Headers(h).get('Range')
      seen.push(range)
      return range
        ? new Response(data.slice(0, 1), {
            status: 206,
            headers: { ...headers, 'Content-Range': 'bytes 0-0/' + data.length },
          })
        : new Response(data, { headers })
    },
  })
  assert.deepEqual(await read(file), data)
  assert.deepEqual(seen, ['bytes=0-0', null])
})

test('a late XHS completion never drops an outstanding read when only a short tail remains', async () => {
  const file = data.slice(0, 1024)
  let upstream, release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const fetcher = async (url) => {
    if (url === origin + base + '/stream') {
      return new Response(
        new ReadableStream({
          start(c) {
            upstream = c
            c.enqueue(file.slice(0, 800))
          },
        }),
        { headers },
      )
    }
    assert.equal(url, origin + base)
    await gate
    return Response.json({
      status: 'done',
      files: [{ bytes: file.length, type: 'video/mp4', url: ready, etag }],
    })
  }
  const res = await acceleratedDownload(req(base + '/stream'), { fetcher, minBytes: 500 })
  const reader = res.body.getReader()
  const chunks = [(await reader.read()).value]
  const reading = reader.read()
  // Let the file-ready poll finish while the next stream read is pending.
  await new Promise((resolve) => setImmediate(resolve))
  release()
  await new Promise((resolve) => setImmediate(resolve))
  upstream.enqueue(file.slice(800, 900))
  upstream.enqueue(file.slice(900))
  upstream.close()
  chunks.push((await reading).value)
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    chunks.push(part.value)
  }
  const joined = Buffer.concat(chunks)
  assert.equal(joined.length, file.length)
  assert.deepEqual(new Uint8Array(joined), file)
})

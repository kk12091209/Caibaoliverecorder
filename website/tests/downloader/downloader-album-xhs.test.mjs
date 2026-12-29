import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setTimeout as wait } from 'node:timers/promises'
import { fetchAlbumFiles, ALBUM_BATCH_BYTES } from '../../src/features/downloader/lib/media-save.ts'

const origin = 'https://caibao.media'
const job = 'c'.repeat(36)
const id = (n) => n.toString(16).padStart(36, '0')
const file = (n, bytes = 12) => ({
  id: id(n),
  index: n,
  bytes,
  type: 'image/jpeg',
  name: n + '.jpg',
  etag: '"' + id(n) + '"',
  url: `/api/downloader-xhs-v2/jobs/${job}/files/${id(n)}?download=1`,
})
function setup(t, fetcher) {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { origin } },
  })
  const hooks = registerHooks({
    resolve(specifier, context, resolve) {
      if (specifier === '/downloader-range-transfer.mjs')
        return {
          shortCircuit: true,
          url: new URL('../../public/downloader-range-transfer.mjs', import.meta.url).href,
        }
      return resolve(specifier, context)
    },
  })
  t.after(() => {
    hooks.deregister()
    if (before) Object.defineProperty(globalThis, 'window', before)
    else delete globalThis.window
  })
  t.mock.method(globalThis, 'fetch', fetcher)
}
const headers = (f) => ({ 'Content-Type': f.type, ETag: f.etag, 'Content-Length': String(f.bytes) })

test('an album movie uses the public transfer module, two ranges at most, and exact ordered bytes', async (t) => {
  const f = { ...file(1, 2 * 1024 ** 2 + 17), type: 'video/mp4', name: '示例.mp4' }
  const payload = Uint8Array.from({ length: f.bytes }, (_, i) => (i * 17) % 251)
  const progress = [],
    ranges = []
  let active = 0,
    peak = 0
  setup(t, async (url, options) => {
    assert.equal(url, origin + f.url)
    const fields = new Headers(options.headers)
    const span = fields.get('Range')
    assert.ok(span)
    ranges.push(span)
    const [, a, b] = span.match(/^bytes=(\d+)-(\d+)$/)
    const start = Number(a),
      end = Number(b)
    if (end) assert.equal(fields.get('If-Range'), f.etag)
    peak = Math.max(peak, ++active)
    await wait(start === 1 ? 10 : 2)
    active--
    return new Response(payload.subarray(start, end + 1), {
      status: 206,
      headers: {
        ...headers(f),
        'Content-Range': `bytes ${start}-${end}/${f.bytes}`,
        'Content-Length': String(end - start + 1),
      },
    })
  })
  const cache = new Map()
  const [saved] = await fetchAlbumFiles(
    [f],
    new AbortController().signal,
    (n, total) => progress.push([n, total]),
    cache,
  )
  assert.equal(ranges[0], 'bytes=0-0')
  assert.equal(peak, 2)
  assert.deepEqual(progress.at(-1), [f.bytes, f.bytes])
  assert.ok(progress.every(([n], i) => !i || n > progress[i - 1][0]))
  assert.equal(saved, cache.get(f.id))
  assert.equal(saved.name, f.name)
  assert.deepEqual(new Uint8Array(await saved.arrayBuffer()), payload)
})

test('parallel small album photos preserve selection order and only retry missing bytes', async (t) => {
  const list = [file(1), file(2), file(3)]
  const requests = [],
    cache = new Map(),
    progress = []
  let active = 0,
    peak = 0,
    fail = true
  setup(t, async (url) => {
    const f = list.find((f) => f.url === url)
    requests.push(f.index)
    peak = Math.max(peak, ++active)
    await wait(f.index === 1 ? 10 : 2)
    active--
    return new Response(new Uint8Array(fail && f.index === 1 ? 3 : f.bytes).fill(f.index), {
      headers: headers(f),
    })
  })
  const save = () =>
    fetchAlbumFiles(
      list,
      new AbortController().signal,
      (n, total) => progress.push([n, total]),
      cache,
    )
  await assert.rejects(save(), /传输完整/)
  assert.equal(peak, 2)
  assert.deepEqual([...cache.keys()], [id(2), id(3)])
  assert.deepEqual(progress.at(-1), [24, 36])
  fail = false
  const saved = await save()
  assert.deepEqual(
    saved.map((f) => f.name),
    list.map((f) => f.name),
  )
  assert.deepEqual(requests, [1, 2, 3, 1])
  assert.deepEqual(progress.at(-1), [36, 36])
})

test('main API, unrelated origins and unsigned or unfinished files retain the normal fetch path', async (t) => {
  const base = file(1, 2 * 1024 ** 2)
  const list = [
    { ...base, url: base.url.replace('-xhs-v2', '') },
    { ...base, url: 'https://example.test' + base.url },
    { ...base, etag: undefined },
    { ...base, etag: 'W/' + base.etag },
    { ...base, url: '/api/downloader-xhs-v2/jobs/' + job + '/stream' },
  ]
  const requests = []
  setup(t, async (url, options) => {
    requests.push(url)
    assert.ok(!new Headers(options.headers).has('range'))
    return new Response(new Uint8Array(base.bytes), { headers: { 'Content-Type': base.type } })
  })
  await fetchAlbumFiles(list, new AbortController().signal, () => {})
  assert.deepEqual(
    requests,
    list.map((f) => f.url),
  )
  await assert.rejects(
    fetchAlbumFiles([file(2, ALBUM_BATCH_BYTES + 1)], new AbortController().signal, () => {}),
    /较大/,
  )
  assert.equal(requests.length, list.length)
})

test('a stale XHS file never enters the cache, and cancellation stops both readers and any later files', async (t) => {
  const cache = new Map()
  const controller = new AbortController()
  const list = [file(1), file(2), file(3)]
  let active = 0,
    attempts = 0
  setup(t, async (url, options) => {
    const f = list.find((f) => f.url === url)
    if (++attempts === 1)
      return new Response(new Uint8Array(f.bytes), {
        headers: { ...headers(f), ETag: '"different"' },
      })
    if (++active === 2) controller.abort()
    await wait(1000, null, { signal: options.signal })
    assert.fail('aborted transfer')
  })
  const run = (files) => fetchAlbumFiles(files, controller.signal, () => {}, cache)
  await assert.rejects(run([list[0]]), /传输失败/)
  await assert.rejects(run(list), { name: 'AbortError' })
  assert.equal(attempts, 3)
  assert.equal(cache.size, 0)
})

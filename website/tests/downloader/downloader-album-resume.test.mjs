import test from 'node:test'
import assert from 'node:assert/strict'
import {
  albumShareCount,
  clearAlbumProgress,
  fetchAlbumFiles,
  rememberAlbumGroup,
  restoreAlbumGroup,
} from '../../src/features/downloader/lib/media-save.ts'

const id = (n) => n.toString(16).padStart(36, '0')
const album = [
  { id: id(1), index: 1, name: '同一项.jpg', type: 'image/jpeg', bytes: 4, url: '/photo' },
  { id: id(2), index: 1, name: '同一项.mp4', type: 'video/mp4', bytes: 6, url: '/motion' },
  { id: id(3), index: 2, name: '另一项.gif', type: 'image/gif', bytes: 5, url: '/gif' },
]
const response = (file, length = file.bytes) =>
  new Response(new Uint8Array(length).fill(file.index), { headers: { 'Content-Type': file.type } })

test('a broken motion file retries alone, preserving its photo and the following GIF', async (t) => {
  const cache = new Map()
  const requests = []
  const progress = []
  const transfer = () =>
    fetchAlbumFiles(album, new AbortController().signal, (n) => progress.push(n), cache)
  t.mock.method(globalThis, 'fetch', async (url) => {
    const file = album.find((f) => f.url === url)
    requests.push(file.name)
    return url === '/motion' && requests.length === 2 ? response(file, 3) : response(file)
  })
  await assert.rejects(transfer(), /传输完整/)
  assert.deepEqual([...cache.keys()], [id(1), id(3)])
  assert.equal(progress.at(-1), 9)
  const files = await transfer()
  assert.deepEqual(
    files.map((f) => f.type),
    ['image/jpeg', 'video/mp4', 'image/gif'],
  )
  assert.deepEqual(requests, ['同一项.jpg', '同一项.mp4', '另一项.gif', '同一项.mp4'])
  assert.equal(progress.at(-1), 15)
  const tail = await fetchAlbumFiles(album.slice(1), new AbortController().signal, () => {}, cache)
  assert.equal(tail[0], files[1])
  assert.equal(requests.length, 4)
  assert.equal(cache.has(id(1)), false)
})

test('wrong MIME never enters the cache and cancellation stops the remaining transfers', async (t) => {
  const cache = new Map()
  const controller = new AbortController()
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === '/motion') controller.abort()
    return new Response('oops', { headers: { 'Content-Type': 'text/html' } })
  })
  await assert.rejects(
    fetchAlbumFiles(album, controller.signal, () => {}, cache),
    {
      name: 'AbortError',
    },
  )
  assert.equal(cache.size, 0)
  assert.equal(fetch.mock.callCount(), 2)
})

test('tested single-type prefixes allow ordered splitting with an individual download fallback', () => {
  const mixed = [album[0], album[2], album[1]]
  assert.equal(
    albumShareCount(mixed, () => true),
    3,
  )
  assert.equal(
    albumShareCount(mixed, (files) => files.every((f) => f.type.startsWith('image/'))),
    2,
  )
  assert.equal(
    albumShareCount(mixed, () => true, true),
    2,
  )
  assert.equal(
    albumShareCount(mixed, (files) => files.length === 1),
    1,
  )
  assert.equal(
    albumShareCount(mixed, () => {
      throw new Error('unsupported')
    }),
    0,
  )
  assert.equal(
    albumShareCount([], () => true),
    0,
  )
})

function setupStorage(t) {
  const data = new Map()
  const initial = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const storage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  t.after(() => {
    if (initial) Object.defineProperty(globalThis, 'localStorage', initial)
    else delete globalThis.localStorage
  })
  return { data, storage }
}

test('restoring the current group uses file IDs and keeps the original end as the job grows', (t) => {
  const { data } = setupStorage(t)
  const job = id(45)
  rememberAlbumGroup(job, id(2), id(2))
  assert.deepEqual(restoreAlbumGroup(job, album), { start: 1, batch: [album[1]] })
  assert.deepEqual(restoreAlbumGroup(id(46), album), { start: 0, batch: album })
  const stored = JSON.parse([...data.values()][0])
  assert.deepEqual(Object.keys(stored[0]).sort(), ['at', 'first', 'job', 'last'])
  rememberAlbumGroup(job, id(3), id(3))
  assert.equal(restoreAlbumGroup(job, album).start, 2)
  assert.equal(restoreAlbumGroup(job, album.slice(0, 2)).start, 0)
  clearAlbumProgress()
  assert.equal(data.size, 0)
  assert.equal(restoreAlbumGroup(job, album).start, 0)
})

test('at most six opaque jobs survive and expire within two hours, even on malformed storage', (t) => {
  const { data, storage } = setupStorage(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (let i = 1; i <= 8; i++) rememberAlbumGroup(id(i), id(2), id(3))
  rememberAlbumGroup('https://example.org/test', id(1), id(2))
  const [key, value] = [...data.entries()][0]
  assert.equal(JSON.parse(value).length, 6)
  assert.doesNotMatch(value, /https|photo|motion|gif/)
  assert.equal(restoreAlbumGroup(id(1), album).start, 0)
  assert.equal(restoreAlbumGroup(id(8), album).start, 1)
  now += 7200000
  assert.equal(restoreAlbumGroup(id(8), album).start, 0)
  assert.equal(data.size, 0)
  data.set(key, 'broken')
  assert.equal(restoreAlbumGroup(id(8), album).start, 0)
  storage.getItem =
    storage.setItem =
    storage.removeItem =
      () => {
        throw new Error('disabled')
      }
  rememberAlbumGroup(id(8), id(2), id(3))
  assert.equal(restoreAlbumGroup(id(8), album).start, 0)
  clearAlbumProgress()
})

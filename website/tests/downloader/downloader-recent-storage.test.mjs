import test from 'node:test'
import assert from 'node:assert/strict'

async function fixture(t, suffix) {
  const store = new Map()
  const storage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  })
  const helpers = await import('../../src/features/downloader/lib/recent-downloads.ts?' + suffix)
  return { ...helpers, storage, store }
}
const row = (i, now = Date.now()) => ({
  id: i.toString(16).padStart(36, '0'),
  route: 'main',
  kind: 'start',
  title: '视频 ' + i,
  createdAt: now - i,
})

test('only six recent unique handles and display fields survive, without URLs', async (t) => {
  const { updateRecentDownloads, readRecentDownloads, store, storageKey, newStartId } =
    await fixture(t, 'limits')
  const now = Date.now()
  const good = Array.from({ length: 9 }, (_, i) => row(i + 1, now))
  const saved = updateRecentDownloads(() => [
    ...good,
    { ...good[0], title: 'older copy', createdAt: now - 100 },
    {
      ...row(0, now),
      title: String.raw`作品 https\://site.test/?private=1`,
      source: 'https://private.test/',
      tokens: ['private'],
    },
    { ...row(0, now), kind: 'other' },
    { ...row(0, now), id: '../config' },
    { ...row(0, now), route: '//bad.test' },
    { ...row(0, now), createdAt: now + 1000 },
    { ...row(0, now), createdAt: now - 7200000 },
  ])
  assert.equal(saved.length, 6)
  assert.deepEqual(
    saved.map((x) => x.id),
    [0, 1, 2, 3, 4, 5].map((i) => row(i).id),
  )
  assert.equal(saved[0].title, '作品')
  assert.equal(saved[1].title, '视频 1')
  assert.doesNotMatch(store.get(storageKey), /private|https|tokens/)
  assert.deepEqual(readRecentDownloads(), saved)
  assert.match(newStartId(), /^[a-f0-9]{36}$/)
  assert.notEqual(newStartId(), newStartId())
})

test('reopening drops expired and malformed entries and respects external changes', async (t) => {
  const { updateRecentDownloads, readRecentDownloads, store, storageKey } = await fixture(t, 'read')
  store.set(storageKey, '{broken')
  assert.deepEqual(readRecentDownloads(), [])
  assert.equal(store.has(storageKey), false)
  const good = row(1)
  store.set(storageKey, JSON.stringify([good, row(2, Date.now() - 7200000)]))
  assert.deepEqual(readRecentDownloads(), [good])
  assert.deepEqual(JSON.parse(store.get(storageKey)), [good])
  store.delete(storageKey)
  assert.deepEqual(readRecentDownloads(), [])
  updateRecentDownloads(() => [good])
  updateRecentDownloads(() => [])
  assert.equal(store.has(storageKey), false)
})

test('unavailable storage keeps this page functional, including forgetting its history', async (t) => {
  const { updateRecentDownloads, readRecentDownloads, storage } = await fixture(t, 'unavailable')
  for (const key of ['getItem', 'setItem', 'removeItem']) {
    storage[key] = () => {
      throw Error('storage disabled')
    }
  }
  const good = row(1)
  updateRecentDownloads(() => [good])
  assert.deepEqual(readRecentDownloads(), [good])
  updateRecentDownloads(() => [])
  assert.deepEqual(readRecentDownloads(), [])
})

test('failed write survives readable old data but yields to an external clear', async (t) => {
  const { updateRecentDownloads, readRecentDownloads, store, storageKey, storage } = await fixture(
    t,
    'quota',
  )
  const now = Date.now(),
    one = row(1, now),
    two = row(2, now)
  updateRecentDownloads(() => [one])
  storage.setItem = () => {
    throw Error('quota full')
  }
  updateRecentDownloads((current) => [...current, two])
  assert.deepEqual(readRecentDownloads(), [one, two])
  store.delete(storageKey)
  assert.deepEqual(readRecentDownloads(), [])
})

test('restored selections contain only valid indices and never persist links or consent', async (t) => {
  const { updateRecentDownloads, store, storageKey } = await fixture(t, 'selection')
  const entries = updateRecentDownloads(() => [
    { ...row(1), kind: 'session', selected: [3, 3, -1, 0, 8, 1.5, '2', 'https://private.test/'], acceptStill: true, album: true },
    { ...row(2), kind: 'job', album: true, selected: [1] },
  ])
  assert.deepEqual(entries[0].selected, [3, 8])
  assert.equal(entries[0].album, undefined)
  assert.equal(entries[1].album, true)
  assert.equal(entries[1].selected, undefined)
  assert.doesNotMatch(store.get(storageKey), /private|https|acceptStill/)
})

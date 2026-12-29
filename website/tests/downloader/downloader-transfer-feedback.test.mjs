import test from 'node:test'
import assert from 'node:assert/strict'
import {
  partialNotice,
  serverProgress,
  resolveRetry,
} from '../../src/features/downloader/lib/transfer-feedback.ts'
import { planDownload, galleryDefaults } from '../../src/features/downloader/lib/download-plan.ts'

test('only a multi-file gallery request opts into a partial ZIP', () => {
  const media = {
    platform: 'xiaohongshu',
    kind: 'images',
    sessionId: 'example',
    assets: [
      { index: 1, type: 'image' },
      { index: 2, type: 'livePhoto' },
    ],
  }
  const plan = (indices, mode = 'video', save = 'file') =>
    planDownload(media, indices, { ...galleryDefaults, liveMode: mode }, save)
  assert.equal(plan([1, 2]).request.allowPartial, true)
  assert.equal(plan([2], 'both').request.allowPartial, true)
  assert.equal(plan([2], 'pair').request.allowPartial, true)
  assert.equal(plan([2], 'pvt', 'album').request.allowPartial, true)
  for (const action of [plan([1]), plan([2]), plan([1], 'both'), plan([1, 2], 'video', 'album')]) {
    assert.ok(!('allowPartial' in action.request))
  }
})

test('partial notice distinguishes an archive, old per-file recovery and an empty result', () => {
  const files = [{ index: 1 }, { index: 3 }]
  assert.match(partialNotice({ files, archive: { url: '/example' } }), /ZIP/)
  assert.match(partialNotice({ files, archive: null }), /已有文件/)
  assert.doesNotMatch(partialNotice({ files: [] }), /已有文件|ZIP/)
})

test('progress reflects actual completed files, available totals, retries and elapsed time', () => {
  const base = {
    status: 'running',
    bytes: 2048,
    total: 4096,
    count: 1,
    current: 1,
    files: [],
    timings: { elapsedMs: 7800 },
  }
  assert.equal(serverProgress(base), '服务器已获取 2.0 KB / 4.0 KB · 已用 7 秒')
  const partial = { ...base, status: 'failed', count: 3, files: [{}, {}], retries: 1 }
  assert.equal(serverProgress(partial), '服务器已获取 2.0 KB · 已准备 2/3 个文件 · 自动重试 1 次')
  assert.equal(serverProgress({ ...base, bytes: 0, timings: undefined }), '等待源文件响应')
  assert.equal(serverProgress({ ...base, bytes: 8000, timings: undefined }), '服务器已获取 7.8 KB')
})

test('only failed or unsubmitted starts allow a fresh request', () => {
  const receipt = { kind: 'start', id: 'A' }
  for (const error of [
    new TypeError('network'),
    { status: 408 },
    { status: 503 },
    { status: 502 },
  ]) {
    assert.deepEqual(resolveRetry(error, true, receipt), { kind: 'receipt', entry: receipt })
    assert.deepEqual(resolveRetry(error, false), { kind: 'resolve', download: false })
  }
  for (const error of [{ status: 400 }, { status: 429 }, { status: 503, rejected: true }])
    assert.deepEqual(resolveRetry(error, true, receipt), { kind: 'resolve', download: true })
})

test('abandoned metadata calls time out after the resolver budget without retrying the mutation', async (t) => {
  const { mediaPost } =
    await import('../../src/features/downloader/lib/media-downloader.ts?metadata-timeout')
  const send = Promise.withResolvers()
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/config')) return Response.json({ token: 'test' })
    attempts++
    send.resolve(init.signal)
    return new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
    )
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const request = mediaPost('start', { text: 'link', requestId: 'a'.repeat(36) })
  const signal = await send.promise
  t.mock.timers.tick(45001)
  assert.equal(signal.aborted, false)
  t.mock.timers.tick(15000)
  await assert.rejects(request, /解析结果超时/)
  assert.equal(signal.aborted, true)
  assert.equal(attempts, 1)
})

test('cancelled metadata keeps the caller’s abort signal and cannot turn into a timeout', async (t) => {
  const { mediaPost } =
    await import('../../src/features/downloader/lib/media-downloader.ts?cancel-request')
  const send = Promise.withResolvers()
  const stop = new AbortController()
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/config')) return Response.json({ token: 'test' })
    send.resolve(init.signal)
    return new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
    )
  })
  const request = mediaPost('resolve', { text: 'link' }, stop.signal)
  const signal = await send.promise
  stop.abort()
  assert.equal(signal.aborted, true)
  await assert.rejects(request, { name: 'AbortError' })
})

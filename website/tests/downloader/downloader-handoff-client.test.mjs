import test from 'node:test'
import assert from 'node:assert/strict'

const response = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

test('combined starts keep the original handle on pre-admission retry and never replay transport failures', async () => {
  const client =
    await import('../../src/features/downloader/lib/media-downloader.ts?combined-start')
  assert.equal(client.supportsDownloadStart('https://www.bilibili.com/video/BV1xx'), true)
  assert.equal(client.supportsDownloadStart('https://v.douyin.com/example'), true)
  assert.equal(client.supportsDownloadStart(String.raw`分享 https\://xhslink.cn/o/example`), false)
  const requestId = 'a'.repeat(36),
    payload = { text: 'https://b23.tv/sample', requestId }
  const media = { sessionId: 'session' },
    job = { id: 'b'.repeat(36) }
  const original = globalThis.fetch
  const requests = []
  let configs = 0,
    dropped = 0
  try {
    globalThis.fetch = async (url, options = {}) => {
      if (url.endsWith('/config')) return response({ token: String(++configs) })
      assert.equal(url, '/api/downloader/start')
      requests.push(JSON.parse(options.body))
      return requests.length === 1
        ? response({ error: 'changed cookie', code: 'SESSION_TOKEN_MISMATCH' }, 403)
        : response({ state: 'ready', media, job })
    }
    assert.deepEqual(await client.mediaPost('start', payload), { state: 'ready', media, job })
    assert.deepEqual(requests, [payload, payload])
    assert.equal(configs, 2)
    globalThis.fetch = async () => {
      dropped++
      throw new TypeError('not confirmed')
    }
    await assert.rejects(client.mediaPost('start', payload), /not confirmed/)
    assert.equal(dropped, 1)
    globalThis.fetch = async (url, options) => {
      assert.equal(url, '/api/downloader/starts/' + requestId)
      assert.equal(options.method, undefined)
      return response({ state: 'ready', media, job })
    }
    assert.deepEqual(await client.getDownloadStart(requestId), { state: 'ready', media, job })
  } finally {
    globalThis.fetch = original
  }
})

test('recent XHS tasks still query their isolated service after the page lost its route cache', async () => {
  const client =
    await import('../../src/features/downloader/lib/media-downloader.ts?recent-isolated-route')
  const id = 'c'.repeat(36),
    original = globalThis.fetch,
    calls = []
  try {
    globalThis.fetch = async (url) => {
      calls.push(url)
      return response({ id, status: 'done' })
    }
    await client.getDownloadJob(id, undefined, 'xhs')
    await client.getDownloadJob(id)
    assert.deepEqual(calls, Array(2).fill('/api/downloader-xhs-v2/jobs/' + id))
  } finally {
    globalThis.fetch = original
  }
})

test('Bilibili dynamics stay on the main gallery route across start, recovery and photo saves', async () => {
  const client =
    await import('../../src/features/downloader/lib/media-downloader.ts?bilibili-dynamic')
  const text = 'https://t.bilibili.com/1234567890123456789'
  assert.equal(client.supportsDownloadStart(text), true)
  const media = {
    platform: 'bilibili',
    kind: 'images',
    sessionId: 'a'.repeat(36),
    assets: [1, 2].map((index) => ({ type: 'image', index })),
  }
  const selection = { state: 'selection', media, job: null }
  const original = globalThis.fetch
  const saves = []
  try {
    globalThis.fetch = async (url, options = {}) => {
      assert.ok(url.startsWith('/api/downloader/'))
      if (url.endsWith('/config')) return response({ token: 'test' })
      if (url.endsWith('/start')) return response(selection)
      if (url.endsWith('/sessions/' + media.sessionId)) return response(media)
      assert.equal(url, '/api/downloader/jobs')
      saves.push(JSON.parse(options.body))
      return response({ id: 'b'.repeat(36), status: 'queued' })
    }
    assert.deepEqual(
      await client.mediaPost('start', { text, requestId: 'f'.repeat(36) }),
      selection,
    )
    const recovered = await client.getMediaSession(
      media.sessionId,
      'main',
      new AbortController().signal,
    )
    assert.equal(client.gallerySummary(recovered.assets), '2 张图片')
    for (const indices of [[2], [1, 2]]) {
      for (const mode of ['file', 'album']) {
        const delivery = client.galleryDelivery(
          { liveMode: 'pvt' },
          recovered.assets,
          new Set(indices),
          mode,
        )
        assert.equal(delivery.mode, mode)
        assert.equal(
          client.galleryActionLabel(delivery, indices.length),
          mode === 'album' ? '保存到相册' : indices.length > 1 ? '打包下载' : '下载所选',
        )
        await client.mediaPost('jobs', {
          sessionId: recovered.sessionId,
          indices,
          delivery: client.jobDelivery(
            recovered,
            indices.length,
            delivery.mode === 'album' ? 'album' : 'download',
          ),
        })
      }
    }
    assert.deepEqual(
      saves.map(({ delivery, indices }) => [delivery, indices]),
      [
        ['stream', [2]],
        ['album', [2]],
        ['stream', [1, 2]],
        ['album', [1, 2]],
      ],
    )
    const video = { platform: 'bilibili', kind: 'video' }
    assert.equal(client.jobDelivery(video, 2, 'download'), 'parts')
    assert.equal(client.jobDelivery(video, 1, 'download'), 'stream')
    assert.equal(client.jobDelivery(video, 2, 'album'), 'album')
    assert.equal(client.jobDelivery({ platform: 'douyin', kind: 'images' }, 1, 'motion'), 'preview')
  } finally {
    globalThis.fetch = original
  }
})

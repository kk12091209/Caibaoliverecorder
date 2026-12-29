import test from 'node:test'
import assert from 'node:assert/strict'

test('interleaved XHS and existing downloads retain their own session, CSRF and job routes', async () => {
  const original = globalThis.fetch,
    calls = []
  globalThis.fetch = async (url, options = {}) => {
    const base = url.startsWith('/api/downloader-xhs-v2/')
      ? '/api/downloader-xhs-v2'
      : '/api/downloader'
    const payload = options.body ? JSON.parse(options.body) : {}
    calls.push({ url, options, payload })
    let value
    if (url.endsWith('/config')) value = { token: base }
    else {
      if (options.method === 'POST') assert.equal(options.headers['X-Downloader-Token'], base)
      value = url.endsWith('/resolve')
        ? { sessionId: base + '-session' }
        : url.endsWith('/jobs')
          ? { id: base + '-job' }
          : { status: 'done' }
    }
    return new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const { mediaPost, getDownloadJob } =
      await import('../../src/features/downloader/lib/media-downloader.ts?routing-test')
    const xhs = await mediaPost('resolve', {
        text: '分享 https://www.xiaohongshu.com/discovery/item/6abc8c7400000000020282ff?xsec_token=test',
      }),
      bili = await mediaPost('resolve', { text: 'https://www.bilibili.com/video/BV1dELb62EBy/' })
    const b = await mediaPost('jobs', { sessionId: bili.sessionId, indices: [1] }),
      x = await mediaPost('jobs', { sessionId: xhs.sessionId, indices: [1] })
    await getDownloadJob(x.id)
    assert.equal(calls.at(-1).url, '/api/downloader-xhs-v2/jobs/' + x.id)
    await getDownloadJob(b.id)
    assert.equal(calls.at(-1).url, '/api/downloader/jobs/' + b.id)
    await mediaPost('resolve', { text: '文字 https://xhslink.com/a/test 文字' })
    assert.equal(calls.at(-1).url, '/api/downloader-xhs-v2/resolve')
    await mediaPost('resolve', {
      text: '小个子这样穿好乖啊！！！！！ https://xhslink.cn/o/54WpHA6HDfP 跳转【小红书】看看笔记详情~',
    })
    assert.equal(calls.at(-1).url, '/api/downloader-xhs-v2/resolve')
    for (const text of [
      String.raw`原来王子璇还演过巴啦啦小魔仙 https\://xhslink.cn/o/AmlTzyBhwMh 打开小红书`,
      '分享 https://www.rednote.com/discovery/item/6abc8c7400000000020282ff?xsec_token=test',
      'https://rednote.com/explore/6abc8c7400000000020282ff?xsec_token=test',
    ]) {
      const result = await mediaPost('resolve', { text })
      assert.equal(calls.at(-1).url, '/api/downloader-xhs-v2/resolve')
      assert.equal(calls.at(-1).payload.text, text)
      const job = await mediaPost('jobs', { sessionId: result.sessionId, indices: [1] })
      assert.equal(calls.at(-1).url, '/api/downloader-xhs-v2/jobs')
      await getDownloadJob(job.id)
      assert.equal(calls.at(-1).url, '/api/downloader-xhs-v2/jobs/' + job.id)
    }
    for (const host of ['www.rednote.com.evil.example', 'child.rednote.com', 'evilrednote.com']) {
      await mediaPost('resolve', { text: `https://${host}/explore/note` })
      assert.equal(calls.at(-1).url, '/api/downloader/resolve')
    }
    await mediaPost('resolve', { text: 'https://xhslink.cn.evil.example/o/test' })
    assert.equal(calls.at(-1).url, '/api/downloader/resolve')
    await mediaPost('resolve', { text: 'https://www.xiaohongshu.com.evil.example/a' })
    assert.equal(calls.at(-1).url, '/api/downloader/resolve')
    assert.equal(calls.filter((c) => c.url.endsWith('/config')).length, 2)
  } finally {
    globalThis.fetch = original
  }
})

test('restoring a selection and retrying a failed file retain the independent XHS service', async (t) => {
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  const calls = []
  const sessionId = 'a'.repeat(36),
    id = 'b'.repeat(36),
    next = 'c'.repeat(36)
  globalThis.fetch = async (url, init = {}) => {
    calls.push(url)
    if (init.method === 'POST') assert.equal(init.headers['X-Downloader-Token'], 'xhs-token')
    const result = url.endsWith('/config')
      ? { token: 'xhs-token' }
      : url.includes('/sessions/')
        ? { sessionId }
        : { id: url.endsWith('/retry') ? next : id }
    return Response.json(result)
  }
  const { getMediaSession, mediaPost, getDownloadJob } =
    await import('../../src/features/downloader/lib/media-downloader.ts?resume-xhs')
  const media = await getMediaSession(sessionId, 'xhs', new AbortController().signal)
  const job = await mediaPost('jobs', {
    sessionId: media.sessionId,
    indices: [2, 4],
    imageFormat: 'gif',
  })
  const retry = await mediaPost('jobs/' + job.id + '/retry', { rebuild: true })
  await getDownloadJob(retry.id)
  assert.deepEqual(
    calls,
    ['sessions/' + sessionId, 'config', 'jobs', 'jobs/' + id + '/retry', 'jobs/' + next].map(
      (path) => '/api/downloader-xhs-v2/' + path,
    ),
  )
})

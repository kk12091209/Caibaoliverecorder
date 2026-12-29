import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import test from 'node:test'
import { unzipSync } from 'fflate'
import sharp from 'sharp'
import { createDownloaderApi } from '../../server/downloader/api.mjs'
import { DownloadJobs } from '../../server/downloader/jobs/manager.mjs'

const still = (index) => ({
  type: 'image',
  index,
  width: 120,
  height: 80,
  urls: ['image-' + index],
})
const session = {
  owner: 'owner',
  result: {
    kind: 'images',
    platform: 'xiaohongshu',
    title: '图集',
    url: 'https://www.xiaohongshu.com/',
    assets: [1, 2, 3].map(still),
  },
}
const source = (name) => ({ data: Buffer.from(name), type: 'image/jpeg', extension: 'jpg' })
const content = async (response) => Buffer.from(await response.arrayBuffer())
const settled = (jobs, created) => jobs.wait(jobs.jobs.get(created.id), AbortSignal.timeout(5000))
function fixture(t, download, options = {}) {
  const jobs = new DownloadJobs({}, { images: { download }, logFailure() {}, ...options })
  t.after(() => jobs.close())
  return jobs
}

test('XHS partial ZIP survives an early native handoff and only missing items are fetched again', async (t) => {
  const apiBase = '/api/downloader-xhs-v2'
  const server = createServer((req, res) => void api.handler(req, res, () => res.end()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const gate = Promise.withResolvers(),
    attempts = []
  let failing = true
  const api = createDownloaderApi({
    apiBase,
    publicOrigins: [origin.replace('http:', 'https:')],
    resolver: { resolve: async () => session.result },
    jobOptions: {
      logFailure() {},
      diskSpace: async () => ({ bsize: 1024, bavail: 10 * 1024 ** 2 }),
      images: {
        async download([name], { imageSource }) {
          attempts.push(name)
          assert.deepEqual(imageSource, { width: 120, height: 80 })
          await gate.promise
          if (failing && name === 'image-2') throw Error('private-cdn-url')
          return source(name)
        },
      },
    },
  })
  t.after(async () => {
    gate.resolve()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await api.close()
  })
  const request = (url, opts) => fetch(origin + url, { signal: AbortSignal.timeout(5000), ...opts })
  async function visitor() {
    const config = await request(apiBase + '/config')
    const headers = {
      cookie: config.headers.get('set-cookie').split(';')[0],
      'x-downloader-token': (await config.json()).token,
    }
    return (url, data, extra = {}) =>
      request(url, {
        headers: { ...headers, ...extra },
        ...(data && { method: 'POST', body: JSON.stringify(data) }),
      })
  }
  const owner = await visitor(),
    other = await visitor()
  const post = async (url, value) => {
    const response = await owner(url, value)
    assert.ok(response.ok, response.status)
    return response.json()
  }
  const { sessionId } = await post(apiBase + '/resolve', { text: 'test' })
  const created = await post(apiBase + '/jobs', {
    sessionId,
    indices: [3, 1, 2],
    delivery: 'stream',
    allowPartial: true,
  })
  const location = apiBase + '/jobs/' + created.id
  const response = await owner(created.downloadUrl)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/zip')
  assert.equal(response.headers.get('content-length'), null)
  gate.resolve()
  const zip = await content(response)
  const entries = unzipSync(zip)
  assert.deepEqual(Object.keys(entries), ['未完成项目.txt', '图集_001.jpg', '图集_003.jpg'])
  assert.match(Buffer.from(entries['未完成项目.txt']).toString(), /第 2 项/)
  assert.equal(Buffer.from(entries['图集_003.jpg']).toString(), 'image-3')
  assert.ok(!zip.includes('private-cdn-url'))
  const job = await (await owner(location)).json()
  assert.equal(job.status, 'failed')
  assert.deepEqual(job.failedIndices, [2])
  assert.deepEqual(
    job.files.map((f) => f.index),
    [1, 3],
  )
  assert.ok(!JSON.stringify(job).includes('private-cdn-url'))
  assert.match(job.archive.name, /部分成功/)
  assert.equal(job.archive.bytes, zip.length)
  assert.equal(job.downloadUrl, location + '/download')
  for (const url of [job.downloadUrl, job.archive.url, created.downloadUrl]) {
    assert.equal((await other(url)).status, 404)
    const range = await owner(url, null, { range: 'bytes=4-14' })
    assert.equal(range.status, 206)
    assert.equal(range.headers.get('etag'), job.archive.etag)
    assert.deepEqual(await content(range), zip.subarray(4, 15))
  }
  const resume = await owner(created.downloadUrl, null, {
    'x-caibao-stream-offset': '6',
    'x-caibao-stream-version': job.id,
  })
  assert.equal(resume.status, 200)
  assert.deepEqual(await content(resume), zip.subarray(6))
  assert.equal((await other(location + '/retry', {})).status, 404)
  assert.deepEqual(attempts.sort(), ['image-1', 'image-2', 'image-3'])
  failing = false
  attempts.length = 0
  const retry = await post(location + '/retry', {})
  assert.deepEqual(await content(await owner(retry.downloadUrl)), Buffer.from('image-2'))
  assert.deepEqual(attempts, ['image-2'])
  const rebuild = await post(location + '/retry', { rebuild: true })
  const all = unzipSync(await content(await owner(rebuild.downloadUrl)))
  assert.deepEqual(Object.keys(all), ['图集_001.jpg', '图集_002.jpg', '图集_003.jpg'])
  assert.deepEqual(attempts, ['image-2', 'image-2'])
  assert.deepEqual(await content(await owner(job.archive.url)), zip)
})

test('strict and partial requests never share a pending job, and a failed rebuild stays retryable', async (t) => {
  const gate = Promise.withResolvers()
  let fail = 2
  const jobs = fixture(t, async ([name]) => {
    await gate.promise
    if (Number(name.at(-1)) <= fail) throw Error('unavailable')
    return source(name)
  })
  const start = (allowPartial) => jobs.create(session, [3, 2, 1], 'stream', { allowPartial })
  assert.throws(() => start('yes'), /选项无效/)
  const strict = start(false),
    partial = start(true)
  gate.resolve()
  assert.notEqual(strict.id, partial.id)
  const legacy = await settled(jobs, strict)
  assert.equal(legacy.archive, null)
  assert.equal(jobs.public(legacy).downloadUrl, '')
  const first = await settled(jobs, partial)
  assert.deepEqual(first.failedIndices, [1, 2])
  assert.equal(first.files.length, 1)
  assert.deepEqual(Object.keys(unzipSync(await readFile(first.archive.path))), [
    '未完成项目.txt',
    '图集_003.jpg',
  ])
  assert.equal(jobs.storageUsage(), first.archive.bytes + 2 * first.files[0].bytes)
  fail = 1
  const retry = await settled(jobs, jobs.retryFailed(first, { rebuild: true }))
  assert.equal(retry.status, 'failed')
  assert.deepEqual(retry.failedIndices, [1])
  assert.deepEqual(Object.keys(unzipSync(await readFile(retry.archive.path))), [
    '未完成项目.txt',
    '图集_002.jpg',
    '图集_003.jpg',
  ])
  fail = 0
  const full = await settled(jobs, jobs.retryFailed(retry, { rebuild: true }))
  assert.equal(full.status, 'done')
  assert.deepEqual(full.failedIndices, [])
  assert.deepEqual(Object.keys(unzipSync(await readFile(full.archive.path))), [
    '图集_001.jpg',
    '图集_002.jpg',
    '图集_003.jpg',
  ])
  assert.equal(first.readers, 0)
  assert.equal(retry.readers, 0)
})

test('a failed paired motion never leaks its photo into the partial archive', async (t) => {
  let sourcePlatform
  const jpeg = await sharp({
    create: { width: 64, height: 96, channels: 3, background: '#ffeebb' },
  })
    .jpeg()
    .toBuffer()
  const jobs = fixture(t, async () => ({ ...source(''), data: jpeg }), {
    async saveMedia(_urls, _file, { platform }) {
      sourcePlatform = platform
      throw Error('motion source unavailable')
    },
  })
  const live = { ...still(1), type: 'livePhoto', urls: ['motion'], photoUrls: ['photo'] }
  const created = jobs.create(
    { ...session, result: { ...session.result, assets: [live, still(2)] } },
    [1, 2],
    'stream',
    { liveMode: 'pvt', allowPartial: true },
  )
  const job = await settled(jobs, created)
  assert.equal(sourcePlatform, 'xiaohongshu')
  assert.deepEqual(job.failedItems, [{ index: 1, role: 'motion' }])
  assert.equal(job.pendingPairs.length, 1)
  assert.deepEqual(
    jobs.public(job).files.map((f) => f.index),
    [2],
  )
  assert.deepEqual(Object.keys(unzipSync(await readFile(job.archive.path))), [
    '未完成项目.txt',
    '图集_002.jpg',
  ])
  assert.equal(
    jobs.storageUsage(),
    job.files[0].bytes + job.pendingPairs[0].bytes + job.archive.bytes,
  )
})

test('no partial archives for complete source failure, albums, cancellation or resource errors', async (t) => {
  const work = async (name, options = {}) => {
    const gate = Promise.withResolvers(),
      entered = Promise.withResolvers()
    const jobs = fixture(
      t,
      async ([asset]) => {
        if (name === 'cancelled') {
          entered.resolve()
          await gate.promise
        }
        if (name === 'all' || asset === 'image-2')
          throw Object.assign(Error('failure'), { code: name })
        return source(asset)
      },
      options,
    )
    const created = jobs.create(session, [1, 2], name === 'album' ? 'album' : 'stream', {
      allowPartial: true,
    })
    if (name === 'cancelled') {
      await entered.promise
      jobs.cancel(created.id)
      gate.resolve()
    }
    await jobs.idle()
    const job = jobs.jobs.get(created.id)
    assert.equal(job.status, name === 'cancelled' ? 'cancelled' : 'failed')
    assert.equal(job.archive, null)
    assert.equal(jobs.public(job).downloadUrl, '')
    return job
  }
  const album = await work('album')
  assert.equal(album.files.length, 1)
  assert.deepEqual(album.failedIndices, [2])
  const all = await work('all')
  assert.equal(all.files.length, 0)
  assert.deepEqual(all.failedIndices, [1, 2])
  for (const code of ['cancelled', 'EIO', 'EACCES', 'EPERM', 'ENOSPC', 'limited']) {
    const job = await work(code, code === 'limited' ? { maxJobBytes: 80 } : {})
    assert.deepEqual(job.files, [])
    assert.deepEqual(job.failedIndices, [])
  }
})

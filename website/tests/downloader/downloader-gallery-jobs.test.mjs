import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { unzipSync } from 'fflate'
import { DownloadJobs } from '../../server/downloader/jobs/manager.mjs'
import { mediaTool } from '../../server/downloader/media/tools.mjs'

const still = (index) => ({ index, type: 'image', urls: [`still-${index}`] })
const live = (index) => ({
  index,
  type: 'livePhoto',
  urls: [`motion-${index}`],
  photoUrls: [`photo-${index}`],
})
const gallery = (...assets) => ({
  owner: 'owner',
  result: { platform: 'douyin', title: '测试图集', kind: 'images', assets },
})
const image = async ([url], { onProgress, imageFormat }) => {
  const data = Buffer.from(url)
  onProgress(data.length, data.length)
  const [extension, type] = {
    auto: ['jpg', 'image/jpeg'],
    original: ['webp', 'image/webp'],
    gif: ['gif', 'image/gif'],
    mp4: ['mp4', 'video/mp4'],
  }[imageFormat]
  return {
    data,
    type,
    extension,
    width: 90,
    height: 120,
    animated: imageFormat !== 'auto',
    ...(imageFormat === 'mp4' ? { duration: 0.5, hasAudio: false } : {}),
  }
}
function setup(t, options = {}) {
  const jobs = new DownloadJobs({}, { images: { download: image }, logFailure() {}, ...options })
  t.after(() => jobs.close())
  return jobs
}
async function clip(jobs) {
  const target = path.join(await jobs.root, 'source.mp4')
  await promisify(execFile)(await mediaTool('ffmpeg'), [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=96x128:r=15:d=0.3',
    '-c:v',
    'libx264',
    '-movflags',
    '+faststart',
    target,
  ])
  const data = await readFile(target)
  return async (_urls, file, { signal, onProgress }) => {
    await writeFile(file, data, { signal })
    onProgress(data.length, data.length)
  }
}
async function completed(jobs, created) {
  const job = jobs.jobs.get(created.id)
  await jobs.wait(job, AbortSignal.timeout(5000))
  return job
}

test('a single paired selection is a two-entry ZIP, while the completed video preview serves its owner’s album', async (t) => {
  const jobs = setup(t)
  const save = await clip(jobs)
  const calls = []
  jobs.saveMedia = async (urls, ...args) => {
    calls.push(...urls)
    return save(urls, ...args)
  }
  const session = gallery(live(3))
  const preview = await completed(jobs, jobs.create(session, [3], 'preview'))
  assert.equal(preview.status, 'done', preview.error)
  assert.equal(jobs.create(session, [3], 'album').id, preview.id)
  assert.deepEqual(calls, ['motion-3'])
  const other = await completed(jobs, jobs.create({ ...session, owner: 'other' }, [3], 'album'))
  assert.notEqual(other.id, preview.id)
  assert.deepEqual(calls, ['motion-3', 'motion-3'])
  const photo = await completed(jobs, jobs.create(session, [3], 'stream', { liveMode: 'photo' }))
  assert.equal(photo.attachment, null)
  assert.equal(photo.files[0].type, 'image/jpeg')
  assert.equal((await readFile(photo.files[0].path)).toString(), 'photo-3')
  const created = jobs.create(session, [3, 3], 'stream', { liveMode: 'both' })
  assert.equal(created.count, 2)
  assert.match(created.downloadUrl, /\/stream$/)
  const job = await completed(jobs, created)
  assert.equal(job.status, 'done', job.error)
  assert.equal(job.attachment.type, 'application/zip')
  assert.equal(job.attachment.name, job.archive.name)
  assert.deepEqual(
    job.files.map(({ index, role, type }) => [index, role, type]),
    [
      [3, 'photo', 'image/jpeg'],
      [3, 'motion', 'video/mp4'],
    ],
  )
  const entries = unzipSync(await readFile(job.archive.path))
  assert.deepEqual(
    Object.keys(entries),
    job.files.map((file) => file.name),
  )
  for (const file of job.files) {
    assert.match(file.name, /_003_/)
    assert.deepEqual(Buffer.from(entries[file.name]), await readFile(file.path))
  }
  assert.equal(
    job.outputBytes,
    job.files.reduce((sum, f) => sum + f.bytes, 0),
  )
  assert.equal(job.bytes, job.outputBytes)
  assert.ok(jobs.public(job).files.every((file) => !('path' in file)))
  assert.equal((await stat(path.dirname(job.archive.path))).mode & 0o077, 0)
})

test('an album publishes a stable ordered prefix even with two files for a single index', async (t) => {
  const gate = Promise.withResolvers()
  const jobs = setup(t, {
    images: {
      async download(urls, options) {
        if (urls[0] === 'photo-1') await gate.promise
        return image(urls, options)
      },
    },
  })
  jobs.saveMedia = await clip(jobs)
  const session = gallery(live(1), still(2))
  const created = jobs.create(session, [2, 1], 'album', { liveMode: 'both', imageFormat: 'mp4' })
  const job = jobs.jobs.get(created.id)
  try {
    for (let n = 0; n < 400 && job.current < 2; n++) await delay(5)
    assert.equal(job.current, 2)
    assert.deepEqual(jobs.public(job).files, [])
  } finally {
    gate.resolve()
  }
  await completed(jobs, created)
  assert.equal(job.status, 'done', job.error)
  assert.equal(job.archive, undefined)
  const { files, count } = jobs.public(job)
  assert.equal(count, 3)
  assert.deepEqual(
    files.map((f) => [f.index, f.role]),
    [
      [1, 'photo'],
      [1, 'motion'],
      [2, undefined],
    ],
  )
  assert.equal(new Set(files.map((f) => f.name)).size, 3)
  assert.equal(new Set(job.files.map((f) => f.path)).size, 3)
  assert.equal((await readFile(job.files[0].path)).toString(), 'photo-1')
  assert.equal(files[0].duration, 0.5)
  assert.equal(files[0].hasAudio, false)
  assert.equal(files[0].animated, true)
  assert.equal(files[1].width, 96)
})

test('format, availability and expansion checks run before admission and before job reuse', async (t) => {
  const jobs = setup(t)
  const session = gallery(
    { ...still(1), motionStatus: 'missing' },
    { ...still(2), motionStatus: 'unknown' },
    { ...still(3), unavailable: true },
    { ...live(4), photoUnavailable: true },
  )
  for (const i of [1, 2]) {
    assert.throws(() => jobs.create(session, [i]), /静态图片/)
    assert.throws(() => jobs.create(session, [i], 'file', { acceptStill: 'true' }), /确认/)
  }
  assert.throws(() => jobs.create(session, [3], 'file', { acceptStill: true }), /暂无可用/)
  for (const liveMode of ['photo', 'both'])
    assert.throws(() => jobs.create(session, [4], 'album', { liveMode }), /只保存视频/)
  assert.throws(() => jobs.create(session, [4], 'file', { liveMode: 'still' }), /实况/)
  assert.throws(() => jobs.create(session, [4], 'file', { imageFormat: 'bad' }), /图片格式/)
  const many = Array.from({ length: 251 }, (_, n) => live(n + 1))
  assert.throws(
    () =>
      jobs.create(
        gallery(...many),
        many.map((a) => a.index),
        'album',
        { liveMode: 'both' },
      ),
    /500/,
  )
  assert.equal(jobs.jobs.size, 0)
  const ids = new Set()
  for (const [imageFormat, type] of [
    ['original', 'image/webp'],
    ['gif', 'image/gif'],
    ['mp4', 'video/mp4'],
  ]) {
    const options = { acceptStill: true, imageFormat }
    const job = await completed(jobs, jobs.create(session, [1, 2], 'album', options))
    assert.equal(job.status, 'done', job.error)
    assert.ok(job.files.every((file) => file.type === type && file.animated))
    assert.equal(jobs.create(session, [1, 2], 'album', options).id, job.id)
    assert.throws(() => jobs.create(session, [1, 2], 'album', { imageFormat }), /静态图片/)
    ids.add(job.id)
  }
  assert.equal(ids.size, 3)
})

for (const delivery of ['file', 'stream', 'album']) {
  test(`${delivery} retains later successes, never delivers a partial ZIP, and retries only failed files`, async (t) => {
    const requested = []
    let failing = true
    const jobs = setup(t, {
      images: {
        async download(urls, options) {
          requested.push(...urls)
          if (failing && urls[0] === 'still-2') throw new Error('过期的图片')
          return image(urls, options)
        },
      },
      async saveMedia(urls, target) {
        requested.push(...urls)
        await writeFile(target, 'incomplete')
        throw new Error('过期的动态片段')
      },
    })
    const session = gallery(live(1), ...[2, 3, 4, 5, 6, 7].map(still))
    const created = jobs.create(session, [1, 2, 3, 4, 5, 6, 7], delivery, {
      liveMode: 'both',
      imageFormat: 'gif',
    })
    const job = await completed(jobs, created)
    const state = jobs.public(job)
    assert.equal(state.status, 'failed')
    assert.deepEqual(state.failedIndices, [1, 2])
    assert.deepEqual(state.failedItems, [{ index: 1, role: 'motion' }, { index: 2 }])
    assert.equal(state.archive, null)
    assert.equal(state.downloadUrl, '')
    assert.deepEqual(
      state.files.map((f) => f.index),
      [1, 3, 4, 5, 6, 7],
    )
    assert.equal((await readdir(path.join(await jobs.root, job.id))).length, 6)
    assert.equal(
      jobs.storageUsage(),
      job.files.reduce((sum, f) => sum + f.bytes, 0),
    )
    const save = await clip(jobs)
    jobs.saveMedia = async (urls, ...args) => {
      requested.push(...urls)
      return save(urls, ...args)
    }
    failing = false
    requested.length = 0
    assert.throws(() => jobs.retryFailed({ ...job }), { status: 404 })
    const retry = await completed(jobs, jobs.retryFailed(job))
    assert.equal(retry.status, 'done', retry.error)
    assert.equal(retry.delivery, delivery)
    assert.equal(retry.session.owner, session.owner)
    assert.deepEqual(requested.sort(), ['motion-1', 'still-2'])
    assert.deepEqual(
      retry.files.map((f) => f.type),
      ['video/mp4', 'image/gif'],
    )
    assert.equal(!!retry.archive, delivery !== 'album')
    assert.equal(jobs.retryFailed(job).id, retry.id)
    if (delivery === 'album') assert.equal(jobs.retryFailed(job, { rebuild: true }).id, retry.id)
    assert.throws(() => jobs.retryFailed(retry), { status: 409 })
    assert.equal((await readFile(job.files[0].path)).toString(), 'photo-1')
  })
}

test('photo-only retry retains the chosen format and never fetches a completed motion twice', async (t) => {
  let first = true,
    movies = 0
  const jobs = setup(t, {
    images: {
      async download(urls, options) {
        if (first) {
          first = false
          throw new Error('照片失效')
        }
        return image(urls, options)
      },
    },
  })
  const save = await clip(jobs)
  jobs.saveMedia = (...args) => {
    movies++
    return save(...args)
  }
  const session = gallery({ ...live(1), quality: '96 × 128' })
  const job = await completed(
    jobs,
    jobs.create(session, [1], 'stream', { liveMode: 'both', imageFormat: 'original' }),
  )
  assert.deepEqual(job.failedItems, [{ index: 1, role: 'photo' }])
  assert.equal(job.files[0].role, 'motion')
  assert.equal(job.archive, null)
  const retry = await completed(jobs, jobs.retryFailed(job))
  assert.equal(retry.status, 'done', retry.error)
  assert.equal(retry.attachment, null)
  assert.equal(retry.files[0].role, 'photo')
  assert.equal(retry.files[0].type, 'image/webp')
  assert.equal(retry.files[0].quality, '')
  assert.equal(movies, 1)
})

test('a full ZIP retry pins the original until settled and survives a second partial failure and parent expiry', async (t) => {
  let now = 1000,
    attempt = 0
  const start = Promise.withResolvers(),
    proceed = Promise.withResolvers()
  const requests = []
  const jobs = setup(t, {
    keepMs: 20,
    now: () => now,
    images: {
      async download(urls, options) {
        requests.push(...urls)
        if (urls[0] === 'still-2' && attempt < 2) {
          if (attempt === 1) {
            start.resolve()
            await proceed.promise
          }
          throw new Error('图片失效')
        }
        return image(urls, options)
      },
    },
  })
  const save = await clip(jobs)
  jobs.saveMedia = async (urls, ...args) => {
    requests.push(...urls)
    if (!attempt) throw new Error('视频失效')
    return save(urls, ...args)
  }
  const session = gallery(live(1), still(2), still(3))
  const original = await completed(
    jobs,
    jobs.create(session, [1, 2, 3], 'stream', {
      liveMode: 'both',
      imageFormat: 'gif',
    }),
  )
  assert.deepEqual(original.failedItems, [{ index: 1, role: 'motion' }, { index: 2 }])
  assert.throws(() => jobs.retryFailed(original, { rebuild: 'yes' }), /重新打包/)
  requests.length = 0
  attempt = 1
  const created = jobs.retryFailed(original, { rebuild: true })
  const second = jobs.jobs.get(created.id)
  try {
    assert.equal(created.count, 4)
    assert.equal(second.attachment.type, 'application/zip')
    assert.equal(jobs.retryFailed(original, { rebuild: true }).id, second.id)
    assert.equal(original.readers, 1)
    await Promise.race([start.promise, second.finished])
    assert.equal(second.status, 'running', second.error)
    now += 100
    await jobs.prune()
    assert.ok(jobs.jobs.has(original.id))
  } finally {
    proceed.resolve()
  }
  await completed(jobs, created)
  assert.equal(original.readers, 0)
  assert.deepEqual(requests.sort(), ['motion-1', 'still-2'])
  assert.equal(second.status, 'failed')
  assert.deepEqual(second.failedItems, [{ index: 2 }])
  assert.equal(second.archive, null)
  assert.equal(second.files.length, 3)
  for (const file of original.files) {
    const retained = second.files.find((f) => f.name === file.name)
    assert.notEqual(retained.id, file.id)
    assert.equal(path.dirname(retained.path), path.join(await jobs.root, second.id))
    assert.deepEqual(await readFile(retained.path), await readFile(file.path))
  }
  now += 100
  jobs.touch(second)
  await jobs.prune()
  assert.throws(() => jobs.retryFailed(original, { rebuild: true }), { status: 404 })
  await assert.rejects(readFile(original.files[0].path), { code: 'ENOENT' })
  requests.length = 0
  attempt = 2
  const final = await completed(jobs, jobs.retryFailed(second, { rebuild: true }))
  assert.equal(second.readers, 0)
  assert.equal(final.status, 'done', final.error)
  assert.deepEqual(requests, ['still-2'])
  assert.equal(final.current, 4)
  assert.deepEqual(
    final.files.map((f) => [f.index, f.type]),
    [
      [1, 'image/gif'],
      [1, 'video/mp4'],
      [2, 'image/gif'],
      [3, 'image/gif'],
    ],
  )
  now += 100
  jobs.touch(final)
  await jobs.prune()
  assert.equal(jobs.jobs.size, 1)
  const entries = unzipSync(await readFile(final.archive.path))
  assert.deepEqual(
    Object.keys(entries),
    final.files.map((f) => f.name),
  )
  for (const file of final.files)
    assert.deepEqual(Buffer.from(entries[file.name]), await readFile(file.path))
  assert.equal(
    final.outputBytes,
    final.files.reduce((sum, file) => sum + file.bytes, 0),
  )
  assert.equal(jobs.storageUsage(), final.outputBytes + final.archive.bytes)
})

test('a rebuilt ZIP never publishes incomplete files and releases its parent on storage, size or cancellation errors', async (t) => {
  let requests = 0
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers()
  const jobs = setup(t, {
    images: {
      async download(urls, options) {
        if (urls[0] === 'still-2') {
          requests++
          if (requests === 1) throw new Error('暂时不可用')
          if (requests === 3) {
            started.resolve()
            await gate.promise
            options.signal.throwIfAborted()
          }
        }
        return image(urls, options)
      },
    },
  })
  const original = await completed(jobs, jobs.create(gallery(still(1), still(2)), [1, 2]))
  assert.equal(original.files.length, 1)
  const bytes = original.files[0].bytes
  const retry = async () => {
    const job = await completed(jobs, jobs.retryFailed(original, { rebuild: true }))
    assert.equal(original.readers, 0)
    assert.equal(job.status, 'failed')
    assert.ok(!job.archive)
    assert.deepEqual(job.files, [])
    assert.deepEqual(await readdir(await jobs.root), [original.id])
    return job
  }
  jobs.maxStorageBytes = 3 * bytes - 1
  assert.match((await retry()).error, /空间/)
  jobs.maxStorageBytes = Infinity
  jobs.maxJobBytes = bytes - 1
  assert.match((await retry()).error, /大小限制/)
  assert.equal(requests, 1)
  jobs.maxJobBytes = 2 * bytes
  assert.match((await retry()).error, /打包文件/)
  jobs.maxJobBytes = Infinity
  const active = jobs.jobs.get(jobs.retryFailed(original, { rebuild: true }).id)
  try {
    await Promise.race([started.promise, active.finished])
    assert.equal(active.status, 'running', active.error)
    assert.equal(active.current, 1)
    jobs.cancel(active.id)
  } finally {
    gate.resolve()
  }
  await jobs.idle()
  assert.equal(active.status, 'cancelled')
  assert.equal(original.readers, 0)
  assert.deepEqual(await readdir(await jobs.root), [original.id])
  assert.equal((await readFile(original.files[0].path)).toString(), 'still-1')
  await writeFile(original.files[0].path, 'bad')
  assert.match((await retry()).error, /不完整/)
  assert.equal(requests, 3)
})

test('a split-track failure aborts only the matching audio and retries the missing motion alone', async (t) => {
  const session = gallery({ ...live(1), audioUrls: ['audio'] }, still(2))
  session.result.platform = 'xiaohongshu'
  const started = Promise.withResolvers()
  let stopped = false
  const jobs = setup(t, {
    async saveMedia([url], _target, { signal }) {
      if (url === 'audio') {
        started.resolve()
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        stopped = true
        signal.throwIfAborted()
      }
      await started.promise
      throw new Error('视频不可用')
    },
  })
  const job = await completed(jobs, jobs.create(session, [1, 2], 'stream', { liveMode: 'both' }))
  assert.equal(stopped, true)
  assert.deepEqual(job.failedItems, [{ index: 1, role: 'motion' }])
  assert.deepEqual(
    job.files.map((f) => f.index),
    [1, 2],
  )
  const retry = jobs.retryFailed(job)
  assert.equal(retry.count, 1)
  assert.equal(jobs.jobs.get(retry.id).attachment.type, 'video/mp4')
  await completed(jobs, retry)
})

test('capacity and cancellation invalidate the entire gallery including completed album files', async (t) => {
  for (const failure of ['bytes', 'storage', 'cancel']) {
    const gate = Promise.withResolvers()
    const jobs = setup(t, {
      maxJobBytes: failure === 'bytes' ? 13 : Infinity,
      maxStorageBytes: failure === 'storage' ? 41 : Infinity,
      images: {
        async download(urls, options) {
          if (urls[0] === 'still-2') await gate.promise
          options.signal.throwIfAborted()
          return image(urls, options)
        },
      },
    })
    const created = jobs.create(gallery(still(1), still(2)), [1, 2], 'album')
    const job = jobs.jobs.get(created.id)
    try {
      for (let n = 0; n < 200 && !job.current; n++) await delay(5)
      assert.equal(job.current, 1)
      if (failure === 'cancel') jobs.cancel(job.id)
    } finally {
      gate.resolve()
    }
    await jobs.idle()
    assert.equal(job.status, failure === 'cancel' ? 'cancelled' : 'failed')
    assert.deepEqual(job.failedIndices, [])
    assert.deepEqual(job.files, [])
    assert.deepEqual(await readdir(await jobs.root), [])
    assert.throws(() => jobs.retryFailed(job), { status: 409 })
  }
})

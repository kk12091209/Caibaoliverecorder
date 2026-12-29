import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test, { before } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { unzipSync } from 'fflate'
import sharp from 'sharp'
import { motionAudioSummary } from '../../src/features/downloader/lib/media-downloader.ts'
import { DownloadJobs } from '../../server/downloader/jobs/manager.mjs'
import { mediaTool } from '../../server/downloader/media/tools.mjs'

const execute = promisify(execFile)
const pair = { liveMode: 'pair', imageFormat: 'original' }
const live = (index) => ({
  type: 'livePhoto',
  index,
  urls: [`motion-${index}`],
  photoUrls: [`photo-${index}`],
})
const still = { type: 'image', index: 2, urls: ['still-2'] }
const session = (...assets) => ({
  owner: 'visitor',
  result: { title: '合成样本', kind: 'images', platform: 'douyin', assets },
})
let movie, photo, ordinary
before(async () => {
  movie = (
    await execute(
      await mediaTool('ffmpeg'),
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=96x64:rate=24:duration=0.75',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=0.75',
        '-c:v',
        'libx264',
        '-threads:v',
        '1',
        '-c:a',
        'aac',
        '-movflags',
        '+frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { encoding: 'buffer' },
    )
  ).stdout
  const pixels = { create: { width: 64, height: 96, channels: 3, background: '#ffeebb' } }
  photo = await sharp(pixels).withMetadata({ orientation: 6 }).jpeg().toBuffer()
  ordinary = await sharp(pixels).webp().toBuffer()
})
function fixture(t, overrides = {}) {
  const requests = []
  const failures = new Set()
  const jobs = new DownloadJobs(
    {},
    {
      logFailure() {},
      images: {
        async download([url], { imageFormat, onProgress }) {
          requests.push(url)
          if (failures.has(url)) throw new Error('图片不可用。')
          const original = url.startsWith('still')
          if (original) assert.equal(imageFormat, 'original')
          const data = original ? ordinary : photo
          onProgress(data.length, data.length)
          return {
            data,
            width: 64,
            height: 96,
            type: original ? 'image/webp' : 'image/jpeg',
            extension: original ? 'webp' : 'jpg',
          }
        },
      },
      async saveMedia([url], target, { signal, onProgress }) {
        requests.push(url)
        if (failures.has(url)) throw new Error('视频不可用。')
        await writeFile(target, movie, { signal })
        onProgress(movie.length, movie.length)
      },
      ...overrides,
    },
  )
  t.after(() => jobs.close())
  return { jobs, requests, failures }
}
async function settled(jobs, created) {
  return jobs.wait(jobs.jobs.get(created.id), AbortSignal.timeout(10000))
}
async function checkPair(files, index) {
  const [jpg, mov] = files.filter((file) => file.index === index)
  assert.equal(jpg.type, 'image/jpeg')
  assert.equal(mov.type, 'video/quicktime')
  assert.equal(jpg.role, 'photo')
  assert.equal(mov.role, 'motion')
  assert.ok(jpg.paired && mov.paired)
  assert.equal(jpg.name.replace(/\.jpg$/, '.mov'), mov.name)
  assert.ok(jpg.name.includes(String(index).padStart(3, '0')))
  const { width, height, exif } = await sharp(jpg.path).metadata()
  assert.deepEqual([jpg.width, jpg.height, width, height], [96, 64, 96, 64])
  const id = exif.toString('latin1').match(/[A-F0-9]{8}-(?:[A-F0-9]{4}-){3}[A-F0-9]{12}/)?.[0]
  assert.ok(id)
  const probe = JSON.parse(
    (
      await execute(await mediaTool('ffprobe'), [
        '-v',
        'error',
        '-of',
        'json',
        '-show_entries',
        'stream=codec_type:format_tags',
        mov.path,
      ])
    ).stdout,
  )
  assert.equal(probe.format.tags['com.apple.quicktime.content.identifier'], id)
  assert.ok(probe.streams.some((s) => s.codec_type === 'data'))
  assert.ok((await readFile(mov.path)).includes('com.apple.quicktime.still-image-time'))
  assert.ok(mov.stillTime > 0 && mov.stillTime < mov.duration)
  assert.equal(mov.hasAudio, true)
  return id
}

test('single paired item is a JPG/MOV archive, distinct from original photo plus MP4 and scoped to the visitor', async (t) => {
  const { jobs } = fixture(t)
  const media = session(live(5))
  const created = jobs.create(media, [5, 5], 'stream', pair)
  assert.equal(created.count, 2)
  assert.match(created.downloadUrl, /\/stream$/)
  assert.equal(jobs.create(media, [5], 'file', pair).id, created.id)
  const job = await settled(jobs, created)
  assert.equal(job.status, 'done', job.error)
  const id = await checkPair(job.files, 5)
  assert.equal(job.attachment.type, 'application/zip')
  const zip = unzipSync(await readFile(job.archive.path))
  assert.deepEqual(
    Object.keys(zip),
    job.files.map((file) => file.name),
  )
  for (const file of job.files)
    assert.deepEqual(Buffer.from(zip[file.name]), await readFile(file.path))
  assert.equal(
    job.outputBytes,
    job.files.reduce((sum, f) => sum + f.bytes, 0),
  )
  assert.equal((await readdir(path.dirname(job.archive.path))).length, 3)
  assert.ok(jobs.public(job).files.every((f) => f.paired && !('path' in f) && !('pairId' in f)))
  const other = await settled(jobs, jobs.create({ ...media, owner: 'another' }, [5], 'file', pair))
  assert.notEqual(await checkPair(other.files, 5), id)
  const both = await settled(jobs, jobs.create(media, [5], 'stream', { liveMode: 'both' }))
  assert.deepEqual(
    both.files.map((f) => f.type),
    ['image/jpeg', 'video/mp4'],
  )
  assert.deepEqual(await readFile(both.files[0].path), photo)
})

test('file-only admission, expanded count and missing still checks apply before reuse, with no fake motion for still images', async (t) => {
  const { jobs, requests } = fixture(t)
  for (const delivery of ['album', 'preview', 'parts'])
    assert.throws(() => jobs.create(session(live(1)), [1], delivery, pair))
  assert.throws(
    () => jobs.create(session({ ...live(1), photoUnavailable: true }), [1], 'file', pair),
    /照片/,
  )
  const many = Array.from({ length: 251 }, (_, i) => live(i + 1))
  assert.throws(
    () =>
      jobs.create(
        session(...many),
        many.map((a) => a.index),
        'stream',
        pair,
      ),
    /500/,
  )
  assert.equal(jobs.jobs.size, 0)
  const single = await settled(jobs, jobs.create(session(still), [2], 'file', pair))
  assert.deepEqual(requests, ['still-2'])
  assert.deepEqual(await readFile(single.files[0].path), ordinary)
  assert.ok(!single.archive)
})

test('paired covers use the original WebP and normalize AVIF without changing ordinary image settings', async (t) => {
  const avif = await sharp(ordinary).avif().toBuffer()
  const { jobs } = fixture(t, {
    images: {
      async download([url], { imageFormat, onProgress }) {
        assert.equal(imageFormat, 'original')
        const data = url === 'photo-1' ? ordinary : avif
        onProgress(data.length, data.length)
        return { data, type: data === ordinary ? 'image/webp' : 'image/avif' }
      },
    },
  })
  const job = await settled(
    jobs,
    jobs.create(session(live(1), live(2)), [1, 2], 'file', {
      liveMode: 'pair',
      imageFormat: 'mp4',
    }),
  )
  assert.equal(job.status, 'done', job.error)
  assert.deepEqual(
    job.files.map((f) => f.type),
    ['image/jpeg', 'video/quicktime', 'image/jpeg', 'video/quicktime'],
  )
})

for (const rebuild of [false, true]) {
  test(`a failed component stays private, then pairs with its original counterpart on ${rebuild ? 'ZIP rebuild' : 'retry'}`, async (t) => {
    const { jobs, requests, failures } = fixture(t)
    const media = session(live(1), still, live(3))
    failures.add('motion-1')
    failures.add('photo-3')
    const failed = await settled(jobs, jobs.create(media, [3, 2, 1], 'file', pair))
    assert.equal(failed.status, 'failed')
    assert.deepEqual(failed.failedItems, [
      { index: 1, role: 'motion' },
      { index: 3, role: 'photo' },
    ])
    assert.deepEqual(
      jobs.public(failed).files.map((file) => file.index),
      [2],
    )
    assert.equal(failed.archive, null)
    assert.equal(jobs.storageUsage(), failed.outputBytes)
    const originalIds = new Map(failed.pendingPairs.map((f) => [f.index, f.pairId]))
    assert.equal(new Set(originalIds.values()).size, 2)
    failures.clear()
    requests.length = 0
    const restored = await settled(jobs, jobs.retryFailed(failed, { rebuild }))
    assert.equal(restored.status, 'done', restored.error)
    assert.deepEqual(requests.sort(), ['motion-1', 'photo-3'])
    assert.equal(restored.files.length, rebuild ? 5 : 4)
    assert.equal(restored.pendingPairs.length, 0)
    assert.equal(failed.readers, 0)
    for (const index of [1, 3])
      assert.equal(await checkPair(restored.files, index), originalIds.get(index))
    const archive = unzipSync(await readFile(restored.archive.path))
    assert.deepEqual(
      Object.keys(archive),
      restored.files.map((f) => f.name),
    )
    if (rebuild) assert.deepEqual(Buffer.from(archive[restored.files[2].name]), ordinary)
  })
}

test('an isolated retry cannot attach to a different pair even when the same user resubmits the link', async (t) => {
  const { jobs, failures } = fixture(t)
  const media = session(live(1))
  failures.add('motion-1')
  const failed = await settled(jobs, jobs.create(media, [1], 'stream', pair))
  assert.equal(failed.files.length, 0)
  assert.equal(failed.pendingPairs.length, 1)
  assert.equal(jobs.public(failed).downloadUrl, '')
  failures.clear()
  const fresh = await settled(jobs, jobs.create(media, [1], 'stream', pair))
  const retry = await settled(jobs, jobs.retryFailed(failed))
  assert.notEqual(retry.id, fresh.id)
  const expected = failed.pendingPairs[0].pairId
  assert.notEqual(await checkPair(fresh.files, 1), expected)
  assert.equal(await checkPair(retry.files, 1), expected)
})

test('cancellation and byte limits remove both temporary clips and private partial files', async (t) => {
  const { jobs } = fixture(t, {
    async saveMedia(_urls, _target, { signal }) {
      signal.throwIfAborted()
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      signal.throwIfAborted()
    },
  })
  const created = jobs.create(session(live(1)), [1], 'stream', pair)
  const job = jobs.jobs.get(created.id)
  for (let i = 0; i < 300 && !job.current; i++) await delay(5)
  assert.equal(job.current, 1)
  assert.equal(jobs.public(job).files.length, 0)
  jobs.cancel(job.id)
  await jobs.idle()
  assert.deepEqual(await readdir(await jobs.root), [])
  assert.equal(job.pendingPairs.length, 0)
  const { jobs: limited } = fixture(t, { maxJobBytes: photo.length + movie.length - 1 })
  const failed = await settled(limited, limited.create(session(live(1)), [1], 'stream', pair))
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /大小限制/)
  assert.deepEqual(failed.failedItems, [])
  assert.deepEqual(await readdir(await limited.root), [])
})

test('gallery audio labels only describe examined motion tracks and preserve item numbers', () => {
  const audio = { index: 2, role: 'motion', hasAudio: true }
  const muted = { index: 5, role: 'motion', hasAudio: false }
  const still = { index: 3, role: 'photo' }
  assert.equal(motionAudioSummary([still, { animated: true, hasAudio: false }]), '')
  assert.equal(motionAudioSummary([audio, { role: 'motion' }]), '')
  assert.equal(motionAudioSummary([still, audio]), '动态片段含音轨')
  assert.equal(motionAudioSummary([muted, still]), '动态片段无音轨')
  assert.equal(motionAudioSummary([audio, still, muted]), '第 5 项无音轨，其他动态片段含音轨')
})

const pvt = { ...pair, liveMode: 'pvt' }
async function checkPvtArchive(job) {
  const zip = unzipSync(await readFile(job.archive.path))
  const entries = []
  for (const file of job.files) {
    const prefix = file.pvt ? path.parse(file.name).name + '.pvt/' : ''
    const entry = prefix + file.name
    entries.push(entry)
    assert.deepEqual(Buffer.from(zip[entry]), await readFile(file.path))
    if (file.pvt && file.role === 'motion') {
      const plist = prefix + 'metadata.plist'
      entries.push(plist)
      const xml = Buffer.from(zip[plist]).toString('utf8')
      assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/)
      assert.match(
        xml,
        /<plist version="1\.0"><dict><key>PFVideoComplementMetadataVersionKey<\/key><string>1<\/string><\/dict><\/plist>$/,
      )
    }
  }
  // An ordinary JPEG next to the packages enables the Files save action.
  // It must not become another asset, alter a pair or land inside a .pvt.
  assert.deepEqual(Object.keys(zip), [...entries, '保存说明.jpg'])
  const guide = Buffer.from(zip['保存说明.jpg'])
  assert.equal((await sharp(guide).metadata()).format, 'jpeg')
  assert.deepEqual(
    guide,
    await readFile(new URL('../../server/downloader/media/live-photo-guide.jpg', import.meta.url)),
  )
  assert.doesNotMatch(job.archive.name, /\.pvt\.zip$/i)
  assert.equal(job.files.length, job.outputs.length)
  if (job.attachment) assert.equal(job.attachment.name, job.archive.name)
  return entries
}

test('PVT ZIP uses a safe, bounded common name, separate from the flat paired ZIP', async (t) => {
  const { jobs } = fixture(t)
  const media = session(live(5))
  media.result.title = '../..\\:\n' + '海边👨‍👩‍👧‍👦'.repeat(40)
  for (const delivery of ['album', 'preview', 'parts'])
    assert.throws(() => jobs.create(media, [5], delivery, pvt))
  const flat = jobs.create(media, [5], 'stream', pair)
  const created = jobs.create(media, [5], 'file', pvt)
  assert.notEqual(flat.id, created.id)
  assert.equal(created.id, jobs.create(media, [5], 'stream', pvt).id)
  const job = await settled(jobs, created)
  assert.equal(job.status, 'done', job.error)
  assert.equal(job.outputs.length, 2)
  assert.equal(job.files.length, 2)
  assert.ok(jobs.public(job).files.every((file) => file.paired && file.pvt && !('pairId' in file)))
  await checkPair(job.files, 5)
  const name = path.parse(job.files[0].name).name
  assert.equal(job.archive.name, name + '.zip')
  const entries = await checkPvtArchive(job)
  assert.deepEqual(
    entries,
    [name + '.jpg', name + '.mov', 'metadata.plist'].map((file) => name + '.pvt/' + file),
  )
  for (const entry of [job.archive.name, ...entries]) {
    assert.ok(Buffer.byteLength(entry) < 255)
    assert.doesNotMatch(entry, /(^|\/)\.|[\\:\x00-\x1f\uFFFD]/)
  }
  const legacy = await settled(jobs, flat)
  assert.ok(legacy.files.every((file) => !file.pvt))
  assert.deepEqual(
    Object.keys(unzipSync(await readFile(legacy.archive.path))),
    legacy.files.map((file) => file.name),
  )
})

test('Bilibili mixed posts keep the fourth photo and motion together without using BV streams', async (t) => {
  const { jobs, requests } = fixture(t)
  const media = session(
    ...[1, 2, 3].map((index) => ({ ...still, index, urls: ['still-' + index] })),
    live(4),
  )
  media.result.platform = 'bilibili'
  const video = await settled(jobs, jobs.create(media, [4], 'stream', { liveMode: 'video' }))
  assert.equal(video.status, 'done', video.error)
  assert.equal(video.streamMode, false)
  assert.equal(video.files[0].type, 'video/mp4')
  assert.deepEqual(requests, ['motion-4'])
  const photoOnly = await settled(jobs, jobs.create(media, [4], 'file', { liveMode: 'photo' }))
  assert.equal(photoOnly.status, 'done', photoOnly.error)
  assert.deepEqual(await readFile(photoOnly.files[0].path), photo)
  const mixed = await settled(jobs, jobs.create(media, [4, 2, 3, 1], 'stream', pvt))
  assert.equal(mixed.status, 'done', mixed.error)
  assert.deepEqual(
    mixed.files.map((file) => file.index),
    [1, 2, 3, 4, 4],
  )
  const entries = await checkPvtArchive(mixed)
  assert.ok(entries.slice(0, 3).every((name) => name.endsWith('.webp')))
  assert.ok(entries.slice(3).every((name) => name.includes('_004_实况.pvt/')))
  await checkPair(mixed.files, 4)
})

test('only archives containing Live Photos include a single sibling guide, never an extra job item', async (t) => {
  const { jobs } = fixture(t)
  const media = session(live(1), still, live(3), { ...still, index: 4 })
  const photos = await settled(jobs, jobs.create(media, [1, 3], 'file', pvt))
  assert.equal(photos.status, 'done', photos.error)
  assert.equal((await checkPvtArchive(photos)).length, 6)
  assert.equal(jobs.public(photos).files.length, 4)
  const images = await settled(jobs, jobs.create(media, [2, 4], 'file', pvt))
  assert.equal(images.status, 'done', images.error)
  assert.deepEqual(
    Object.keys(unzipSync(await readFile(images.archive.path))),
    images.files.map((file) => file.name),
  )
})

for (const rebuild of [false, true]) {
  test(`PVT mixed selection preserves the unfinished pair on ${rebuild ? 'full rebuild' : 'missing-only retry'}`, async (t) => {
    const { jobs, requests, failures } = fixture(t)
    const media = session(live(1), still, live(3))
    failures.add(rebuild ? 'photo-3' : 'motion-3')
    const failed = await settled(jobs, jobs.create(media, [3, 2, 1], 'stream', pvt))
    assert.equal(failed.status, 'failed')
    assert.equal(failed.archive, null)
    assert.deepEqual(
      jobs.public(failed).files.map((file) => file.index),
      [1, 1, 2],
    )
    assert.equal(failed.pendingPairs.length, 1)
    const expected = failed.pendingPairs[0].pairId
    const wanted = [...failures]
    failures.clear()
    requests.length = 0
    const restored = await settled(jobs, jobs.retryFailed(failed, { rebuild }))
    assert.equal(restored.status, 'done', restored.error)
    assert.deepEqual(requests, wanted)
    assert.equal(await checkPair(restored.files, 3), expected)
    const entries = await checkPvtArchive(restored)
    assert.equal(entries.length, rebuild ? 7 : 3)
    if (rebuild) {
      assert.equal(restored.archive.name, '合成样本_已选3项.zip')
      assert.equal(entries[3], '合成样本_002.webp')
      assert.deepEqual(await readFile(restored.files[2].path), ordinary)
      assert.ok(!restored.files[2].pvt)
      assert.notEqual(await checkPair(restored.files, 1), expected)
    } else {
      assert.equal(restored.archive.name, '合成样本_003_实况.zip')
    }
  })
}

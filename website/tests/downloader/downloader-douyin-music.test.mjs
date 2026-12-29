import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { before, after } from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { DownloadJobs } from '../../server/downloader/jobs/manager.mjs'
import { saveRemote } from '../../server/downloader/infrastructure/network.mjs'
import { mediaTool } from '../../server/downloader/media/tools.mjs'

const run = promisify(execFile)
const ffmpeg = await mediaTool('ffmpeg')
const ffprobe = await mediaTool('ffprobe')
const source = {}
const musicUrl = 'https://sf3-cdn-tos.douyinstatic.com/song.mp3?signature=private'
const gallery = (clips, music = musicUrl) => ({
  owner: 'test',
  result: {
    title: '作品',
    url: 'https://www.douyin.com/note/123',
    platform: 'douyin',
    kind: 'images',
    douyinMusicUrls: music ? [music] : [],
    assets: clips.map((clip, i) => ({
      index: i + 1,
      type: 'livePhoto',
      urls: [clip],
      photoUrls: ['still'],
    })),
  },
})
let dir
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'caibao-douyin-music-'))
  source.still = await sharp({ create: { width: 96, height: 64, channels: 3, background: 'pink' } })
    .jpeg()
    .toBuffer()
  for (const [name, audio] of [
    ['none', null],
    ['silent', 'anullsrc=r=44100:cl=stereo:d=1'],
    ['voice', 'sine=frequency=330:duration=0.2,adelay=800:all=1'],
  ]) {
    const clip = path.join(dir, name + '.mp4')
    await run(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=96x64:rate=20:duration=1',
      ...(audio ? ['-f', 'lavfi', '-i', audio, '-c:a', 'aac'] : []),
      '-c:v',
      'libx264',
      '-threads:v',
      '1',
      '-movflags',
      '+faststart',
      clip,
    ])
    source[name] = await readFile(clip)
  }
  for (const [format, duration] of [
    ['mp3', 3],
    ['m4a', 0.4],
  ]) {
    const song = path.join(dir, 'music.' + format)
    await run(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=900:duration=' + duration,
      song,
    ])
    source[format] = await readFile(song)
  }
})
after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

function setup(t, getMusic = () => source.mp3, options = {}) {
  const requests = []
  const jobs = new DownloadJobs(
    {},
    {
      logFailure() {},
      images: {
        async download() {
          return { data: source.still, width: 96, height: 64, extension: 'jpg', type: 'image/jpeg' }
        },
      },
      async saveMedia([url], target, opts) {
        requests.push(url)
        const data = url.startsWith('https:') ? await getMusic(url, opts) : source[url]
        opts.onProgress(data.length, data.length)
        await writeFile(target, data, { signal: opts.signal })
      },
      ...options,
    },
  )
  t.after(() => jobs.close())
  const start = (session, delivery = 'file', liveMode = 'video') =>
    jobs.jobs.get(
      jobs.create(
        session,
        session.result.assets.map((a) => a.index),
        delivery,
        { liveMode },
      ).id,
    )
  const complete = async (...args) => {
    const job = start(...args)
    await job.finished
    assert.equal(job.status, 'done', job.error)
    assert.doesNotMatch(JSON.stringify(jobs.public(job)), /signature=|douyinMusicUrls|\.music\b/)
    return job
  }
  return { jobs, requests, start, complete }
}

async function videoHash(clip) {
  return (
    await run(ffmpeg, [
      '-v',
      'error',
      '-i',
      clip,
      '-map',
      '0:v:0',
      '-c',
      'copy',
      '-f',
      'hash',
      '-hash',
      'sha256',
      '-',
    ])
  ).stdout
}

test('silent AAC and missing audio share one soundtrack, trim to motion and copy video packets', async (t) => {
  const { jobs, requests, complete } = setup(t)
  const job = await complete(gallery(['none', 'silent', 'voice']))
  assert.equal(requests.filter((x) => x === musicUrl).length, 1)
  assert.equal(
    job.bytes,
    source.none.length + source.silent.length + source.voice.length + source.mp3.length,
  )
  assert.deepEqual(
    jobs.public(job).files.map((f) => f.douyinAudio),
    ['music', 'music', 'original'],
  )
  assert.equal(job.originalMp4, 1)
  assert.deepEqual(await readFile(job.files[2].path), source.voice)
  for (const [i, name] of ['none', 'silent'].entries()) {
    const file = job.files[i]
    assert.equal(file.hasAudio, true)
    assert.equal(await videoHash(file.path), await videoHash(path.join(dir, name + '.mp4')))
    const { stdout } = await run(ffprobe, [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_name:format=duration',
      '-of',
      'json',
      file.path,
    ])
    const media = JSON.parse(stdout)
    assert.deepEqual(
      media.streams.map((s) => s.codec_name),
      ['h264', 'aac'],
    )
    assert.ok(Math.abs(Number(media.format.duration) - 1) < 0.04)
    const { stderr } = await run(ffmpeg, [
      '-hide_banner',
      '-i',
      file.path,
      '-vn',
      '-af',
      'volumedetect',
      '-f',
      'null',
      '-',
    ])
    assert.ok(Number(stderr.match(/max_volume: (-?[\d.]+)/)?.[1]) > -30)
  }
  assert.deepEqual((await readdir(path.dirname(job.files[0].path))).sort(), [
    '1.mp4',
    '2.mp4',
    '3.mp4',
    'selected.zip',
  ])
})

test('preview and both honor short M4A without truncating video, original audio skips music', async (t) => {
  const { requests, complete } = setup(t, () => source.m4a)
  const original = await complete(gallery(['voice']))
  assert.equal(original.files[0].douyinAudio, 'original')
  assert.deepEqual(requests, ['voice'])
  for (const [delivery, mode] of [
    ['preview', 'video'],
    ['file', 'both'],
  ]) {
    const job = await complete(gallery(['none']), delivery, mode)
    const motion = job.files.at(-1)
    assert.equal(motion.douyinAudio, 'music')
    assert.equal(await videoHash(motion.path), await videoHash(path.join(dir, 'none.mp4')))
    if (mode === 'both') assert.equal(job.files[0].douyinAudio, undefined)
  }
})

test('missing, unavailable, invalid and silent soundtracks preserve source and allow retry', async (t) => {
  let song
  const { requests, complete } = setup(t, () => {
    if (!song) throw new Error(musicUrl)
    return song
  })
  const silent = await complete(gallery(['none', 'silent'], null))
  assert.deepEqual(
    silent.files.map((f) => f.douyinAudio),
    ['silent', 'silent'],
  )
  assert.equal(requests.includes(musicUrl), false)
  const session = gallery(['silent'])
  for (const data of [null, Buffer.from('#EXTM3U\nfile:///invalid\n'), source.silent, source.mp3]) {
    song = data
    const job = await complete(session)
    if (data === source.mp3) assert.equal(job.files[0].douyinAudio, 'music')
    else {
      assert.equal(job.files[0].douyinAudio, 'unavailable')
      assert.deepEqual(await readFile(job.files[0].path), source.silent)
      assert.deepEqual(await readdir(path.dirname(job.files[0].path)), ['1.mp4'])
    }
  }
  assert.equal(requests.filter((x) => x === musicUrl).length, 4)
})

test('static pictures, paired Live Photos, standalone videos and other platforms bypass BGM', async (t) => {
  const { requests, complete } = setup(t)
  const video = gallery(['none'])
  video.result.kind = 'video'
  video.result.assets[0].type = 'video'
  const xhs = gallery(['none'])
  xhs.result.platform = 'xiaohongshu'
  for (const [session, mode] of [
    [gallery(['none']), 'photo'],
    [gallery(['none']), 'pair'],
    [gallery(['none']), 'pvt'],
    [video, 'video'],
    [xhs, 'video'],
  ]) {
    const job = await complete(session, 'file', mode)
    assert.ok(job.files.every((f) => f.douyinAudio === undefined))
  }
  assert.equal(requests.includes(musicUrl), false)
})

test('music honors job byte limits, cancellation and owner isolation', async (t) => {
  const capped = setup(t, () => source.mp3, { maxJobBytes: source.none.length + 1 })
  const failed = capped.start(gallery(['none']))
  await failed.finished
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /大小限制/)
  let begin
  const downloading = new Promise((resolve) => {
    begin = resolve
  })
  const { jobs, start, complete, requests } = setup(t, (_url, { signal }) => {
    if (!begin) return source.mp3
    begin()
    begin = null
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    )
  })
  const job = start(gallery(['none']))
  await downloading
  jobs.cancel(job.id)
  await job.finished
  assert.equal(job.status, 'cancelled')
  assert.deepEqual(job.files, [])
  await complete(gallery(['none']))
  await complete({ ...gallery(['none']), owner: 'other' })
  await complete(gallery(['none'], musicUrl + '-changed'))
  assert.equal(requests.filter((url) => url.startsWith('https:')).length, 4)
})

test('an oversized optional track falls back, but a configured file limit remains fatal', async (t) => {
  const oversized = (url, opts) =>
    saveRemote([url], path.join(dir, 'oversized'), {
      ...opts,
      open: async () => ({
        status: 200,
        headers: { 'content-length': String(17 * 1024 ** 2) },
        stream: { destroy() {} },
      }),
    })
  const fallback = setup(t, oversized)
  const job = await fallback.complete(gallery(['none']))
  assert.equal(job.files[0].douyinAudio, 'unavailable')
  assert.deepEqual(await readFile(job.files[0].path), source.none)
  const limited = setup(t, oversized, { maxFileBytes: 1024 ** 2 })
  const failed = limited.start(gallery(['none']))
  await failed.finished
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /大小限制/)
})

test('streaming and preview requests wait for the same completed MP4 before exposing a file', async (t) => {
  const started = Promise.withResolvers()
  const song = Promise.withResolvers()
  const { jobs, requests, start } = setup(t, () => {
    started.resolve()
    return song.promise
  })
  const session = gallery(['none'])
  const job = start(session, 'preview')
  await started.promise
  const stream = start(session, 'stream')
  const waiting = jobs.waitStream(stream, AbortSignal.timeout(5000))
  let ready = false
  waiting.then(() => {
    ready = true
  })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stream.id, job.id)
    assert.equal(stream.streamMode, false)
    assert.equal(ready, false)
    assert.equal(jobs.public(job).files.length, 0)
    assert.match(jobs.public(job).downloadUrl, /\/stream$/)
  } finally {
    song.resolve(source.mp3)
  }
  await waiting
  assert.equal(job.status, 'done', job.error)
  const result = jobs.public(job)
  assert.equal(result.files[0].douyinAudio, 'music')
  assert.match(result.downloadUrl, /\/download$/)
  assert.equal(start(session, 'album').id, job.id)
  assert.deepEqual(requests, ['none', musicUrl])
})

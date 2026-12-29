import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { unzipSync } from 'fflate'
import sharp from 'sharp'
import { DownloadJobs } from '../../server/downloader/jobs/manager.mjs'
import { compatibleImage, MediaImages } from '../../server/downloader/media/images.mjs'
import { mediaTool } from '../../server/downloader/media/tools.mjs'

const delays = [60, 210, 370, 540]
const motion = 'https://p11-sign.douyinpic.com/a.jpeg'
const still = 'https://p11-sign.douyinpic.com/b.webp'

async function animation(format, delay = delays) {
  const width = 55,
    height = 63,
    size = width * height * 4
  const pixels = Buffer.alloc(size * delay.length)
  for (const [index] of delay.entries())
    pixels.fill(
      Buffer.from([255, 20 * index, 80, index ? 255 : 0]),
      index * size,
      (index + 1) * size,
    )
  return sharp(pixels, {
    raw: { width, height: height * delay.length, channels: 4, pageHeight: height },
  })
    [format]({ loop: 3, delay })
    .toBuffer()
}

function localImages(t, sources) {
  let requests = 0
  const images = new MediaImages({
    open: async (url) => {
      requests++
      const data = sources.get(url)
      // Simulate an image CDN where neither the suffix nor MIME is authoritative.
      return {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
        stream: Readable.from([data]),
      }
    },
  })
  t.after(() => images.close())
  return { images, requests: () => requests }
}

test('preserves GIF and animated WebP bytes, sharing one fetch across preview and different outputs', async (t) => {
  for (const format of ['gif', 'webp']) {
    const data = await animation(format)
    const { images, requests } = localImages(t, new Map([[motion, data]]))
    const [auto, original, preview, gif] = await Promise.all([
      images.download([motion]),
      images.download([motion], { imageFormat: 'original' }),
      images.preview(motion, { size: 'full' }),
      images.download([motion], { imageFormat: 'gif' }),
    ])
    assert.equal(requests(), 1)
    for (const item of [auto, original, preview]) {
      assert.deepEqual(item.data, data)
      assert.equal(item.type, 'image/' + format)
      assert.equal(item.animated, true)
      assert.equal(item.duration, 1.18)
      assert.deepEqual([item.width, item.height], [55, 63])
    }
    assert.equal(gif.type, 'image/gif')
    if (format === 'gif') assert.deepEqual(gif.data, data)
    const metadata = await sharp(gif.data).metadata()
    assert.equal(metadata.pages, 4)
    assert.equal(metadata.loop, 3)
    assert.equal(metadata.hasAlpha, true)
    assert.deepEqual(metadata.delay, delays)
  }
})

test('GIF conversion rounds the running clock instead of accumulating frame drift', async () => {
  const original = await animation('webp', [33, 33, 33, 33])
  const gif = await compatibleImage(original, { imageFormat: 'gif' })
  assert.deepEqual((await sharp(gif.data).metadata()).delay, [30, 40, 30, 30])
  assert.equal(gif.duration, 0.13)
})

test('original keeps static WebP; animation export modes leave stills on the JPEG/PNG path', async (t) => {
  const data = await sharp({ create: { width: 9, height: 8, channels: 3, background: 'blue' } })
    .webp()
    .toBuffer()
  const { images, requests } = localImages(t, new Map([[still, data]]))
  const original = await images.download([still], { imageFormat: 'original' })
  assert.deepEqual(original.data, data)
  assert.equal(original.type, 'image/webp')
  for (const imageFormat of ['gif', 'mp4', 'auto']) {
    const jpeg = await images.download([still], { imageFormat })
    assert.equal(jpeg.type, 'image/jpeg')
    assert.equal((await sharp(jpeg.data).metadata()).format, 'jpeg')
  }
  assert.equal(requests(), 1)
})

test('mixed gallery ZIP has one H.264 frame per input frame, accurate timing, white transparency and a still JPEG', async (t) => {
  const photo = await sharp({ create: { width: 12, height: 8, channels: 3, background: 'red' } })
    .jpeg()
    .toBuffer()
  for (const format of ['webp', 'gif']) {
    const { images } = localImages(
      t,
      new Map([
        [motion, await animation(format)],
        [still, photo],
      ]),
    )
    const jobs = new DownloadJobs({}, { images })
    t.after(() => jobs.close())
    const assets = [motion, still].map((url, i) => ({ index: i + 1, type: 'image', urls: [url] }))
    const session = {
      owner: 'test',
      result: { kind: 'images', platform: 'douyin', title: '图集', assets },
    }
    const job = jobs.jobs.get(jobs.create(session, [1, 2], 'file', { imageFormat: 'mp4' }).id)
    await job.finished
    assert.equal(job.status, 'done', job.error)
    const [clip, jpeg] = job.files
    const zip = unzipSync(await readFile(job.archive.path))
    assert.equal(clip.type, 'video/mp4')
    assert.match(clip.name, /\.mp4$/)
    assert.equal(clip.hasAudio, false)
    assert.equal(clip.duration, 1.18)
    assert.deepEqual(Buffer.from(zip[clip.name]), await readFile(clip.path))
    assert.deepEqual(Buffer.from(zip[jpeg.name]), photo)
    const probe = JSON.parse(
      execFileSync(await mediaTool('ffprobe'), [
        '-v',
        'error',
        '-of',
        'json',
        '-show_entries',
        'frame=pts_time:stream=codec_name,width,height,duration',
        clip.path,
      ]),
    )
    assert.equal(probe.streams.length, 1)
    const [stream] = probe.streams
    assert.equal(stream.codec_name, 'h264')
    assert.deepEqual([stream.width, stream.height], [56, 64])
    assert.equal(Number(stream.duration), 1.18)
    assert.deepEqual(
      probe.frames.map((frame) => Number(frame.pts_time)),
      [0, 0.06, 0.27, 0.64],
    )
    const first = execFileSync(await mediaTool('ffmpeg'), [
      '-v',
      'error',
      '-i',
      clip.path,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ])
    assert.ok(first.subarray(0, 3).every((channel) => channel >= 250))
  }
})

test('rejects mislabeled active content and overlong encodes but still allows the animation original', async (t) => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>')
  const { images } = localImages(t, new Map([[still, svg]]))
  await assert.rejects(images.download([still], { imageFormat: 'original' }), /图片类型/)
  await assert.rejects(images.preview(still, { size: 'full' }), /图片类型/)
  await assert.rejects(images.download([still], { imageFormat: 'exe' }), /图片格式/)
  const data = await animation('webp', [60000, 60000, 60000, 60000])
  assert.deepEqual((await compatibleImage(data)).data, data)
  for (const imageFormat of ['gif', 'mp4'])
    await assert.rejects(compatibleImage(data, { imageFormat }), { code: 'DOWNLOAD_TOO_LARGE' })
})

test('cleans temporary frames on both in-flight cancellation and encoder failure', async () => {
  const data = await animation('webp')
  const dir = await mkdtemp(join(tmpdir(), 'animation-cleanup-test-'))
  const saved = {
    DOWNLOADER_TEMP_DIR: process.env.DOWNLOADER_TEMP_DIR,
    FFMPEG_PATH: process.env.FFMPEG_PATH,
  }
  try {
    process.env.DOWNLOADER_TEMP_DIR = dir
    const controller = new AbortController()
    const cancelAtSpawn = ({ process }) => process.once('spawn', () => controller.abort())
    subscribe('child_process', cancelAtSpawn)
    try {
      await assert.rejects(
        compatibleImage(data, { imageFormat: 'mp4', signal: controller.signal }),
        { name: 'AbortError' },
      )
    } finally {
      unsubscribe('child_process', cancelAtSpawn)
    }
    assert.deepEqual(await readdir(dir), [])
    process.env.FFMPEG_PATH = dir
    await assert.rejects(compatibleImage(data, { imageFormat: 'mp4' }), /动图转码失败/)
    assert.deepEqual(await readdir(dir), [])
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    await rm(dir, { recursive: true, force: true })
  }
})

test('a single overlong animation can be kept as an original when rebuilding the full ZIP', async (t) => {
  const long = await animation('webp', [60000, 60000, 60000, 60000])
  const jpeg = await sharp({ create: { width: 18, height: 36, channels: 3, background: 'green' } })
    .jpeg()
    .toBuffer()
  const { images, requests } = localImages(
    t,
    new Map([
      [motion, long],
      [still, jpeg],
    ]),
  )
  const jobs = new DownloadJobs({}, { images, logFailure() {} })
  t.after(() => jobs.close())
  const assets = [motion, still].map((url, i) => ({ index: i + 1, type: 'image', urls: [url] }))
  const session = {
    owner: 'test',
    result: { kind: 'images', platform: 'douyin', title: '长动图', assets },
  }
  const job = jobs.jobs.get(jobs.create(session, [1, 2], 'stream', { imageFormat: 'mp4' }).id)
  await job.finished
  assert.equal(job.status, 'failed')
  assert.deepEqual(jobs.public(job).animationLimits, [1])
  assert.equal(job.files[0].type, 'image/jpeg')
  const next = jobs.jobs.get(jobs.retryFailed(job, { rebuild: true, keepAnimations: true }).id)
  await next.finished
  assert.equal(next.status, 'done', next.error)
  const zip = unzipSync(await readFile(next.archive.path))
  assert.equal(Object.keys(zip).length, 2)
  assert.deepEqual(Buffer.from(zip[next.files[0].name]), long)
  assert.deepEqual(Buffer.from(zip[next.files[1].name]), jpeg)
  assert.equal(requests(), 2)
})

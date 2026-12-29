import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { diskSpaceError } from '../infrastructure/limits.mjs'
import { runMedia } from './process.mjs'
import { mediaTool } from './tools.mjs'

// The input byte limit alone cannot bound the cost of a small, highly compressed
// animation. Only apply the decoded-frame budget when actually transcoding.
const maxPixels = 48_000_000
const batchPixels = 12_000_000
const maxOutputBytes = 40 * 1024 ** 2

function tooLarge() {
  return Object.assign(new Error('动图过大或过长，无法转码，请选择保存原图。'), {
    code: 'DOWNLOAD_TOO_LARGE',
    animationLimit: true,
  })
}

export function animationDuration(delays) {
  return delays.reduce((sum, ms) => sum + ms, 0) / 1000
}

// An expression built solely from validated integer offsets. A balanced tree
// keeps the depth bounded even for several hundred variable-duration frames.
function timestamps(offsets, from = 0, to = offsets.length) {
  if (to === from + 1) return offsets[from]
  const mid = Math.floor((from + to) / 2)
  return `if(lt(N,${mid}),${timestamps(offsets, from, mid)},${timestamps(offsets, mid, to)})`
}

async function encodeVideo(input, { width, height, pages }, delays, target, signal) {
  // Some server FFmpeg builds cannot read animated WebP. Decode and composite
  // in bounded batches, passing only plain RGB pixels to the external process.
  const source = join(dirname(target), 'frames.rgb')
  const batch = Math.floor(batchPixels / (width * height))
  for (let page = 0; page < pages; page += batch) {
    signal.throwIfAborted()
    const count = Math.min(batch, pages - page)
    const data = await sharp(input, {
      page,
      pages: count,
      limitInputPixels: batchPixels,
      failOn: 'error',
    })
      .timeout({ seconds: 15 })
      .flatten({ background: '#fff' })
      .removeAlpha()
      .raw()
      .toBuffer()
    if (data.length !== width * height * count * 3) throw new Error('动图帧不完整。')
    await appendFile(source, data, { signal })
  }
  let elapsed = 0
  const offsets = delays.map((ms) => {
    const start = elapsed
    elapsed += ms
    return start
  })
  // VFR preserves each frame exactly once. The demuxer's rate supplies the
  // last frame duration, for which there is no next timestamp. Disable B-frames
  // so the MP4 muxer sees monotonic decode times. Pad odd sizes for 4:2:0.
  await runMedia(
    await mediaTool('ffmpeg'),
    [
      '-v',
      'error',
      '-nostdin',
      '-protocol_whitelist',
      'file',
      '-f',
      'rawvideo',
      '-pixel_format',
      'rgb24',
      '-video_size',
      `${width}x${height}`,
      '-framerate',
      `1000/${delays.at(-1)}`,
      '-i',
      source,
      '-filter_threads',
      '1',
      '-vf',
      `settb=1/1000,setpts='${timestamps(offsets)}',pad=ceil(iw/2)*2:ceil(ih/2)*2:color=white`,
      '-enc_time_base',
      '1:1000',
      '-fps_mode',
      'passthrough',
      '-c:v',
      'libx264',
      '-tune',
      'zerolatency',
      '-crf',
      '18',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-threads',
      '1',
      '-movflags',
      '+faststart',
      '-fs',
      String(maxOutputBytes + 1),
      '-an',
      target,
    ],
    signal,
    { rejectStderr: true },
  )
}

export async function convertAnimation(input, metadata, format, active) {
  const { width, height, pages, loop, delay } = metadata
  if (
    pages > 360 ||
    width > 4096 ||
    height > 4096 ||
    width * height > batchPixels ||
    width * height * pages > maxPixels
  )
    throw tooLarge()
  if (delay?.length !== pages || !delay.every((ms) => Number.isSafeInteger(ms) && ms >= 0))
    throw new Error('动图帧时间无效，请选择保存原图。')
  const deadline = AbortSignal.timeout(60_000)
  const signal = active ? AbortSignal.any([active, deadline]) : deadline
  signal.throwIfAborted()
  // A zero interval cannot have a distinct MP4 timestamp. GIF only stores
  // centiseconds, so round the running clock to prevent cumulative drift.
  let elapsed = 0,
    emitted = 0
  const delays = delay.map((ms) => {
    if (format === 'mp4') return ms || 10
    elapsed += ms
    const duration = Math.max(10, Math.round(elapsed / 10) * 10 - emitted)
    if (duration > 65535) throw tooLarge()
    emitted += duration
    return duration
  })
  const duration = animationDuration(delays)
  if (duration > 180) throw tooLarge()
  const video = format === 'mp4'
  const extension = video ? 'mp4' : 'gif'
  let dir
  try {
    // The server also removes stale caibao-downloader-* directories on startup.
    dir = await mkdtemp(
      join(process.env.DOWNLOADER_TEMP_DIR || tmpdir(), 'caibao-downloader-animation-'),
    )
    const target = join(dir, `animation.${extension}`)
    signal.throwIfAborted()
    if (video) await encodeVideo(input, metadata, delays, target, signal)
    else
      await sharp(input, { animated: true, limitInputPixels: maxPixels, failOn: 'error' })
        .timeout({ seconds: 30 })
        .gif({ loop, delay: delays, keepDuplicateFrames: true })
        .toFile(target)
    if ((await stat(target)).size > maxOutputBytes) throw tooLarge()
    const data = await readFile(target, { signal })
    signal.throwIfAborted()
    return {
      data,
      type: video ? 'video/mp4' : 'image/gif',
      extension,
      width: video ? width + (width % 2) : width,
      height: video ? height + (height % 2) : height,
      animated: true,
      duration,
      ...(video ? { hasAudio: false } : {}),
    }
  } catch (error) {
    active?.throwIfAborted()
    if (error.code === 'DOWNLOAD_TOO_LARGE') throw error
    if (['ENOSPC', 'EDQUOT'].includes(error.code)) throw diskSpaceError()
    throw new Error('动图转码失败，请选择保存原图或稍后重试。', { cause: error })
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}

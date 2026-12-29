import { rename, rm } from 'node:fs/promises'
import { mediaTool } from './tools.mjs'
import { runMedia } from './process.mjs'

// Both inputs are files already downloaded by the server. Don't let a playlist
// or an external data reference turn a soundtrack into another fetch.
const fileInput = ['-protocol_whitelist', 'file', '-threads', '1']
const movieInput = [...fileInput, '-f', 'mov']
const options = ['-hide_banner', '-v', 'error', '-nostdin', '-xerror', '-filter_threads', '1']

async function ffmpeg(args, signal) {
  return runMedia(
    await mediaTool('ffmpeg'),
    [...options, ...args],
    AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    { rejectStderr: true },
  )
}

// A Live Photo may have a full-length AAC track made entirely of zero samples.
// Check the entire clip, including quiet intros. Never replace a faint sound
// or a track that we couldn't decode with confidence.
export async function hasSound(clip, signal) {
  const peaks = await ffmpeg(
    [
      ...movieInput,
      '-i',
      clip,
      '-map',
      '0:a:0',
      '-vn',
      '-af',
      'asetnsamples=n=16384:p=0,' +
        'astats=metadata=1:measure_perchannel=none:measure_overall=Peak_level,' +
        'ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-',
      '-f',
      'null',
      '-',
    ],
    signal,
  )
  const readings = [...peaks.matchAll(/lavfi\.astats\.Overall\.Peak_level=(\S+)/g)]
  if (readings.some(([, value]) => Number.isFinite(Number(value)))) return true
  if (!readings.length || peaks.length >= 100000 || readings.some(([, value]) => value !== '-inf'))
    throw new Error('无法确认实况原声。')
  return false
}

export async function addDouyinMusic(clip, music, duration, signal) {
  const temp = clip + '.music.mp4'
  try {
    // Trim only the music input. Even a short soundtrack must leave the
    // original video packets and full motion duration intact.
    await ffmpeg(
      [
        ...movieInput,
        '-i',
        clip,
        ...fileInput,
        '-format_whitelist',
        'mp3,aac,mov,mp4,m4a,3gp,3g2,mj2',
        '-t',
        String(duration),
        '-i',
        music,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-map_metadata',
        '-1',
        '-map_chapters',
        '-1',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-ac',
        '2',
        '-b:a',
        '160k',
        '-movflags',
        '+faststart',
        temp,
      ],
      signal,
    )
    if (!(await hasSound(temp, signal))) throw new Error('作品配乐无声。')
    signal.throwIfAborted()
    await rename(temp, clip)
  } finally {
    await rm(temp, { force: true })
  }
}

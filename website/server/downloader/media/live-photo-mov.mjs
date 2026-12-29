import { randomUUID } from 'node:crypto'
import { open, rename, rm, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { runMedia } from './process.mjs'
import { mediaTool } from './tools.mjs'

// A 60000 Hz movie clock represents both 30/60 fps and 30000/1001 fps exactly.
const timescale = 60000
const maxBytes = 128 * 1024 ** 2
const maxPixels = 8_300_000
const maxSeconds = 15
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const one = 1 << 16 // 1.0 in QuickTime's 16.16 fixed point format
const invalid = () => new Error('未能读取实况视频的时间信息，请改用动态视频下载。')
const localInput = [
  '-v',
  'error',
  '-protocol_whitelist',
  'file',
  '-max_alloc',
  '67108864',
  '-f',
  'mov',
]

function tooLarge() {
  return Object.assign(new Error('实况视频过大或过长，请改用动态视频下载。'), {
    code: 'DOWNLOAD_TOO_LARGE',
  })
}

function words(...values) {
  const data = Buffer.alloc(values.length * 4)
  values.forEach((value, i) => data.writeUInt32BE(value, i * 4))
  return data
}

function atom(type, ...fields) {
  const data = Buffer.concat(
    fields.map((field) => (typeof field === 'string' ? Buffer.from(field) : field)),
  )
  const fourcc = typeof type === 'number' ? words(type) : Buffer.from(type)
  return Buffer.concat([words(data.length + 8), fourcc, data])
}

// QuickTime movie metadata lives directly under moov. The numeric key in
// ilst is a 1-based index into keys. The data atom contains a UTF-8 string.
function identifierMetadata(identifier) {
  return atom(
    'meta',
    atom('hdlr', words(0, 0), 'mdta', words(0, 0, 0), Buffer.alloc(2)),
    atom('keys', words(0, 1), atom('mdta', 'com.apple.quicktime.content.identifier')),
    atom('ilst', atom(1, atom('data', words(1, 0), identifier))),
  )
}

// Apple's timed metadata sample description is distinct from movie-level
// metadata. The boxed sample contains Int8(0), not a timestamp. The empty
// edit before it puts that one frame at the still's movie presentation time.
const sample = atom(1, Buffer.from([0]))
function stillTrack(id, start, duration, offset) {
  const key = atom(
    1,
    atom('keyd', 'mdta', 'com.apple.quicktime.still-image-time'),
    atom('dtyp', words(0, 65)),
  )
  const description = atom('mebx', words(0, 1), atom('keys', key))
  const table = atom(
    'stbl',
    atom('stsd', words(0, 1), description),
    atom('stts', words(0, 1, 1, duration)),
    atom('stsc', words(0, 1, 1, 1, 1)),
    atom('stsz', words(0, sample.length, 1)),
    atom('stco', words(0, 1, offset)),
  )
  const info = atom(
    'minf',
    atom('gmhd', atom('gmin', words(0, 0x408000, 0x80008000, 0))),
    atom('hdlr', words(0), 'dhlr', 'alis', 'appl', words(0, 0), Buffer.from([0])),
    atom('dinf', atom('dref', words(0, 1), atom('alis', words(1)))),
    table,
  )
  const media = atom(
    'mdia',
    atom('mdhd', words(0, 0, 0, timescale, duration, 0x55c40000)),
    atom('hdlr', words(0), 'mhlr', 'meta', 'appl', words(1, 0), Buffer.from([0])),
    info,
  )
  const edit = start ? words(0, 2, start, 0xffffffff, one) : words(0, 1)
  const matrix = words(one, 0, 0, 0, one, 0, 0, 0, 0x40000000)
  return atom(
    'trak',
    atom('tkhd', words(15, 0, 0, id, 0, start + duration, 0, 0, 0, 0), matrix, words(0, 0)),
    atom('edts', atom('elst', edit, words(duration, 0, one))),
    media,
  )
}

// Inspect only headers of our non-fragmented FFmpeg output. Requiring a
// trailing moov lets us extend it without buffering or shifting media bytes.
async function movieHeader(file, size) {
  const header = Buffer.alloc(116) // moov header + version 0 mvhd
  let position = 0
  for (let i = 0; i < 16 && position + header.length <= size; i++) {
    const { bytesRead } = await file.read(header, 0, header.length, position)
    if (bytesRead !== header.length) break
    let length = header.readUInt32BE(0)
    if (header.toString('ascii', 4, 8) === 'moov') {
      if (
        position + length !== size ||
        header.readUInt32BE(8) !== 108 ||
        header.toString('ascii', 12, 16) !== 'mvhd' ||
        header[16] !== 0 ||
        header.readUInt32BE(28) !== timescale
      )
        break
      const movieDuration = header.readUInt32BE(32)
      if (movieDuration > timescale * maxSeconds) throw tooLarge()
      return { position, length, id: header.readUInt32BE(112), movieDuration }
    }
    if (length === 1) length = Number(header.readBigUInt64BE(8))
    if (length < 8 || length > size - position) break
    position += length
  }
  throw invalid()
}

async function addMetadata(path, identifier, { start, duration }, signal) {
  const file = await open(path, 'r+')
  try {
    const { size } = await file.stat()
    const { position, length, id, movieDuration } = await movieHeader(file, size)
    if (start >= movieDuration) throw invalid()
    duration = Math.min(duration, movieDuration - start)
    const meta = identifierMetadata(identifier)
    const trackSize = stillTrack(id, start, duration, 0).length
    const offset = size + trackSize + meta.length + 8
    if (offset + sample.length > maxBytes) throw tooLarge()
    const track = stillTrack(id, start, duration, offset)
    signal?.throwIfAborted()
    // A second mdat holds just the boxed sample. Leave all original chunk
    // offsets untouched and advance mvhd.nextTrackID past our new track.
    for (const [at, bytes] of [
      [size, Buffer.concat([track, meta, atom('mdat', sample)])],
      [position, words(length + track.length + meta.length)],
      [position + 112, words(id + 1)],
    ]) {
      const { bytesWritten } = await file.write(bytes, 0, bytes.length, at)
      if (bytesWritten !== bytes.length) throw invalid()
    }
  } finally {
    await file.close()
  }
}

async function marker(path, seconds, signal) {
  const middle = seconds / 2
  // Read packet timestamps around the midpoint, not decoded frames. Seeking
  // starts at a keyframe and the bounded list may be in decode order (B-frames).
  const rows = await runMedia(
    await mediaTool('ffprobe'),
    [
      ...localInput,
      '-select_streams',
      'V:0',
      '-read_intervals',
      `${middle.toFixed(6)}%+#2048`,
      '-show_entries',
      'packet=pts_time,duration_time',
      '-of',
      'csv=p=0',
      path,
    ],
    signal,
  )
  let best = Infinity,
    frame
  for (const row of rows.trim().split('\n')) {
    const [pts, duration] = row.split(',').map(Number)
    const distance = Math.abs(pts - middle)
    if (row && pts >= 0 && distance < best) {
      best = distance
      frame = {
        start: Math.round(pts * timescale),
        duration: Math.max(1, Math.round((duration || 1 / 30) * timescale)),
      }
    }
  }
  if (!frame) throw invalid()
  return frame
}

// Returns the still's presentation time in seconds for matching JPEG extraction.
export async function pairedMovie(inputMp4Path, outputMovPath, identifier, active) {
  const deadline = AbortSignal.timeout(60_000)
  const signal = active ? AbortSignal.any([active, deadline]) : deadline
  signal?.throwIfAborted()
  const input = resolve(inputMp4Path)
  const output = resolve(outputMovPath)
  if (input === output || typeof identifier !== 'string' || !uuid.test(identifier))
    throw new Error('实况视频的路径或配对标识无效。')
  if ((await stat(input)).size > maxBytes) throw tooLarge()
  const raw = await runMedia(
    await mediaTool('ffprobe'),
    [
      ...localInput,
      '-show_entries',
      'stream=codec_type,codec_name,width,height,duration:stream_disposition=attached_pic:format=duration',
      '-of',
      'json',
      input,
    ],
    signal,
  )
  const { streams, format } = JSON.parse(raw)
  const video = streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = streams?.find((s) => s.codec_type === 'audio')
  const seconds = Number(video?.duration || format?.duration)
  if (!(video?.width && video.height && seconds > 0)) throw invalid()
  if (
    video.width * video.height > maxPixels ||
    seconds > maxSeconds ||
    Number(format?.duration) > maxSeconds
  )
    throw tooLarge()
  const passthrough = ['h264', 'hevc'].includes(video.codec_name)
  const temp = `${output}.${randomUUID()}.part`
  try {
    await runMedia(
      await mediaTool('ffmpeg'),
      [
        ...localInput,
        '-nostdin',
        '-n',
        '-threads',
        '2',
        '-i',
        input,
        '-map',
        '0:V:0',
        '-map',
        '0:a:0?',
        '-map_metadata',
        '-1',
        '-map_chapters',
        '-1',
        ...(passthrough
          ? ['-c:v', 'copy', '-tag:v', video.codec_name === 'hevc' ? 'hvc1' : 'avc1']
          : [
              '-c:v',
              'libx264',
              '-threads:v',
              '2',
              '-filter_threads',
              '1',
              '-tune',
              'zerolatency',
              '-preset',
              'veryfast',
              '-crf',
              '18',
              '-vf',
              'pad=ceil(iw/2)*2:ceil(ih/2)*2',
              '-pix_fmt',
              'yuv420p',
            ]),
        '-c:a',
        !audio || audio.codec_name === 'aac' ? 'copy' : 'aac',
        '-movie_timescale',
        String(timescale),
        '-fflags',
        '+bitexact',
        '-fs',
        String(maxBytes),
        '-f',
        'mov',
        temp,
      ],
      signal,
      { progress: true, rejectStderr: true },
    )
    const frame = await marker(temp, seconds, signal)
    await addMetadata(temp, identifier, frame, signal)
    signal?.throwIfAborted()
    await rename(temp, output)
    return frame.start / timescale
  } finally {
    await rm(temp, { force: true })
  }
}

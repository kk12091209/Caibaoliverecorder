import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pairedMovie } from '../../server/downloader/media/live-photo-mov.mjs'
import { runMedia } from '../../server/downloader/media/process.mjs'
import { mediaTool } from '../../server/downloader/media/tools.mjs'

const identifier = randomUUID().toUpperCase()
const idKey = 'com.apple.quicktime.content.identifier'
const timeKey = 'com.apple.quicktime.still-image-time'

async function fixture(t, source, options) {
  const dir = await mkdtemp(join(tmpdir(), 'caibao-mov-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const input = join(dir, 'input.mp4')
  const output = join(dir, 'pair.mov')
  await runMedia(await mediaTool('ffmpeg'), [
    '-v',
    'error',
    '-nostdin',
    '-f',
    'lavfi',
    '-i',
    source,
    ...options,
    input,
  ])
  return { dir, input, output }
}

async function probe(file, entries, options = []) {
  const result = await runMedia(await mediaTool('ffprobe'), [
    '-v',
    'error',
    ...options,
    '-show_entries',
    entries,
    '-of',
    'json',
    file,
  ])
  return JSON.parse(result)
}

async function packetHashes(file, track) {
  const { packets } = await probe(file, 'packet=data_hash', [
    '-select_streams',
    track,
    '-show_data_hash',
    'sha256',
  ])
  return packets.map((p) => p.data_hash)
}

async function checkMarker(output, time) {
  const { streams, format } = await probe(
    output,
    `stream=codec_name,codec_type,codec_tag_string:stream_side_data=rotation:format_tags=major_brand,${idKey}`,
  )
  assert.equal(format.tags.major_brand, 'qt  ')
  assert.equal(format.tags[idKey], identifier)
  assert.equal(streams.find((s) => s.codec_type === 'data')?.codec_tag_string, 'mebx')
  const { packets } = await probe(output, 'packet=pts_time,duration_time,size,pos', [
    '-select_streams',
    'd',
  ])
  assert.equal(packets.length, 1)
  const [packet] = packets
  assert.ok(Math.abs(Number(packet.pts_time) - time) < 1e-6)
  assert.ok(Number(packet.duration_time) > 0)
  const data = await readFile(output)
  const key = data.indexOf(timeKey)
  assert.ok(key > 0)
  assert.equal(data.toString('ascii', key - 8, key), 'keydmdta')
  assert.equal(data.toString('ascii', key + timeKey.length + 4, key + timeKey.length + 8), 'dtyp')
  assert.equal(data.readUInt32BE(key + timeKey.length + 12), 65) // signed Int8
  assert.equal(Number(packet.size), 9)
  const at = Number(packet.pos)
  assert.deepEqual(data.subarray(at, at + 9), Buffer.from([0, 0, 0, 9, 0, 0, 0, 1, 0]))
  return streams
}

test('paired MOV keeps the H.264 and AAC packets and display rotation, with a timed still on a real frame', async (t) => {
  const { input, output } = await fixture(t, 'testsrc2=s=160x96:r=30000/1001:d=1', [
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
  ])
  // FFmpeg changed the CLI option for rotation. Supply a 90° matrix directly
  // in our fixture's first (video) version-0 track header on all versions.
  const bytes = await readFile(input)
  const tkhd = bytes.indexOf('tkhd')
  assert.ok(tkhd > 0 && bytes[tkhd + 4] === 0)
  const matrix = tkhd + 44
  bytes.writeInt32BE(0, matrix)
  bytes.writeInt32BE(-65536, matrix + 4)
  bytes.writeInt32BE(65536, matrix + 12)
  bytes.writeInt32BE(0, matrix + 16)
  await writeFile(input, bytes)

  const time = await pairedMovie(input, output, identifier)
  assert.equal(time, 0.5005)
  const streams = await checkMarker(output, time)
  assert.equal(streams[0].side_data_list[0].rotation, 90)
  assert.equal(streams[1].codec_name, 'aac')
  for (const track of ['v', 'a']) {
    const original = await packetHashes(input, track)
    assert.ok(original.length > 1 && original[0])
    assert.deepEqual(await packetHashes(output, track), original)
  }
  assert.deepEqual(await readFile(input), bytes)
})

test('silent video using a legacy codec is encoded as H.264 without adding an audio track', async (t) => {
  const { input, output } = await fixture(t, 'testsrc2=s=128x96:r=12:d=1', ['-c:v', 'mpeg4'])
  const time = await pairedMovie(input, output, identifier)
  assert.equal(time, 0.5)
  const streams = await checkMarker(output, time)
  assert.equal(streams[0].codec_name, 'h264')
  assert.ok(!streams.some((stream) => stream.codec_type === 'audio'))
})

test('variable-rate footage uses the closest real presentation timestamp to the midpoint', async (t) => {
  const { input, output } = await fixture(t, 'testsrc2=s=160x96:r=12:d=1', [
    '-vf',
    "select='eq(n,0)+eq(n,3)+eq(n,8)+eq(n,11)'",
    '-fps_mode',
    'passthrough',
    '-c:v',
    'libx264',
    '-bf',
    '0',
  ])
  const time = await pairedMovie(input, output, identifier)
  assert.equal(time, 8 / 12)
  await checkMarker(output, time)
})

test('the only frame in a very short MOV has a valid still marker at zero', async (t) => {
  const { input, output } = await fixture(t, 'color=s=96x96:r=24:d=1', [
    '-frames:v',
    '1',
    '-c:v',
    'libx264',
  ])
  const time = await pairedMovie(input, output, identifier)
  assert.equal(time, 0)
  await checkMarker(output, time)
})

test('paired MOV rejects oversized, overlong, malformed and cancelled input without leaving partial files', async (t) => {
  const { dir, input, output } = await fixture(t, 'color=s=96x96:r=1:d=16', ['-c:v', 'libx264'])
  const convert = () => pairedMovie(input, output, identifier)
  await assert.rejects(pairedMovie(input, output, 'not-a-uuid'), /配对标识/)
  await assert.rejects(pairedMovie(input, input, identifier), /路径/)
  await assert.rejects(pairedMovie(input, output, identifier, AbortSignal.abort()), {
    name: 'AbortError',
  })
  await assert.rejects(convert(), { code: 'DOWNLOAD_TOO_LARGE' })
  await truncate(input, 128 * 1024 ** 2 + 1)
  await assert.rejects(convert(), { code: 'DOWNLOAD_TOO_LARGE' })
  await writeFile(input, 'bad movie')
  await assert.rejects(convert())
  assert.deepEqual(await readdir(dir), ['input.mp4'])
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import sharp from 'sharp'
import { pairedJpeg } from '../../server/downloader/media/live-photo-jpeg.mjs'

// Read tags by following their offsets, not by searching the bytes for a UUID.
function field(buffer, offset, tag, type) {
  const count = buffer.readUInt16BE(offset)
  for (let index = 0; index < count; index++) {
    const entry = offset + 2 + index * 12
    if (buffer.readUInt16BE(entry) !== tag) continue
    assert.equal(buffer.readUInt16BE(entry + 2), type)
    const size = buffer.readUInt32BE(entry + 4)
    const start = buffer.readUInt32BE(entry + 8)
    if (type === 4) return start
    assert.ok(start + size <= buffer.length)
    return buffer.subarray(start, start + size)
  }
  assert.fail(`Missing TIFF tag ${tag.toString(16)}`)
}

function appleIdentifier({ exif, width, height }) {
  assert.equal(exif.subarray(0, 8).toString(), 'Exif\0\0MM')
  const tiff = exif.subarray(6)
  const offset = field(tiff, tiff.readUInt32BE(4), 0x8769, 4)
  assert.equal(field(tiff, offset, 0xa002, 4), width)
  assert.equal(field(tiff, offset, 0xa003, 4), height)
  const maker = field(tiff, offset, 0x927c, 7)
  assert.equal(maker.subarray(0, 14).toString(), 'Apple iOS\0\0\x01MM')
  const id = field(maker, 14, 17, 2)
  assert.equal(id.at(-1), 0)
  return id.subarray(0, -1).toString('ascii')
}

async function sample(format, orientation = 1) {
  const pixels = Buffer.alloc(64 * 32 * 3)
  for (let row = 0; row < 32; row++) {
    const start = row * 64 * 3
    pixels.fill(Buffer.from([255, 0, 0]), start, start + 96)
    pixels.fill(Buffer.from([0, 0, 255]), start + 96, start + 192)
  }
  return sharp(pixels, { raw: { width: 64, height: 32, channels: 3 } })
    .withMetadata({ orientation })
    .withExifMerge({ IFD0: { Artist: 'private-source-marker' } })
    [format]()
    .toBuffer()
}

test('paired photos normalize EXIF rotation and mirroring, strip old metadata and use the exact Apple identifier', async () => {
  for (const [format, orientation, redFirst] of [
    ['jpeg', 1, true],
    ['jpeg', 6, true],
    ['png', 8, false],
    ['webp', 2, false],
  ]) {
    const identifier = randomUUID().toUpperCase()
    const input = await sample(format, orientation)
    assert.ok(input.includes('private-source-marker'))
    const bytes = await pairedJpeg(input, identifier)
    assert.ok(Buffer.isBuffer(bytes))
    assert.ok(!bytes.includes('private-source-marker'))
    const decoded = sharp(bytes)
    const meta = await decoded.metadata()
    assert.equal(meta.format, 'jpeg')
    assert.equal(meta.chromaSubsampling, '4:4:4')
    assert.equal(meta.orientation, 1)
    assert.deepEqual([meta.width, meta.height], orientation >= 5 ? [32, 64] : [64, 32])
    assert.equal(appleIdentifier(meta), identifier)
    const pixels = await decoded.raw().toBuffer()
    assert.ok(pixels[redFirst ? 0 : 2] > 240)
    assert.ok(pixels.at(redFirst ? -1 : -3) > 240)
  }
})

test('transparent stills use white and re-pairing removes the old identifier', async () => {
  const input = await sharp({ create: { width: 25, height: 37, channels: 4, background: '#0000' } })
    .png()
    .toBuffer()
  const oldId = randomUUID(),
    newId = randomUUID()
  const original = await pairedJpeg(input, oldId)
  const updated = await pairedJpeg(original, newId)
  assert.ok(!updated.includes(oldId))
  assert.equal(appleIdentifier(await sharp(updated).metadata()), newId)
  assert.ok((await sharp(updated).raw().toBuffer()).every((value) => value >= 250))
})

test('paired photos reject malformed metadata, unsupported formats, excessive dimensions and cancellation', async () => {
  const input = await sample('jpeg')
  const identifier = randomUUID()
  for (const bad of [null, '', 'a'.repeat(100), identifier + '\0']) {
    await assert.rejects(pairedJpeg(input, bad), /标识/)
  }
  await assert.rejects(pairedJpeg(Buffer.from('broken'), identifier), /照片无法读取/)
  await assert.rejects(pairedJpeg(await sample('gif'), identifier), /照片无法读取/)
  const controller = new AbortController()
  const pending = pairedJpeg(input, identifier, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  // Change the declared dimensions only. Do not allocate a large test bitmap.
  const sof = input.indexOf(Buffer.from([0xff, 0xc0]))
  assert.ok(sof > 0)
  input.writeUInt16BE(8192, sof + 5)
  input.writeUInt16BE(8192, sof + 7)
  await assert.rejects(pairedJpeg(input, identifier), { code: 'DOWNLOAD_TOO_LARGE' })
})

import sharp from 'sharp'

const maxBytes = 40 * 1024 ** 2
const maxPixels = 40_000_000
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const directorySize = (count) => 2 + count * 12 + 4

// Big-endian TIFF directory. The last four bytes are a null next-IFD pointer.
function directory(entries) {
  const bytes = Buffer.alloc(directorySize(entries.length))
  bytes.writeUInt16BE(entries.length)
  entries.forEach(([tag, type, count, value], index) => {
    const offset = 2 + index * 12
    bytes.writeUInt16BE(tag, offset)
    bytes.writeUInt16BE(type, offset + 2)
    bytes.writeUInt32BE(count, offset + 4)
    if (type === 3 && count === 1) bytes.writeUInt16BE(value, offset + 8)
    else bytes.writeUInt32BE(value, offset + 8)
  })
  return bytes
}

function pairingExif(identifier, width, height) {
  // Match ImageIO's MakerApple["17"] layout. Offsets inside the Apple note
  // start at its signature, whereas the enclosing EXIF offsets start at "MM".
  const signature = Buffer.from('Apple iOS\0\0\x01MM', 'ascii')
  const id = Buffer.from(identifier + '\0', 'ascii')
  const maker = Buffer.concat([
    signature,
    directory([[0x0011, 2, id.length, signature.length + directorySize(1)]]),
    id,
  ])
  const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8])
  const exifOffset = tiff.length + directorySize(2)
  const app1 = Buffer.concat([
    Buffer.from('\xff\xe1\0\0Exif\0\0', 'latin1'),
    tiff,
    directory([
      [0x0112, 3, 1, 1], // Already rotated upright.
      [0x8769, 4, 1, exifOffset],
    ]),
    directory([
      [0x927c, 7, maker.length, exifOffset + directorySize(3)],
      [0xa002, 4, 1, width],
      [0xa003, 4, 1, height],
    ]),
    maker,
    Buffer.alloc(maker.length % 2),
  ])
  app1.writeUInt16BE(app1.length - 2, 2)
  return app1
}

function tooLarge() {
  return Object.assign(new Error('实况照片文件或分辨率过大。'), { code: 'DOWNLOAD_TOO_LARGE' })
}

export async function pairedJpeg(inputBuffer, identifier, signal) {
  signal?.throwIfAborted()
  if (typeof identifier !== 'string' || !uuid.test(identifier))
    throw new Error('实况配对标识无效。')
  if (!Buffer.isBuffer(inputBuffer) || !inputBuffer.length) throw new Error('缺少实况照片。')
  if (inputBuffer.length > maxBytes) throw tooLarge()
  try {
    const image = sharp(inputBuffer, {
      limitInputPixels: maxPixels,
      failOn: 'error',
      pages: 1,
    }).timeout({ seconds: 30 })
    const { format } = await image.metadata()
    signal?.throwIfAborted()
    if (!['jpeg', 'png', 'webp'].includes(format)) throw new Error('Unsupported still image')
    // Decode only the cover frame. Rebuild clean EXIF after auto-orientation
    // so stale pairing IDs, GPS and embedded thumbnails cannot survive.
    const { data, info } = await image
      .autoOrient()
      .flatten({ background: '#fff' })
      .toColourspace('srgb')
      .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
      .toBuffer({ resolveWithObject: true })
    signal?.throwIfAborted()
    const exif = pairingExif(identifier, info.width, info.height)
    if (data.length + exif.length > maxBytes) throw tooLarge()
    return Buffer.concat([data.subarray(0, 2), exif, data.subarray(2)])
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'DOWNLOAD_TOO_LARGE' || /exceeds pixel limit/i.test(error.message))
      throw tooLarge()
    throw new Error('实况照片无法读取，请使用 JPG、PNG 或 WebP 图片。', { cause: error })
  }
}

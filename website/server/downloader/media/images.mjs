import sharp from 'sharp'
import { openRemote } from '../infrastructure/network.mjs'
import { ExpiringCache, WorkPool, SharedWork } from '../infrastructure/cache.mjs'
import { animationDuration, convertAnimation } from './animations.mjs'
import { resourceError } from '../infrastructure/limits.mjs'

sharp.concurrency(1)
sharp.cache({ memory: 16, files: 0, items: 32 })
const maxInputBytes = 40 * 1024 ** 2
const inputOptions = { limitInputPixels: 40_000_000, failOn: 'error' }
const imageFormats = new Set(['auto', 'original', 'gif', 'mp4'])
const extensions = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/avif', 'avif'],
  ['image/heic', 'heic'],
  ['image/heif', 'heif'],
  ['image/bmp', 'bmp'],
])

function imageTooLarge() {
  return Object.assign(new Error('图片文件或分辨率过大。'), { code: 'DOWNLOAD_TOO_LARGE' })
}

async function readMetadata(image) {
  const metadata = await image.metadata().catch((error) => {
    if (/exceeds pixel limit/i.test(error.message)) throw imageTooLarge()
    throw error
  })
  if (!extensions.has(metadata.mediaType)) throw new Error('不支持的图片类型。')
  return metadata
}

const rawXhs = /^https:\/\/sns-img-(?:bd|qc)\.xhscdn\.com\/[\w./-]+$/

function sourceKey(urls, imageSource) {
  return imageSource
    ? JSON.stringify(['xhs', imageSource.width, imageSource.height, urls])
    : urls.join('\n')
}

// A CDN can respond with HTTP 200 but send a placeholder or a verification
// page. Check the media before caching so another original can still be tried.
async function verifySource(data, url, source, binary) {
  const decoder = sharp(data, inputOptions).timeout({ seconds: 30 })
  const image = await readMetadata(decoder)
  // An untransformed CDN key is the original source of truth. The note's
  // declared dimensions can differ from that file; other candidates must
  // prove they carry at least the same dimensions, including rotated images.
  if (!binary && rawXhs.test(url)) return image.mediaType
  const { width, height } = image.autoOrient
  if (width < source.width || height < source.height)
    throw new Error('图片来源只返回了缩略图，未取得原图。')
  // A binary response has no declared image type. Decode before caching so
  // a truncated file with a valid header can still fall back to another host.
  if (binary) await decoder.resize(1, 1).toBuffer()
  return image.mediaType
}

export async function compatibleImage(input, { imageFormat = 'auto', signal } = {}) {
  signal?.throwIfAborted()
  if (!imageFormats.has(imageFormat)) throw new Error('不支持的图片格式。')
  if (input.length > maxInputBytes) throw imageTooLarge()
  const image = sharp(input, inputOptions).timeout({ seconds: 30 })
  const metadata = await readMetadata(image)
  signal?.throwIfAborted()
  // Identify originals from their bytes, never the remote filename or MIME
  // header. In particular, do not pass through arbitrary formats like SVG.
  const { mediaType: type, width, height, pages } = metadata
  const extension = extensions.get(type)
  const animated = pages > 1 && (extension === 'webp' || extension === 'gif')
  if (animated && (imageFormat === 'mp4' || (imageFormat === 'gif' && extension !== 'gif')))
    return convertAnimation(input, metadata, imageFormat, signal)
  if (animated || imageFormat === 'original' || ['jpg', 'png', 'gif'].includes(extension))
    return {
      data: input,
      type,
      extension,
      width,
      height,
      ...(animated ? { animated: true, duration: animationDuration(metadata.delay ?? []) } : {}),
    }
  // Still images keep the normal JPEG/PNG compatibility path even in a mixed
  // selection where animations are being exported as video or GIF.
  const output = metadata.hasAlpha
    ? await image.rotate().png({ compressionLevel: 6 }).toBuffer({ resolveWithObject: true })
    : await image
        .rotate()
        .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
        .toBuffer({ resolveWithObject: true })
  signal?.throwIfAborted()
  return {
    data: output.data,
    type: metadata.hasAlpha ? 'image/png' : 'image/jpeg',
    extension: metadata.hasAlpha ? 'png' : 'jpg',
    width: output.info.width,
    height: output.info.height,
  }
}

export class MediaImages {
  constructor({ open = openRemote, maxBytes = 64 * 1024 ** 2 } = {}) {
    this.open = open
    this.cache = new ExpiringCache({ maxBytes, maxEntries: 160, ttl: 600000 })
    this.shared = new SharedWork()
    // Admit the complete fetch-and-convert pipeline before reading its input.
    // Otherwise queued thumbnails retain many full-resolution image buffers.
    this.tasks = new WorkPool(4)
    this.fetches = new WorkPool(4)
    this.conversions = new WorkPool(1)
    this.controller = new AbortController()
  }
  async cached(key, load, signal) {
    const cached = this.cache.get(key)
    if (cached) return cached
    return this.shared.run(
      key,
      async (active) => {
        const value = await load(AbortSignal.any([active, this.controller.signal]))
        active.throwIfAborted()
        return this.cache.set(key, value, value.data.length)
      },
      signal,
    )
  }
  async original(urls, { referer, signal, onProgress, owner, imageSource } = {}) {
    const result = await this.cached(
      'raw:' + sourceKey(urls, imageSource),
      (active) =>
        this.fetches.run(
          async () => {
            // On XHS, a missing first origin could hold up every item for
            // 45 seconds per URL. Limit connection and idle reads separately,
            // retaining a shared ceiling across every alternative.
            const deadline = imageSource && AbortSignal.timeout(45000)
            let last
            for (const url of urls) {
              active.throwIfAborted()
              if (deadline?.aborted) throw new Error('获取原图超时，请稍后重试。')
              try {
                const response = await this.open(url, {
                  headers: { Referer: referer },
                  ...(imageSource && { timeout: 6000 }),
                  signal: AbortSignal.any([active, deadline || AbortSignal.timeout(45000)]),
                })
                const type = response.headers['content-type'] || '',
                  total = Number(response.headers['content-length']) || 0
                const finalUrl = response.url || url
                const binary =
                  type.split(';')[0].trim().toLowerCase() === 'application/octet-stream' &&
                  rawXhs.test(url) &&
                  rawXhs.test(finalUrl) &&
                  [imageSource?.width, imageSource?.height].every(
                    (n) => Number.isSafeInteger(n) && n > 0,
                  )
                if (
                  response.status !== 200 ||
                  (!binary &&
                    !/^image\/(?:jpe?g|png|webp|avif|gif|bmp|heic|heif)(?:;|$)/i.test(type)) ||
                  total > maxInputBytes
                ) {
                  response.stream.destroy()
                  if (total > maxInputBytes) throw imageTooLarge()
                  throw new Error('图片地址没有返回可处理的图片。')
                }
                const chunks = []
                let bytes = 0
                for await (const chunk of response.stream) {
                  bytes += chunk.length
                  if (bytes > maxInputBytes) {
                    response.stream.destroy()
                    throw imageTooLarge()
                  }
                  chunks.push(chunk)
                }
                if (!bytes || (total && bytes !== total))
                  throw new Error('图片未下载完整，请重试。')
                const data = Buffer.concat(chunks)
                const mediaType = imageSource
                  ? await this.conversions.run(
                      () => verifySource(data, finalUrl, imageSource, binary),
                      { signal: active, owner },
                    )
                  : type.split(';')[0]
                return { data, type: mediaType }
              } catch (error) {
                if (active.aborted || (imageSource && resourceError(error))) throw error
                last = deadline?.aborted ? new Error('获取原图超时，请稍后重试。') : error
              }
            }
            throw last || new Error('没有可用的图片地址。')
          },
          { signal: active, owner },
        ),
      signal,
    )
    signal?.throwIfAborted()
    onProgress?.(result.data.length, result.data.length)
    return result
  }
  async download(urls, options = {}) {
    options.signal?.throwIfAborted()
    const { imageFormat = 'auto' } = options
    if (!imageFormats.has(imageFormat)) throw new Error('不支持的图片格式。')
    const result = await this.cached(
      `compatible:${imageFormat}:` + sourceKey(urls, options.imageSource),
      (active) =>
        this.tasks.run(
          async () => {
            const original = await this.original(urls, {
              ...options,
              signal: active,
              onProgress: undefined,
            })
            return this.conversions.run(
              async () => ({
                ...(await compatibleImage(original.data, { imageFormat, signal: active })),
                sourceBytes: original.data.length,
              }),
              { signal: active, owner: options.owner },
            )
          },
          { signal: active, owner: options.owner },
        ),
      options.signal,
    )
    options.signal?.throwIfAborted()
    options.onProgress?.(result.sourceBytes, result.sourceBytes)
    return result
  }
  async preview(source, { referer, signal, size = 'thumb', owner } = {}) {
    const width = size === 'avatar' ? 128 : size === 'cover' ? 800 : 360
    const key = `preview:${width}:${source}`,
      cached = size === 'full' ? null : this.cache.get(key)
    signal?.throwIfAborted()
    if (cached) return cached
    if (size === 'full')
      return this.download([source], { referer, signal, owner, imageFormat: 'original' })
    return this.cached(
      key,
      (active) =>
        this.tasks.run(
          async () => {
            const original = await this.original([source], { referer, signal: active, owner })
            return this.conversions.run(
              async () => ({
                data: await sharp(original.data, inputOptions)
                  .rotate()
                  .resize({ width, withoutEnlargement: true })
                  .jpeg({ quality: 80 })
                  .toBuffer(),
                type: 'image/jpeg',
              }),
              { signal: active, owner },
            )
          },
          { signal: active, owner },
        ),
      signal,
    )
  }
  async close() {
    this.controller.abort()
    await this.shared.close()
    this.cache.clear()
  }
}

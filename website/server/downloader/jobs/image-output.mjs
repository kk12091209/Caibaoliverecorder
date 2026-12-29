import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { sizeLimitError } from '../infrastructure/limits.mjs'
import { compatibleImage } from '../media/images.mjs'
import { pairedJpeg } from '../media/live-photo-jpeg.mjs'
import { fileStem } from './output-plan.mjs'

// Render one still, animation or Live Photo cover. The job coordinator only
// publishes files after all output-specific processing and budget checks.
export async function prepareImage(
  { images, imageTasks, media, maxFileBytes },
  { job, dir, signal, stage, checkLimits, onProgress },
  asset,
  { index, role, imageFormat, pairId },
) {
  const { result } = job.session
  job.phase = role === 'photo' ? '正在准备实况照片' : '正在准备图片'
  const info = await stage('images', imageTasks, async () => {
    const source = await images.download(role === 'photo' ? asset.photoUrls : asset.urls, {
      imageFormat,
      ...(result.platform === 'xiaohongshu'
        ? { imageSource: { width: asset.width, height: asset.height } }
        : {}),
      referer: result.url,
      signal,
      owner: job.session.owner,
      onProgress: onProgress(String(index)),
    })
    if (!pairId) return source
    // Pair the original pixels directly (in particular, avoid encoding
    // a WebP twice). Keep identifiers out of the shared image cache.
    return stage('pairPhoto', media, async () => {
      const input = ['image/heic', 'image/heif', 'image/avif', 'image/bmp'].includes(source.type)
        ? await compatibleImage(source.data, { signal })
        : source
      const data = await pairedJpeg(input.data, pairId, signal)
      const { width, height } = await sharp(data).metadata()
      return { data, width, height, type: 'image/jpeg', extension: 'jpg' }
    })
  })
  signal.throwIfAborted()
  // A converted image can also be an MP4. Its path and ZIP entry must
  // never overwrite the matching Live Photo clip.
  const suffix = pairId ? '_实况' : role === 'photo' ? '_实况照片' : ''
  const name = `${fileStem(result.title)}_${String(index).padStart(3, '0')}${suffix}.${info.extension}`
  const target = path.join(dir, `${index}${role === 'photo' ? '.photo' : ''}.${info.extension}`)
  const metadata = {
    width: info.width,
    height: info.height,
    ...(info.animated !== undefined ? { animated: info.animated } : {}),
    ...(info.duration !== undefined ? { duration: info.duration } : {}),
    ...(info.hasAudio !== undefined ? { hasAudio: info.hasAudio } : {}),
  }
  if (info.data.length > maxFileBytes) throw sizeLimitError(maxFileBytes, '转换后的图片')
  job.outputBytes += info.data.length
  checkLimits()
  await writeFile(target, info.data, { signal })

  return {
    name,
    target,
    type: info.type,
    quality: role === 'photo' ? '' : asset.quality || '',
    metadata,
  }
}

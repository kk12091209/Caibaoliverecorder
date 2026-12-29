import type { DownloadPosts, MediaAsset, GallerySettings, MediaResult } from './downloader-contract'

export const galleryDefaults: GallerySettings = {
  liveMode: 'video',
  imageFormat: 'auto',
  acceptStill: false,
}

export const mediaRoute = (media: MediaResult) =>
  media.platform === 'xiaohongshu' ? ('xhs' as const) : ('main' as const)

export function jobDelivery(
  media: Pick<MediaResult, 'platform' | 'kind'>,
  count: number,
  intent: 'download' | 'motion' | 'album',
) {
  if (intent === 'album') return 'album'
  if (intent === 'motion') return 'preview'
  // Only multi-part videos are separate downloads. Selected drawings form one ZIP.
  if (media.platform === 'bilibili' && media.kind === 'video' && count > 1) return 'parts'
  return 'stream'
}

export function usesLivePhotoGuide(platform: MediaResult['platform'] | undefined) {
  return platform === 'douyin' || platform === 'bilibili'
}

// Only the actual selection decides the delivery. A single-image preview
// can be saved independently of everything checked in the gallery.
export function galleryDelivery(
  settings: GallerySettings,
  assets: MediaAsset[],
  selected: Set<number>,
  saveMode: 'album' | 'file',
) {
  const live = assets.some((asset) => asset.type === 'livePhoto' && selected.has(asset.index))
  const packaged = settings.liveMode === 'pvt' || settings.liveMode === 'pair'
  return {
    mode: live && packaged ? 'file' : saveMode,
    liveMode: live ? settings.liveMode : 'video',
  } as const
}

// Determine the request and cache identity together. Preserve the user's order
// in the payload, but a second selection of the same set can reuse a job.
// A live photo's motion preview also serves as its standalone video.
export function planDownload(
  media: MediaResult,
  indices: number[],
  settings: GallerySettings,
  saveMode: 'album' | 'file',
  requestedIntent?: 'download' | 'motion' | 'album',
) {
  if (!indices.length) return
  const delivery = galleryDelivery(settings, media.assets, new Set(indices), saveMode)
  const intent = requestedIntent || (delivery.mode === 'album' ? 'album' : 'download')
  const motion =
    intent === 'motion' ? media.assets.find((asset) => asset.index === indices[0]) : null
  if (intent === 'motion' && (indices.length !== 1 || motion?.type !== 'livePhoto')) return
  const jobMode = jobDelivery(media, indices.length, intent)
  const options =
    intent === 'motion' ? galleryDefaults : { ...settings, liveMode: delivery.liveMode }
  const liveZip = usesLivePhotoGuide(media.platform) && options.liveMode === 'pvt'
  const route = mediaRoute(media)
  const singleMotion =
    indices.length === 1 &&
    options.liveMode === 'video' &&
    media.assets.some((asset) => asset.index === indices[0] && asset.type === 'livePhoto')
  const selection = [...indices].sort((a, b) => a - b).join(',')
  let key = media.sessionId + ':' + selection
  if (singleMotion) key += ':motion'
  else {
    key += intent === 'album' ? ':album' : ':file'
    if (media.kind === 'images')
      key += ':' + options.liveMode + ':' + options.imageFormat + ':' + options.acceptStill
  }

  // The server may include a partial archive only when this client can
  // distinguish it from a complete download and offer the missing items.
  const allowPartial =
    media.kind === 'images' &&
    jobMode === 'stream' &&
    (indices.length > 1 || ['pvt', 'pair', 'both'].includes(options.liveMode))
  const request = {
    sessionId: media.sessionId,
    indices,
    ...(media.kind === 'images' ? options : {}),
    delivery: jobMode,
    ...(allowPartial ? { allowPartial: true } : {}),
  } satisfies DownloadPosts['jobs']['request']
  return { request, key, intent, motion, liveZip, route }
}

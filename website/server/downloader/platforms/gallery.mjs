// A still and its short movie are separate resources. Retain the original
// gallery slots even if only one resource (or neither) can be retrieved.
export function stillAsset(base, motionStatus) {
  const unavailable = !base.urls.length
  return {
    ...base,
    ...(motionStatus ? { motionStatus } : {}),
    ...(unavailable
      ? { unavailable: true, issue: '暂时无法取得这张图片的原图或动态片段。' }
      : motionStatus === 'missing'
        ? { issue: '这张实况暂时缺少动态片段，可单独保存原图。' }
        : motionStatus === 'unknown'
          ? { issue: '暂时无法确认是否为实况，可先保存原图。' }
          : {}),
  }
}

export function liveAsset(base, motion) {
  return {
    ...base,
    type: 'livePhoto',
    title: `实况 ${base.index}`,
    photoUrls: base.urls,
    ...(!base.urls.length
      ? { photoUnavailable: true, issue: '暂时无法取得原图，可单独保存动态视频。' }
      : {}),
    urls: motion.urls,
    ...(motion.audioUrls ? { audioUrls: motion.audioUrls } : {}),
    duration: motion.duration,
    motionWidth: motion.width,
    motionHeight: motion.height,
    quality: motion.width && motion.height ? `${motion.width} × ${motion.height}` : '',
  }
}

export const needsDetail = (asset) =>
  Boolean(asset.motionStatus || asset.unavailable || asset.photoUnavailable)

export function galleryResult(common, assets) {
  if (assets.every((asset) => asset.unavailable))
    throw new Error('图集中没有可用的原图或动态片段，请稍后重试。')
  return {
    ...common,
    kind: 'images',
    cover: assets.find((a) => a.thumbnail)?.thumbnail || common.cover,
    assets,
  }
}

function stillSources(asset) {
  return asset.type === 'livePhoto' ? asset.photoUrls : asset.urls
}

function photoKeys(asset) {
  // Compare paths only. CDN hosts, signatures and resize instructions can
  // change between mobile and desktop representations of the same photo.
  return stillSources(asset).map((url) => new URL(url).pathname.split(/[!~]/)[0])
}

export function mergeGallery(preview, detail) {
  if (
    detail?.platform !== preview.platform ||
    detail.kind !== 'images' ||
    detail.id !== preview.id ||
    detail.assets.length !== preview.assets.length
  )
    return preview
  const assets = preview.assets.map((previous, i) => {
    const next = detail.assets[i]
    if (!needsDetail(previous) || next.unavailable || next.index !== previous.index) return previous
    const a = photoKeys(previous),
      b = photoKeys(next)
    if (a.length && b.length && !a.some((key) => b.includes(key))) return previous
    // Mobile shares often cap long-edge size. Prefer a larger matched still
    // while retaining the original preview addresses as download alternatives.
    const preferDetail =
      b.length && (!a.length || next.width * next.height > previous.width * previous.height)
    const [primary, fallback] = preferDetail ? [next, previous] : [previous, next]
    const base = {
      index: previous.index,
      type: 'image',
      title: `图片 ${previous.index}`,
      width: primary.width || fallback.width,
      height: primary.height || fallback.height,
      thumbnail: previous.thumbnail || next.thumbnail,
      urls: [...new Set([...stillSources(primary), ...stillSources(fallback)])],
    }
    const movie = previous.type === 'livePhoto' ? previous : next
    if (movie.type === 'livePhoto')
      return liveAsset(base, { ...movie, width: movie.motionWidth, height: movie.motionHeight })
    // A second incomplete page must never erase positive evidence of motion.
    return stillAsset(base, previous.motionStatus === 'missing' ? 'missing' : next.motionStatus)
  })
  const result = galleryResult(preview, assets)
  if (
    preview.platform === 'douyin' &&
    detail.douyinMusicUrls &&
    assets.some((a) => a.type === 'livePhoto')
  )
    result.douyinMusicUrls = [
      ...new Set([...detail.douyinMusicUrls, ...(preview.douyinMusicUrls || [])]),
    ]
  return result
}

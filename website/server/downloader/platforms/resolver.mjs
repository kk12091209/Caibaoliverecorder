import { randomBytes } from 'node:crypto'
import {
  approvedUrl,
  openRemote,
  remoteText,
  remoteJson,
  MOBILE_UA,
  DESKTOP_UA,
} from '../infrastructure/network.mjs'
import { ExpiringCache, SharedWork, WorkPool } from '../infrastructure/cache.mjs'
import { withDeadline } from '../infrastructure/deadline.mjs'
import { douyinImages, douyinScriptItem } from './douyin.mjs'
import { galleryResult, liveAsset, mergeGallery, needsDetail, stillAsset } from './gallery.mjs'
import { bilibiliMetadata } from './bilibili.mjs'
import { bilibiliGallery, bilibiliPostId } from './bilibili-gallery.mjs'
import { xhsHosts, xhsShortHosts, resolveXiaohongshu, xiaohongshuResult } from './xiaohongshu.mjs'

const inputHosts = new Set([
  'b23.tv',
  'www.bilibili.com',
  'bilibili.com',
  'm.bilibili.com',
  't.bilibili.com',
  'v.douyin.com',
  'www.douyin.com',
  'douyin.com',
  'www.iesdouyin.com',
  'iesdouyin.com',
  ...xhsHosts,
  ...xhsShortHosts,
])
export function shareUrl(text) {
  const normalized = String(text).replace(/\\([:_])/g, '$1')
  const link = normalized
    .match(/https?:\/\/[^\s<>「」“”\p{Script=Han}]+/iu)?.[0]
    ?.replace(/[，。；！、）】)\],.]+$/u, '')
  if (!link) throw new Error('请粘贴抖音、B 站或小红书分享链接，也可以粘贴整段分享文字。')
  const u = approvedUrl(link)
  if (!inputHosts.has(u.hostname)) throw new Error('目前支持抖音、B 站和小红书的作品链接。')
  if (u.protocol !== 'https:') u.protocol = 'https:'
  if (u.searchParams.has('p'))
    u.searchParams.set('p', u.searchParams.get('p').replace(/[，。；！）]+$/u, ''))
  return u
}
export function canonicalShareUrl(input) {
  const url = shareUrl(input)
  const post = bilibiliPostId(url)
  if (post) return 'https://www.bilibili.com/opus/' + post
  const bvid = url.pathname.match(/\/(BV[0-9A-Za-z]{10})(?:\/|$)/)?.[1]
  if (url.hostname.endsWith('bilibili.com') && bvid) {
    const current = Math.floor(Number(url.searchParams.get('p')))
    const part = Number.isSafeInteger(current) && current > 0 ? `?p=${current}` : ''
    return `https://www.bilibili.com/video/${bvid}/${part}`
  }
  const id =
    url.pathname.match(/\/(?:video|note|slides)\/(\d{10,25})/)?.[1] ||
    url.searchParams.get('modal_id')
  if (url.hostname.endsWith('douyin.com') && /^\d{10,25}$/.test(id || ''))
    return `https://www.douyin.com/${/\/(?:note|slides)\//.test(url.pathname) ? 'note' : 'video'}/${id}`
  return url.href
}
function listUrls(value) {
  const entries = value?.url_list ?? value?.urlList ?? value
  const urls = []
  for (const entry of Array.isArray(entries) ? entries : [entries]) {
    const url = typeof entry === 'string' ? entry : (entry?.src ?? entry?.url)
    if (typeof url !== 'string') continue
    try {
      urls.push(approvedUrl(url).href)
    } catch {}
  }
  return urls
}
export function routerItem(html, id) {
  return douyinScriptItem(
    [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]),
    id,
  )
}
function safeUrls(values) {
  return (Array.isArray(values) ? values : [])
    .map((v) => (typeof v === 'string' ? v : v?.src))
    .filter((v) => {
      try {
        approvedUrl(v)
        return true
      } catch {
        return false
      }
    })
}
// Douyin CDN paths can be extensionless. Use explicit media hints to reject
// incompatible sources, without requiring every signed movie URL to end in .mp4.
function sourceKind(value) {
  const { pathname, searchParams } = new URL(value)
  const hint =
    searchParams.get('mime_type') || searchParams.get('mimeType') || searchParams.get('mime') || ''
  if (/\.(?:mp3|aac|m4a|flac|ogg|opus|wav|amr)$/i.test(pathname)) return 'audio'
  if (/\.(?:jpe?g|png|webp|gif|avif|heic|heif|bmp)$/i.test(pathname)) return 'image'
  const kind = hint.match(/^(audio|image|video)(?:[\/_-]|$)/i)?.[1]
  if (kind) return kind.toLowerCase()
  if (/\.(?:mp4|mov|m4v|webm)$/i.test(pathname)) return 'video'
}
const cleanImageUrls = (values) =>
  values.filter(
    (u) =>
      !/(?:watermark|\/playwm\/|tplv[^?]*water)/i.test(u) &&
      !['video', 'audio'].includes(sourceKind(u)),
  )
function douyinMusicUrls(item) {
  const music = item.music
  const urls = [...listUrls(music?.play_url), ...listUrls(music?.playUrl)]
  return [...new Set(urls)].filter((u) => !['image', 'video'].includes(sourceKind(u)))
}
function douyinVideo(video = {}, excluded = []) {
  if (!video || typeof video !== 'object') return null
  const rates = [video.bit_rate, video.bitRate, video.bit_rate_list, video.bitRateList]
    .filter(Array.isArray)
    .flat()
  const variants = rates.filter(Boolean).map((v) => ({
    width: v.width || v.play_addr?.width || v.playAddr?.width || video.width || 0,
    height: v.height || v.play_addr?.height || v.playAddr?.height || video.height || 0,
    bitrate: v.bit_rate || v.bitRate || 0,
    urls: listUrls(v.play_addr || v.playAddr),
  }))
  variants.push({
    width: video.width || 0,
    height: video.height || 0,
    bitrate: 0,
    urls: listUrls(video.play_addr || video.playAddr),
  })
  for (const variant of variants) {
    variant.urls = variant.urls
      .map((value) => {
        const url = new URL(value)
        if (url.pathname.includes('/playwm/')) {
          url.pathname = url.pathname.replace('/playwm/', '/play/')
          url.searchParams.delete('logo_name')
          url.searchParams.set('ratio', '1080p')
        }
        return url.href
      })
      .filter(
        (u) =>
          !/(?:watermark|\/playwm\/)/i.test(u) &&
          !['audio', 'image'].includes(sourceKind(u)) &&
          !excluded.includes(u),
      )
  }
  return variants
    .filter((v) => v.urls.length)
    .sort((a, b) => b.width * b.height - a.width * a.height || b.bitrate - a.bitrate)[0]
}
function douyinImage(image, i, musicUrls, galleryMode, desktopDetail = false) {
  image ??= {}
  const original = image.origin_image || image.originImage
  const photos = cleanImageUrls([
    ...listUrls(original),
    ...listUrls(image.display_image || image.displayImage),
    ...listUrls(image.url_list || image.urlList),
  ])
  // Mobile shares can list a 1440px preview before the full-size photo.
  // Keep that preview for the grid and as a last-resort download source.
  const reduced = (url) => Number(/~tplv-dy-shrink:/i.test(url))
  const urls = [...new Set(photos)].sort((a, b) => reduced(a) - reduced(b))
  const base = {
    index: i + 1,
    type: 'image',
    title: `图片 ${i + 1}`,
    width: image.width || original?.width || 0,
    height: image.height || original?.height || 0,
    urls,
    thumbnail: cleanImageUrls(listUrls(image.thumbnail))[0] || photos[0] || '',
  }
  if (galleryMode === 'images') return stillAsset(base)
  const motion = douyinVideo(image.video, [...musicUrls, ...urls, base.thumbnail])
  if (motion) return liveAsset(base, { ...motion, duration: (image.video.duration || 0) / 1000 })
  const live = image.live_photo_type ?? image.livePhotoType
  const clip = image.clip_type ?? image.clipType
  if (Number(live) > 0 || Number(clip) === 5) return stillAsset(base, 'missing')
  // Mobile shares can omit all motion data. A matched desktop detail may
  // identify a still by an explicit null video instead of a numeric type.
  const knownStill =
    (live == null || [0, '0', false].includes(live)) &&
    (clip == null || [0, 2, '0', '2'].includes(clip)) &&
    (live != null || clip != null || (desktopDetail && image.video === null))
  return stillAsset(base, knownStill ? undefined : 'unknown')
}
export function needsGalleryHydration(item) {
  const musicUrls = douyinMusicUrls(item)
  return douyinImages(item).some((image, i) => needsDetail(douyinImage(image, i, musicUrls)))
}
export function rankBilibiliVideo(videos) {
  return videos
    .filter((v) => v.baseUrl || v.base_url)
    .sort(
      (a, b) =>
        b.width * b.height - a.width * a.height ||
        b.id - a.id ||
        Number(/avc/i.test(b.codecs)) - Number(/avc/i.test(a.codecs)) ||
        b.bandwidth - a.bandwidth,
    )
}
export function douyinResult(item, { galleryMode = 'complete', desktopDetail = false } = {}) {
  const images = douyinImages(item)
  const id = String(item.aweme_id || item.awemeId),
    author = item.author?.nickname || item.authorInfo?.nickname || '抖音作者'
  const common = {
    platform: 'douyin',
    id,
    title: item.desc || `抖音作品 ${id}`,
    author,
    url: `https://www.douyin.com/${images.length ? 'note' : 'video'}/${id}`,
    avatar: listUrls(item.author?.avatar_thumb || item.authorInfo?.avatarThumb)[0] || '',
    cover: listUrls(item.video?.cover || item.video?.coverUrlList)[0] || '',
    notice: '下载平台提供的无水印媒体；保持原始画质，不放大转码。',
  }
  const musicUrls = douyinMusicUrls(item)
  if (images.length) {
    const assets = images.map((image, i) =>
      douyinImage(image, i, musicUrls, galleryMode, desktopDetail),
    )
    if (musicUrls.length && assets.some((asset) => asset.type === 'livePhoto'))
      common.douyinMusicUrls = musicUrls
    return galleryResult(common, assets)
  }
  const video = item.video || {}
  const chosen = douyinVideo(video, musicUrls)
  if (!chosen) throw new Error('作品没有返回可下载的视频。')
  const urls = chosen.urls
  if (!urls.length) throw new Error('未获取到无水印视频源，请重试。')
  return {
    ...common,
    kind: 'video',
    assets: [
      {
        index: 1,
        type: 'video',
        title: common.title,
        duration: (video.duration || item.duration || 0) / 1000,
        width: chosen.width,
        height: chosen.height,
        urls,
        thumbnail: common.cover,
        quality: `${chosen.width} × ${chosen.height}`,
      },
    ],
  }
}

export class PlatformResolver {
  // A mobile share may supply the soundtrack but no clips. Retain it only
  // while that particular preview is pending, outside serializable responses.
  #pendingMusic = new WeakMap()

  constructor({
    browserResolve,
    browserResolveXhs,
    requestJson = remoteJson,
    requestText = remoteText,
    open = openRemote,
    budgets = {},
    galleryMode = 'complete',
  } = {}) {
    this.browserResolve = browserResolve
    this.browserResolveXhs = browserResolveXhs
    this.requestJson = requestJson
    this.requestText = requestText
    this.open = open
    this.galleryMode = galleryMode
    this.budgets = {
      total: 45000,
      cookie: 2500,
      page: 7000,
      metadata: 7000,
      browser: 25000,
      ...budgets,
    }
    this.visitor = null
    this.cache = new ExpiringCache()
    this.streamCache = new ExpiringCache({ maxEntries: 40, ttl: 45000 })
    this.shared = new SharedWork()
    this.prefetchPool = new WorkPool(2, 4)
    this.prefetchController = new AbortController()
  }
  async cookie(signal) {
    if (this.visitor?.until > Date.now()) return this.visitor.cookie
    return this.shared.run(
      'visitor-cookie',
      (active) =>
        withDeadline(active, this.budgets.cookie, async (bounded) => {
          const result = await this.requestText('https://live.douyin.com/', {
            headers: { 'User-Agent': DESKTOP_UA },
            signal: bounded,
          })
          bounded.throwIfAborted()
          const values = (result.headers['set-cookie'] || [])
            .map((x) => x.split(';')[0])
            .filter((x) => /^(ttwid|UIFID|UIFID_TEMP|__ac_nonce)=/.test(x))
          const cookie = values.join('; ')
          if (cookie) this.visitor = { cookie, until: Date.now() + 8 * 60000 }
          return cookie
        }),
      signal,
    )
  }
  async resolve(input, { signal, onTiming, deferGallery = false } = {}) {
    const started = performance.now(),
      stages = {}
    const measure = async (name, work) => {
      const began = performance.now()
      try {
        return await work()
      } finally {
        stages[name] = (stages[name] || 0) + Math.round(performance.now() - began)
      }
    }
    const key = canonicalShareUrl(input)
    const previewKey = 'preview:' + key
    const initial = this.cache.get(key) || this.cache.get(previewKey)
    const cached = initial?.canHydrate ? this.cache.get(initial.url) || initial : initial
    signal?.throwIfAborted()
    if (cached && (deferGallery || !cached.canHydrate)) {
      onTiming?.({ elapsedMs: Math.round(performance.now() - started), cached: true, stages })
      return cached
    }
    try {
      // Both modes share the fast anonymous page read, but a pending desktop
      // lookup must never block a preview or turn a preview into a final result.
      return await withDeadline(
        signal,
        this.budgets.total,
        async (bounded) => {
          const preview =
            cached ||
            (await this.shared.run(
              previewKey,
              async (active) => {
                const result = await this.resolveFresh(key, { signal: active, measure })
                active.throwIfAborted()
                // A fallback response may omit a Bilibili live clip. Allow
                // an immediate retry through both the short and canonical URL.
                if (
                  result.platform === 'bilibili' &&
                  result.kind === 'images' &&
                  result.assets.some(needsDetail)
                )
                  return result
                return this.cache.set(result.canHydrate ? previewKey : key, result)
              },
              bounded,
            ))
          if (!preview.canHydrate || deferGallery) return preview
          const detail =
            this.cache.get(preview.url) ||
            (await this.shared.run(
              'hydrate:' + preview.url,
              (active) => this.hydrateGallery(preview, active, measure),
              bounded,
            ))
          bounded.throwIfAborted()
          // A failed lookup may be retried without waiting for the cache TTL.
          if (!detail.assets.some(needsDetail)) {
            this.cache.set(preview.url, detail)
            this.cache.set(key, detail)
            this.cache.delete(previewKey)
          }
          return detail
        },
        '解析平台超时，请稍后重试。',
      )
    } finally {
      onTiming?.({ elapsedMs: Math.round(performance.now() - started), cached: false, stages })
    }
  }
  async hydrateGallery(pending, signal, measure) {
    const { canHydrate: _pending, ...preview } = pending
    try {
      const xhs = preview.platform === 'xiaohongshu'
      const item = await measure('browser', () =>
        withDeadline(signal, this.budgets.browser, (active) =>
          xhs
            ? this.browserResolveXhs(preview.url, active)
            : this.browserResolve(preview.id, 'note', active, { galleryMode: this.galleryMode }),
        ),
      )
      signal.throwIfAborted()
      if (!item) return preview
      if (
        xhs &&
        (item.noteId || item.id) &&
        String(item.noteId || item.id).toLowerCase() !== preview.id
      )
        return preview
      const fallbackMusic = this.#pendingMusic.get(pending) || preview.douyinMusicUrls
      const detail =
        !xhs && fallbackMusic && !douyinMusicUrls(item).length
          ? { ...item, music: { play_url: fallbackMusic } }
          : item
      return mergeGallery(
        preview,
        xhs
          ? xiaohongshuResult(item, preview.id, preview.url)
          : douyinResult(detail, { desktopDetail: true }),
      )
    } catch {
      signal.throwIfAborted()
      // Missing detail, timeouts and anonymous visitor challenges do not
      // invalidate the already verified stills. Keep their explicit status.
      return preview
    }
  }
  async close() {
    this.prefetchController.abort()
    await this.shared.close()
    this.cache.clear()
    this.streamCache.clear()
  }
  async resolveFresh(input, { signal, measure = (_name, work) => work() } = {}) {
    let url = shareUrl(input)
    if (
      url.hostname === 'b23.tv' ||
      url.hostname === 'v.douyin.com' ||
      xhsShortHosts.has(url.hostname)
    ) {
      const fromXhs = xhsShortHosts.has(url.hostname)
      const response = await measure('redirect', () =>
        withDeadline(signal, this.budgets.page, (bounded) =>
          this.open(url, {
            headers: {
              'User-Agent': MOBILE_UA,
              ...(fromXhs
                ? {
                    Accept: 'text/html,application/xhtml+xml',
                    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                    'Accept-Encoding': 'gzip, deflate, br',
                  }
                : {}),
            },
            signal: bounded,
          }),
        ),
      )
      response.stream.destroy()
      url = shareUrl(response.url)
      if (
        url.hostname === 'b23.tv' ||
        url.hostname === 'v.douyin.com' ||
        xhsShortHosts.has(url.hostname)
      )
        throw new Error('分享短链没有返回作品地址，请使用完整链接。')
      if (fromXhs && !xhsHosts.has(url.hostname))
        throw new Error('小红书短链没有返回笔记地址，请重新复制完整分享内容。')
      return measure('detail', () => this.resolve(url.href, { signal, deferGallery: true }))
    }
    if (xhsHosts.has(url.hostname))
      return measure('share', () =>
        resolveXiaohongshu(url, {
          requestText: this.requestText,
          galleryMode: this.galleryMode,
          browserResolve: this.browserResolveXhs
            ? (input, active) =>
                measure('browser', () =>
                  withDeadline(
                    active,
                    this.budgets.browser,
                    (bounded) => this.browserResolveXhs(input, bounded),
                    '小红书网页解析超时，请稍后重试。',
                  ),
                )
            : undefined,
          signal,
          timeout: this.budgets.page,
        }),
      )
    const post = bilibiliPostId(url)
    if (post)
      return measure('metadata', () =>
        bilibiliGallery(post, {
          requestText: this.requestText,
          requestJson: this.requestJson,
          signal,
          budgets: this.budgets,
        }),
      )
    const bvid = url.pathname.match(/\/(BV[0-9A-Za-z]{10})(?:\/|$)/)?.[1]
    if (url.hostname.endsWith('bilibili.com') && bvid)
      return measure('metadata', () =>
        this.bilibili(bvid, Number(url.searchParams.get('p')), signal),
      )
    if (url.hostname.endsWith('bilibili.com'))
      throw new Error('请使用 B 站图文动态或 BV 视频的分享链接。')
    const id =
      url.pathname.match(/\/(?:video|note|slides)\/(\d{10,25})/)?.[1] ||
      url.searchParams.get('modal_id')
    if (!id || !/^\d{10,25}$/.test(id)) throw new Error('请使用视频或图文作品的分享链接。')
    // The public share page usually works without a cookie. Start it immediately
    // while refreshing the anonymous visitor, then retry only when needed.
    const initialCookie = this.visitor?.until > Date.now() ? this.visitor.cookie : ''
    const cookieTask = measure('visitor', () => this.cookie(signal)).catch(() => '')
    let item
    const isGallery = /\/(?:note|slides)\//.test(url.pathname)
    for (const type of new Set([isGallery ? 'note' : 'video', 'video'])) {
      const readPage = (cookie) =>
        measure('share', () =>
          withDeadline(signal, this.budgets.page, (bounded) =>
            this.requestText(`https://www.iesdouyin.com/share/${type}/${id}/`, {
              headers: { 'User-Agent': MOBILE_UA, Cookie: cookie },
              signal: bounded,
            }),
          ),
        ).catch(() => null)
      const page = await readPage(initialCookie)
      item = page && routerItem(page.text, id)
      if (!item && !initialCookie) {
        const cookie = await cookieTask
        signal?.throwIfAborted()
        if (cookie) {
          const retry = await readPage(cookie)
          item = retry && routerItem(retry.text, id)
        }
      }
      if (item) break
    }
    signal?.throwIfAborted()
    // Only block on the browser here if the mobile page had no usable item.
    // Partial galleries carry their own explicit per-image status.
    const fromShare = Boolean(item)
    if (!item && this.browserResolve)
      item = await measure('browser', () =>
        withDeadline(signal, this.budgets.browser, (bounded) =>
          this.browserResolve(id, isGallery ? 'note' : 'video', bounded, {
            galleryMode: this.galleryMode,
          }),
        ),
      )
    if (!item) throw new Error('抖音暂时没有返回作品内容，请稍后重试。')
    const result = douyinResult(item, { galleryMode: this.galleryMode, desktopDetail: !fromShare })
    if (
      fromShare &&
      this.galleryMode !== 'images' &&
      this.browserResolve &&
      result.assets.some(needsDetail)
    ) {
      result.canHydrate = true
      if (!result.douyinMusicUrls) {
        const music = douyinMusicUrls(item)
        if (music.length) this.#pendingMusic.set(result, music)
      }
    }
    return result
  }
  async bilibili(bvid, current, signal) {
    const data = await bilibiliMetadata(bvid, {
      requestJson: (url, options) =>
        withDeadline(options.signal, this.budgets.metadata, (bounded) =>
          this.requestJson(url, { ...options, signal: bounded }),
        ),
      signal,
    })
    return {
      platform: 'bilibili',
      kind: 'video',
      id: data.bvid,
      title: data.title,
      author: data.owner?.name || '哔哩哔哩',
      cover: data.pic || '',
      avatar: data.owner?.face || '',
      url: `https://www.bilibili.com/video/${data.bvid}/`,
      notice:
        '免登录优先获取 1080P，自动选择平台实际提供的最高可用画质；原视频清晰度较低时使用对应画质。',
      current: Math.min(Math.max(1, current), data.pages.length),
      ...(current >= 1 && current <= data.pages.length ? { linkedPart: current } : {}),
      assets: data.pages.map((p) => ({
        index: p.page,
        type: 'video',
        title: p.part,
        cid: p.cid,
        duration: p.duration,
        width: p.dimension?.width || 0,
        height: p.dimension?.height || 0,
        thumbnail: p.first_frame || data.pic,
      })),
    }
  }
  async bilibiliStreams(result, asset, signal) {
    const key = `streams:${result.id}:${asset.cid}`,
      cached = this.streamCache.get(key)
    signal?.throwIfAborted()
    if (cached) return cached
    return this.shared.run(
      key,
      (active) =>
        withDeadline(active, this.budgets.metadata, async (bounded) => {
          const streams = await this.bilibiliStreamsFresh(result, asset, bounded)
          bounded.throwIfAborted()
          return this.streamCache.set(key, streams)
        }),
      signal,
    )
  }
  prefetch(result) {
    if (
      result.platform !== 'bilibili' ||
      result.kind === 'images' ||
      this.prefetchController.signal.aborted
    )
      return
    const asset = result.assets.find((a) => a.index === result.current) || result.assets[0]
    if (!asset) return
    void this.prefetchPool
      .run(() => this.bilibiliStreams(result, asset, this.prefetchController.signal), {
        signal: this.prefetchController.signal,
      })
      .catch(() => {})
  }
  async bilibiliStreamsFresh(result, asset, signal) {
    // The guest playback flag exposes the available 720P/1080P DASH streams.
    // Without it the API can advertise quality=64 while only returning 480P URLs.
    const response = await this.requestJson(
      `https://api.bilibili.com/x/player/playurl?bvid=${result.id}&cid=${asset.cid}&qn=80&fnval=4048&try_look=1`,
      { signal, headers: { Referer: result.url } },
    )
    if (response.code !== 0 || !response.data)
      throw new Error('B 站暂时没有返回视频播放地址，请重试。')
    const data = response.data
    const videos = rankBilibiliVideo(data.dash?.video || [])
    const audios = (data.dash?.audio || [])
      .filter((a) => a.baseUrl || a.base_url)
      .sort((a, b) => b.bandwidth - a.bandwidth)
    const addresses = (v) =>
      safeUrls([v.baseUrl || v.base_url, ...(v.backupUrl || v.backup_url || [])])
    if (videos.length && audios.length) {
      const v = videos[0]
      const support = data.support_formats?.find((q) => q.quality === v.id)
      return {
        video: addresses(v),
        audio: addresses(audios[0]),
        width: v.width,
        height: v.height,
        quality: support?.new_description || support?.display_desc || `${v.height}p`,
        referer: result.url,
      }
    }
    if (data.durl?.length)
      return {
        segments: data.durl.map((v) => safeUrls([v.url, ...(v.backup_url || [])])),
        quality:
          (data.accept_description || [])[(data.accept_quality || []).indexOf(data.quality)] ||
          `${data.quality}`,
        referer: result.url,
      }
    throw new Error('该视频当前没有可用的下载画质。')
  }
}
export const newId = () => randomBytes(18).toString('hex')

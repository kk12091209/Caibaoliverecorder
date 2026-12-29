import { approvedUrl, DESKTOP_UA } from '../infrastructure/network.mjs'
import { withDeadline } from '../infrastructure/deadline.mjs'
import { galleryResult, liveAsset, stillAsset } from './gallery.mjs'

const unavailable = '这条 B 站动态不存在或无法公开访问。'
const noPhotos = '这条 B 站动态没有可下载的图片。视频投稿请复制视频链接。'
const incomplete = '未取得完整的 B 站图文信息，请稍后重新解析。'
const postUrl = (id) => 'https://www.bilibili.com/opus/' + id

// Dynamic IDs exceed Number.MAX_SAFE_INTEGER. Keep the decimal string intact.
export function bilibiliPostId(url) {
  if (
    !['www.bilibili.com', 'm.bilibili.com', 'bilibili.com', 't.bilibili.com'].includes(url.hostname)
  )
    return
  return (
    url.pathname.match(/^\/(?:opus|dynamic)\/([1-9]\d{0,19})\/?$/)?.[1] ??
    (url.hostname === 't.bilibili.com'
      ? url.pathname.match(/^\/([1-9]\d{0,19})\/?$/)?.[1]
      : undefined)
  )
}

function mediaUrl(input, motion = false) {
  if (typeof input !== 'string' || !input) return ''
  try {
    const u = approvedUrl(input)
    const imageHost = /(^|\.)(hdslb\.com|biliimg\.com)$/.test(u.hostname)
    if (!imageHost && !(motion && /(^|\.)bilivideo\.(com|cn)$/.test(u.hostname))) return ''
    if (motion && !/\.(mp4|mov|m4v)$/i.test(u.pathname)) return ''
    u.protocol = 'https:'
    return u.href
  } catch {
    return ''
  }
}

function makeGallery(id, pictures, author, title) {
  if (!Array.isArray(pictures) || !pictures.length) throw new Error(noPhotos)
  const name = author?.name?.trim?.() || '哔哩哔哩'
  const assets = pictures.map((pic, i) => {
    const original = mediaUrl(pic?.url || pic?.src)
    // Only derive a preview from an unsigned plain BFS image. Keep the
    // original (including any signature) for full preview and download.
    const thumbnail = /^https:\/\/i\d+\.hdslb\.com\/bfs\/[\w./-]+\.(jpe?g|png|webp)$/i.test(
      original,
    )
      ? original + '@480w.webp'
      : original
    const base = {
      index: i + 1,
      title: '图片 ' + (i + 1),
      type: 'image',
      width: dimension(pic?.width),
      height: dimension(pic?.height),
      thumbnail,
      urls: original ? [original] : [],
    }
    // Opus exposes the movie on the picture itself. The dynamic API can
    // leave live_src empty even for a live_ cover. Never guess a movie URL.
    const source = pic?.live_url || pic?.live_src
    const movie = mediaUrl(source, true)
    if (movie) return liveAsset(base, { urls: [movie], width: 0, height: 0, duration: 0 })
    const marked = source || (original && /\/live_[^/]+$/i.test(new URL(original).pathname))
    return stillAsset(base, marked ? 'missing' : undefined)
  })
  return galleryResult(
    {
      platform: 'bilibili',
      id,
      author: name,
      title:
        typeof title === 'string' && title.trim()
          ? [...title.trim().replace(/\s+/g, ' ')].slice(0, 100).join('')
          : name + '的动态',
      avatar: mediaUrl(author?.face),
      url: postUrl(id),
      notice: '按动态中的顺序保存图片。',
    },
    assets,
  )
}

function dimension(value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

function checkPost(item, id) {
  if (!item || item.id_str !== id) throw new Error(incomplete)
  if (
    item.visible === false ||
    item.basic?.is_only_fans ||
    item.basic?.in_audit ||
    item.modules?.module_dynamic?.major?.blocked
  )
    throw new Error(unavailable)
}

// Only read the matching post's own album and picture paragraphs. The page
// also contains an avatar, custom emoji, quoted posts and recommendations.
function pageGallery(html, id) {
  for (const [, body] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const data = body.match(/^\s*window\.__INITIAL_STATE__\s*=\s*([\s\S]+)/)?.[1]
    if (!data) continue
    let state
    try {
      // Bilibili appends a script-removal IIFE to the JSON assignment.
      state = JSON.parse(data.split(/;\s*\(function\s*\(/, 1)[0].replace(/;\s*$/, ''))
    } catch {
      continue
    }
    if (state?.isPreview) throw new Error(unavailable)
    if (!state?.detail) continue
    if (state.id != null && state.id !== id) throw new Error(incomplete)
    const post = state.detail
    checkPost(post, id)
    if (!Array.isArray(post.modules)) continue
    const modules = post.modules
    const album = modules.find((m) => m?.module_top?.display?.album)?.module_top.display.album.pics
    const paragraphs = modules.find((m) => m?.module_content)?.module_content.paragraphs
    const pictures =
      Array.isArray(album) && album.length
        ? album
        : Array.isArray(paragraphs)
          ? paragraphs.flatMap((p) => (Array.isArray(p?.pic?.pics) ? p.pic.pics : []))
          : []
    if (!pictures.length) continue
    return makeGallery(
      id,
      pictures,
      modules.find((m) => m?.module_author)?.module_author,
      modules.find((m) => m?.module_title)?.module_title.text || post.basic?.title,
    )
  }
}

function dynamicGallery(response, id) {
  if (response?.code !== 0) {
    if ([-404, -403, -101, 62002, 62004].includes(response?.code)) throw new Error(unavailable)
    throw new Error(incomplete)
  }
  const post = response.data?.item
  checkPost(post, id)
  const dynamic = post.modules?.module_dynamic
  const major = dynamic?.major
  if (
    post.type === 'DYNAMIC_TYPE_FORWARD' ||
    !['MAJOR_TYPE_DRAW', 'MAJOR_TYPE_OPUS'].includes(major?.type)
  )
    throw new Error(noPhotos)
  const pictures = major.type === 'MAJOR_TYPE_DRAW' ? major.draw?.items : major.opus?.pics
  return makeGallery(
    id,
    pictures,
    post.modules.module_author,
    major.opus?.title || dynamic.desc?.text || major.opus?.summary?.text,
  )
}

export async function bilibiliGallery(id, { requestText, requestJson, signal, budgets }) {
  const url = postUrl(id)
  const headers = { 'User-Agent': DESKTOP_UA, Referer: 'https://www.bilibili.com/' }
  let page
  try {
    page = await withDeadline(signal, budgets.page, (active) =>
      requestText(url, { headers, signal: active }),
    )
  } catch (error) {
    signal.throwIfAborted()
    if ([401, 403, 404, 410].includes(error.upstreamStatus)) throw new Error(unavailable)
  }
  signal.throwIfAborted()
  if (page?.text) {
    const gallery = pageGallery(page.text, id)
    if (gallery) return gallery
  }
  // Some mobile and anonymous responses have only an HTML shell.
  const response = await withDeadline(signal, budgets.metadata, (active) =>
    requestJson('https://api.bilibili.com/x/polymer/web-dynamic/v1/detail?id=' + id, {
      headers: { ...headers, Referer: url },
      signal: active,
    }),
  ).catch((error) => {
    signal.throwIfAborted()
    throw new Error([401, 403, 404, 410].includes(error.upstreamStatus) ? unavailable : incomplete)
  })
  signal.throwIfAborted()
  return dynamicGallery(response, id)
}

import http from 'node:http'
import https from 'node:https'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { createWriteStream } from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import { ExpiringCache } from './cache.mjs'
import { sizeLimitError } from './limits.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { remoteBody, upstreamError, readRemoteText } from './remote-body.mjs'
import { withDeadline } from './deadline.mjs'
import { helpSlowSource } from './slow-source.mjs'

export const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1'
export const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const blockedV4 = new BlockList(),
  blockedV6 = new BlockList()
for (const [ip, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['224.0.0.0', 3],
])
  blockedV4.addSubnet(ip, bits, 'ipv4')
for (const [ip, bits] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
])
  blockedV6.addSubnet(ip, bits, 'ipv6')
// Keep the complete IPv4-mapped IPv6 range blocked. Node's BlockList also
// matches ordinary IPv4 against that range, so the families need separate lists.
export function permittedAddress(address, family) {
  return family === 6
    ? !blockedV6.check(address, 'ipv6')
    : family === 4 && !blockedV4.check(address, 'ipv4')
}
// Local TUN proxies map public sites to 198.18/15. These addresses are
// usable only for the fixed platform allowlist below; TLS host verification
// remains enabled, and private/loopback targets remain blocked.
const roots = [
  // Match operator domains, not individual edge names: node numbers, regions
  // and experiment labels change between works and requests. Media domains do
  // not widen the separate share-link inputHosts list in the resolver.
  'douyin.com',
  'iesdouyin.com',
  'amemv.com',
  'douyinvod.com',
  'idouyinvod.com',
  'douyincdn.com',
  'zjcdn.com',
  'douyinpic.com',
  'douyinstatic.com',
  'byteimg.com',
  'ibyteimg.com',
  'pstatp.com',
  'snssdk.com',
  'bytecdn.cn',
  'bytecdn.com',
  'ibytedtos.com',
  'bilibili.com',
  'b23.tv',
  'bilivideo.com',
  'bilivideo.cn',
  'hdslb.com',
  'biliimg.com',
  'acgvideo.com',
  'xiaohongshu.com',
  'xhslink.com',
  'xhslink.cn',
  'xhscdn.com',
  'rednotecdn.com',
]
// Akamai is shared with other customers. Only Bilibili's known video host is
// allowed; neither its children nor the whole akamaized.net domain are trusted.
// XHS note pages can redirect to rednote. Only its public page hosts are
// needed; this does not grant access to arbitrary rednote subdomains.
const exactHosts = new Set(['upos-hz-mirrorakam.akamaized.net', 'rednote.com', 'www.rednote.com'])
const dnsCache = new ExpiringCache({ maxEntries: 256, ttl: 30000 })
const agents = {
  http: new http.Agent({ keepAlive: true, maxSockets: 8, maxTotalSockets: 32 }),
  https: new https.Agent({ keepAlive: true, maxSockets: 8, maxTotalSockets: 32 }),
}

export function approvedUrl(input) {
  let u
  try {
    u = new URL(String(input).startsWith('//') ? 'https:' + input : input)
  } catch {
    throw new Error('媒体地址无效。')
  }
  if (
    !['https:', 'http:'].includes(u.protocol) ||
    u.port ||
    u.username ||
    u.password ||
    isIP(u.hostname)
  )
    throw new Error('不支持这个媒体地址。')
  if (
    !exactHosts.has(u.hostname) &&
    !roots.some((root) => u.hostname === root || u.hostname.endsWith('.' + root))
  )
    // Name only the host: signed paths, query tokens and credentials must not
    // appear in errors when a platform starts using another media network.
    throw Object.assign(new Error(`不支持这个媒体地址（${u.hostname}）。`), {
      code: 'UNSUPPORTED_MEDIA_HOST',
      mediaHost: u.hostname,
    })
  return u
}

// XHS/rednote share the original asset keys, but their CDNs reject the other
// site's Referer. Adjust only cross-site media requests, including redirects;
// keep note URLs, signatures and unrelated platform headers unchanged.
export function mediaRequestHeaders(url, headers = {}) {
  const key = Object.keys(headers).find((name) => name.toLowerCase() === 'referer')
  if (!key || typeof headers[key] !== 'string') return headers
  let referer
  try {
    referer = new URL(headers[key])
  } catch {
    return headers
  }
  const fromXhs = ['xiaohongshu.com', 'www.xiaohongshu.com'].includes(referer.hostname)
  const fromRednote = ['rednote.com', 'www.rednote.com'].includes(referer.hostname)
  if (
    fromRednote &&
    (url.hostname === 'xhscdn.com' ||
      url.hostname.endsWith('.xhscdn.com') ||
      url.hostname === 'ci.xiaohongshu.com')
  )
    return { ...headers, [key]: 'https://www.xiaohongshu.com/' }
  if (fromXhs && (url.hostname === 'rednotecdn.com' || url.hostname.endsWith('.rednotecdn.com')))
    return { ...headers, [key]: 'https://www.rednote.com/' }
  return headers
}

export async function openRemote(
  input,
  { headers = {}, signal, timeout = 30000, redirects = 6 } = {},
) {
  let url = approvedUrl(input)
  for (let attempt = 0; attempt <= redirects; attempt++) {
    signal?.throwIfAborted()
    let addresses = dnsCache.get(url.hostname)
    if (!addresses) {
      addresses = await withDeadline(
        signal,
        timeout,
        () => lookup(url.hostname, { all: true }),
        '解析平台地址超时，请重试。',
      )
      dnsCache.set(url.hostname, addresses)
    }
    if (!addresses.length || addresses.some((a) => !permittedAddress(a.address, a.family)))
      throw new Error('媒体地址不能指向本地网络。')
    const selected = addresses.find((a) => a.family === 4) || addresses[0]
    let stream
    const response = await new Promise((resolve, reject) => {
      let headerTimer
      const request = (url.protocol === 'https:' ? https : http).get(
        url,
        {
          agent: url.protocol === 'https:' ? agents.https : agents.http,
          headers: { 'User-Agent': DESKTOP_UA, ...mediaRequestHeaders(url, headers) },
          signal,
          lookup: (_hostname, options, callback) =>
            options?.all
              ? callback(null, [selected])
              : callback(null, selected.address, selected.family),
        },
        (response) => {
          clearTimeout(headerTimer)
          request.setTimeout(0)
          stream = remoteBody(response, { timeout, url: url.href })
          resolve(response)
        },
      )
      request.on('error', (error) => {
        clearTimeout(headerTimer)
        // Preserve the first cause after headers, instead of rejecting an
        // already-resolved Promise and later exposing only "aborted".
        if (stream) stream.destroy(error)
        else reject(error)
      })
      headerTimer = setTimeout(
        () =>
          request.destroy(
            upstreamError('连接平台超时，请重试。', 'UPSTREAM_HEADERS_TIMEOUT', url.href),
          ),
        timeout,
      )
      headerTimer.unref?.()
    })
    if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
      stream.destroy()
      const next = approvedUrl(new URL(response.headers.location, url))
      if (next.hostname !== url.hostname) {
        headers = { ...headers }
        delete headers.Cookie
        delete headers.cookie
      }
      url = next
      continue
    }
    return {
      status: response.statusCode,
      headers: response.headers,
      stream,
      url: url.href,
    }
  }
  throw new Error('分享链接跳转次数过多。')
}

export async function remoteText(url, options = {}) {
  const response = await openRemote(url, options)
  if (response.status !== 200) {
    response.stream.destroy()
    throw Object.assign(new Error(`平台请求失败（${response.status}），请稍后重试。`), {
      upstreamStatus: response.status,
    })
  }
  return { ...response, text: await readRemoteText(response, { maxBytes: options.maxBytes }) }
}
export async function remoteJson(url, options = {}) {
  const { text } = await remoteText(url, options)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('平台暂未返回作品信息，请重试。')
  }
}

async function saveResponse(
  response,
  target,
  { signal, onProgress, maxBytes, start = 0, expected, total },
) {
  let bytes = 0
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length
      if (bytes > maxBytes || (expected !== undefined && bytes > expected))
        return callback(new Error('媒体文件长度超出预期。'))
      try {
        onProgress?.(bytes, total)
        callback(null, chunk)
      } catch (error) {
        error.progressFailure = true
        callback(error)
      }
    },
  })
  await pipeline(
    response.stream,
    meter,
    createWriteStream(target, { flags: start || expected !== undefined ? 'r+' : 'w', start }),
    { signal },
  )
  if (!bytes || (expected !== undefined && bytes !== expected))
    throw new Error('媒体文件没有下载完整，请重试。')
  return bytes
}

async function saveRanges(
  response,
  target,
  { headers, signal, onProgress, maxBytes, open, total, retryDelayMs = 250 },
) {
  response.stream.destroy()
  const file = await openFile(target, 'w')
  try {
    await file.truncate(total)
  } finally {
    await file.close()
  }
  const controller = new AbortController(),
    combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    counts = [0, 0, 0],
    size = Math.ceil(total / 3),
    etag =
      response.headers.etag && !response.headers.etag.startsWith('W/')
        ? response.headers.etag
        : null
  const tasks = counts.map(async (_, index) => {
    const start = index * size,
      end = Math.min(total - 1, start + size - 1)
    for (let attempt = 0; ; attempt++) {
      try {
        combined.throwIfAborted()
        const part = await open(response.url, {
          headers: {
            ...headers,
            Range: `bytes=${start}-${end}`,
            ...(etag ? { 'If-Range': etag } : {}),
          },
          signal: combined,
          timeout: 60000,
        })
        if (
          part.status !== 206 ||
          part.headers['content-range'] !== `bytes ${start}-${end}/${total}` ||
          (etag && part.headers.etag !== etag)
        ) {
          part.stream.destroy()
          throw Object.assign(new Error('媒体源发生变化或不支持分段下载。'), { rangeChanged: true })
        }
        return await saveResponse(part, target, {
          signal: combined,
          start,
          expected: end - start + 1,
          total,
          maxBytes,
          onProgress: (bytes) => {
            counts[index] = Math.max(counts[index], bytes)
            onProgress?.(
              counts.reduce((a, b) => a + b, 0),
              total,
            )
          },
        })
      } catch (error) {
        // Without a strong validator, retaining successful ranges across a new
        // request could silently combine different versions of the media.
        if (
          !etag ||
          attempt >= 2 ||
          combined.aborted ||
          error.progressFailure ||
          error.rangeChanged
        )
          throw error
        await delay(retryDelayMs * (attempt + 1), undefined, { signal: combined })
      }
    }
  })
  try {
    await Promise.all(tasks)
    return { bytes: total, parts: 3 }
  } catch (error) {
    controller.abort()
    await Promise.allSettled(tasks)
    throw error
  }
}

export async function openMediaResponse(
  open,
  url,
  { headers, signal, timeout, retryWithRange = false },
) {
  let response = await open(url, { headers, signal, timeout })
  if (!retryWithRange || response.status !== 567) return response

  response.stream.destroy()
  signal?.throwIfAborted()
  // Some Bilibili CDN nodes require Range even for reading the entire file.
  response = await open(url, { headers: { ...headers, Range: 'bytes=0-' }, signal, timeout })
  if (response.status !== 206) return response

  const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers['content-range'] || '')
  const total = Number(range?.[2])
  const length = response.headers['content-length']
  if (
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    Number(range[1]) !== total - 1 ||
    (length !== undefined && Number(length) !== total)
  ) {
    response.stream.destroy()
    throw upstreamError(
      '视频源没有返回完整文件范围，请重试。',
      'UPSTREAM_PARTIAL',
      response.url || url,
    )
  }
  return { ...response, total }
}

export async function saveRemote(
  urls,
  target,
  {
    referer,
    signal,
    onProgress,
    maxBytes = 8 * 1024 ** 3,
    parallel = true,
    platform,
    retryWithRange = false,
    open = openRemote,
    retryDelayMs,
  } = {},
) {
  let last
  for (const url of urls) {
    try {
      const headers = { Referer: referer || 'https://www.douyin.com/' }
      const openFull = () =>
        openMediaResponse(open, url, { headers, signal, timeout: 60000, retryWithRange })
      let response = await openFull()
      if (response.status !== 200 && response.total === undefined) {
        response.stream.destroy()
        throw new Error(`媒体下载失败（${response.status}）。`)
      }
      const type = String(response.headers['content-type'] || '')
      if (/text\/|application\/(?:json|xml)/i.test(type)) {
        response.stream.destroy()
        throw new Error('媒体地址返回了错误页面，请重新解析链接。')
      }
      const total = response.total ?? (Number(response.headers['content-length']) || 0)
      if (total > maxBytes) {
        response.stream.destroy()
        throw sizeLimitError(maxBytes, '文件')
      }
      if (
        parallel &&
        total >= 8 * 1024 ** 2 &&
        /^bytes$/i.test(response.headers['accept-ranges'] || '')
      ) {
        try {
          return {
            ...(await saveRanges(response, target, {
              headers,
              signal,
              onProgress,
              maxBytes,
              open,
              total,
              retryDelayMs,
            })),
            type,
          }
        } catch (error) {
          if (signal?.aborted || error.progressFailure) throw error
          response = await openFull()
          if (
            (response.status !== 200 && response.total === undefined) ||
            (response.total ?? Number(response.headers['content-length'])) !== total ||
            /text\/|application\/(?:json|xml)/i.test(response.headers['content-type'] || '')
          ) {
            response.stream.destroy()
            throw new Error('媒体源发生变化，请重新解析。')
          }
        }
      }
      if (parallel && platform === 'xiaohongshu')
        response = helpSlowSource(response, { open, headers, signal, total })
      const bytes = await saveResponse(response, target, {
        signal,
        onProgress,
        maxBytes,
        total,
        expected: undefined,
      })
      if (total && bytes !== total) throw new Error('媒体文件没有下载完整，请重试。')
      return { bytes, type, parts: response.parts || 1 }
    } catch (error) {
      last = error
      if (signal?.aborted || error.progressFailure) throw error
    }
  }
  throw last || new Error('没有可用的媒体地址。')
}

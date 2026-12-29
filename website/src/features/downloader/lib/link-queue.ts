import { isShareHost, bilibiliDynamicId, unescapeShareText } from './share-platforms.ts'
export { bilibiliDynamicId } from './share-platforms.ts'
export type QueueResult = 'sent' | 'select' | 'failed' | 'cancelled'
export type QueueStatus = QueueResult | 'running'
export type RunLink = (url: string, quick: boolean) => Promise<QueueResult>

function identity(url: URL) {
  const { hostname, pathname, searchParams } = url
  // Different parts are intentional. Tracking parameters on long video
  // links don't affect which part or video the resolver returns.
  if (hostname.endsWith('bilibili.com')) {
    const dynamic = bilibiliDynamicId(url)
    if (dynamic) return 'bili-dynamic:' + dynamic
    const id = pathname.match(/\/(BV[0-9A-Za-z]{10})(?:\/|$)/)?.[1]
    const part = Math.floor(Number(searchParams.get('p')))
    if (id) return id + ':' + (Number.isSafeInteger(part) && part > 0 ? part : '')
  }
  if (hostname.endsWith('douyin.com')) {
    const id =
      pathname.match(/\/(?:video|note|slides)\/(\d{10,25})/)?.[1] || searchParams.get('modal_id')
    if (id && /^\d{10,25}$/.test(id)) return 'douyin:' + id
    if (hostname === 'v.douyin.com' && /^\/[\w-]+\/?$/.test(pathname))
      return hostname + pathname.replace(/\/$/, '')
  }
  // Never use URLSearchParams.toString() to reconstruct signed URLs.
  return url.origin + pathname + url.search
}

export function parseLinks(input: string): string[] {
  const unique = new Map<string, string>()
  const text = unescapeShareText(input)
  const links =
    text
      .replace(/[,;](?=https?:\/\/)/gi, ' ')
      .match(/https?:\/\/[^\s<>"「」“”，。；！、【】（）\p{Script=Han}]+/giu) || []
  for (const link of links) {
    try {
      const url = new URL(link.replace(/[)\],.]+$/u, ''))
      if (!isShareHost(url.hostname) || url.username || url.password || url.port) continue
      url.protocol = 'https:'
      const key = identity(url)
      if (!unique.has(key)) unique.set(key, url.href)
    } catch {
      // Keep looking for complete links later in the pasted text.
    }
  }
  return [...unique.values()]
}

// A stop request affects subsequent links only. A handoff to the browser may
// already have happened by the time the first request resolves.
export async function runLinks(
  links: string[],
  quick: boolean,
  run: RunLink,
  update: (url: string, status: QueueStatus) => void,
  stop: AbortSignal,
) {
  for (const url of links) {
    if (stop.aborted) return
    update(url, 'running')
    let outcome: QueueResult
    try {
      outcome = await run(url, quick)
    } catch {
      outcome = 'failed'
    }
    update(url, outcome)
    if (outcome !== 'sent' || !quick) return
  }
}

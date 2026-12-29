// Only exact share hosts enter the queue or select the independent XHS API.
// Display hints historically include subdomains and omit iesdouyin; keep that
// presentation policy separate from acceptance and from server validation.
const platforms = [
  { base: 'douyin.com', subdomains: ['', 'v', 'www'], label: '抖音' },
  { base: 'iesdouyin.com', subdomains: ['', 'www'], label: '' },
  { base: 'b23.tv', subdomains: [''], label: 'B 站' },
  { base: 'bilibili.com', subdomains: ['', 'www', 'm', 't'], label: 'B 站' },
  { base: 'xiaohongshu.com', subdomains: ['', 'www'], label: '小红书', xhs: true },
  { base: 'rednote.com', subdomains: ['', 'www'], label: '小红书', xhs: true },
  { base: 'xhslink.com', subdomains: ['', 'www'], label: '小红书', xhs: true },
  { base: 'xhslink.cn', subdomains: ['', 'www'], label: '小红书', xhs: true },
]
const hosts = new Map<string, (typeof platforms)[number]>()
for (const site of platforms)
  for (const prefix of site.subdomains)
    hosts.set(prefix ? prefix + '.' + site.base : site.base, site)

export function isShareHost(host: string) {
  return hosts.has(host)
}

export function unescapeShareText(text: string) {
  return text.replace(/\\([:/_])/g, '$1')
}

function candidates(text: string) {
  return unescapeShareText(text).match(/https?:\/\/[^\s<>]+/gi) || []
}

export function containsXhsLink(text: string) {
  return candidates(text).some((link) => {
    try {
      return !!hosts.get(new URL(link).hostname)?.xhs
    } catch {
      return false
    }
  })
}

export function platformHint(text: string) {
  const first = candidates(text)[0]
  if (!first) return ''
  try {
    const url = new URL(first)
    if (bilibiliDynamicId(url)) return 'B 站动态'
    return (
      platforms.find((site) => url.hostname === site.base || url.hostname.endsWith('.' + site.base))
        ?.label ?? ''
    )
  } catch {
    return ''
  }
}

export function bilibiliDynamicId(url: URL) {
  if (!hosts.has(url.hostname) || !url.hostname.endsWith('bilibili.com')) return
  // Dynamic IDs routinely exceed Number.MAX_SAFE_INTEGER. Keep them as strings.
  return (
    url.pathname.match(/^\/(?:opus|dynamic)\/([1-9]\d{0,19})\/?$/)?.[1] ??
    (url.hostname === 't.bilibili.com'
      ? url.pathname.match(/^\/([1-9]\d{0,19})\/?$/)?.[1]
      : undefined)
  )
}

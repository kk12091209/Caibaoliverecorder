// Read only data serialized by Douyin. Never evaluate executable page scripts.
export function douyinImages(item) {
  return (
    [item?.images, item?.image_post_info?.images, item?.imagePostInfo?.images].find(
      (images) => Array.isArray(images) && images.length,
    ) || []
  )
}

export function findDouyinItem(value, id, depth = 0, budget = { left: 100000 }) {
  if (!value || typeof value !== 'object' || depth > 24 || --budget.left < 0) return null
  // The same note can appear first as a video-only placeholder. Keep looking
  // for its actual slides, never pairing media across different work IDs.
  let video = null
  if (String(value.aweme_id || value.awemeId) === String(id)) {
    if (douyinImages(value).length) return value
    if (value.video) video = value
  }
  for (const child of Object.values(value)) {
    if (budget.left <= 0) break
    const found = findDouyinItem(child, id, depth + 1, budget)
    if (found && douyinImages(found).length) return found
    video ??= found
  }
  return video
}
const parse = (text) =>
  JSON.parse(text, (_key, value) => (value === '$undefined' ? undefined : value))
export function douyinScriptItem(scripts, id) {
  let flight = ''
  let video = null
  function gallery(text) {
    const found = findDouyinItem(parse(text), id)
    if (found && douyinImages(found).length) return found
    video ??= found
  }
  for (const text of scripts) {
    if (text.length > 12 * 1024 * 1024) continue
    const push = text.match(/^\s*self\.__pace_f\.push\((\[[\s\S]*\])\);?\s*$/)
    if (push) {
      try {
        const data = parse(push[1])
        if (
          data[0] === 1 &&
          typeof data[1] === 'string' &&
          flight.length + data[1].length < 16 * 1024 * 1024
        )
          flight += data[1]
      } catch {}
      continue
    }
    for (const candidate of new Set([
      text,
      text.replace(/^\s*window\._ROUTER_DATA\s*=\s*/, '').replace(/;\s*$/, ''),
    ])) {
      try {
        const found = gallery(
          candidate.startsWith('%7B') ? decodeURIComponent(candidate) : candidate,
        )
        if (found) return found
      } catch {}
    }
  }
  for (const line of flight.split('\n')) {
    if (!/^[\da-f]+:[\[{]/i.test(line)) continue
    try {
      const found = gallery(line.slice(line.indexOf(':') + 1))
      if (found) return found
    } catch {}
  }
  return video
}

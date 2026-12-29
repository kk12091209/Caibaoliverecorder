// A detail is a new view of the same mesh, at the current build. Use a
// private depth and ID buffer so it never replaces the live click targets.
const cropViews = {
  1: [0, 0.306],
  2: [0, 0.322],
  3: [0.18, 0.296],
  4: [0.96, 0.25],
  5: [0.33, 0.235],
  6: [Math.PI + 0.35, 0.235],
  7: [0.26, 0.237],
  8: [0, 0.346],
  9: [0, 0.314],
  10: [0, 0.394],
  11: [Math.PI, 0.327],
  12: [Math.PI, 0.343],
  13: [Math.PI, 0.316],
  14: [Math.PI, 0.3],
  15: [Math.PI, 0.346],
  16: [Math.PI, 0.388],
  17: [Math.PI + 0.22, 0.27],
  18: [Math.PI, 0.266],
  frontShoulder: [0.4, 0.25],
  rear: [Math.PI + 0.46, 0.25],
}
function cropMarkup(id, view = '', secondary = []) {
  const key = view || id
  return (
    '<canvas aria-hidden="true" data-crop="' +
    key +
    '" data-assist="' +
    secondary.join(',') +
    '" width="384" height="240"></canvas>'
  )
}
const refreshCrops = (() => {
  const cache = new Map()
  let surface, context, token, state
  const H = lean ? 740 : 1080,
    W = Math.ceil(0.53 * H)
  function crop(key, secondary) {
    const target = +key || 4
    const [yaw, span] = cropViews[key]
    if (!context) {
      const plane = document.createElement('canvas')
      plane.width = W
      plane.height = H
      context = plane.getContext('2d', { willReadFrequently: true })
      surface = makeSurface(W, H)
    }
    const assist = new Uint8Array(names.length)
    if (secondary) for (const n of secondary.split(',')) assist[+n] = 1
    updateShape(profile, sizes[profile])
    const live = { w, h, frame, ids, layers, depth, pixels }
    try {
      w = W
      h = H
      ;({ frame, ids, layers, depth, pixels } = surface)
      render(yaw, target, 0, context, secondary ? assist : null)
    } finally {
      ;({ w, h, frame, ids, layers, depth, pixels } = live)
    }
    // Locate the projected muscle rather than assuming a fixed shoulder
    // width. The near arm is on the left in these three-quarter views.
    const single = [3, 4, 5, 6, 7, 17].includes(target)
    let X = 0,
      Y = 0,
      n = 0
    const thigh = [8, 9, 15].includes(target)
    const leg = thigh || target === 10 || target === 16
    const start = leg ? 0.46 : 0.12
    const end = leg ? 0.985 : target === 14 || target === 18 ? 0.68 : 0.54
    for (let j = Math.floor(start * H); j < H * end; j += 2)
      for (let i = 0; i < W * (single ? 0.5 : 1); i += 2)
        if (surface.ids[j * W + i] === target) {
          X += i
          Y += j
          n++
        }
    const cx = n && single ? X / n + (target === 3 ? 0.017 : 0.032) * H : W / 2
    const cy = (n ? Y / n : 0.31 * H) + (target === 4 ? 0.021 * H : thigh ? 0.009 * H : 0)
    const width = H * span,
      height = width * 0.625
    const result = document.createElement('canvas')
    result.width = 384
    result.height = 240
    result
      .getContext('2d')
      .drawImage(
        context.canvas,
        cx - width / 2,
        cy - height / 2,
        width,
        height,
        0,
        0,
        result.width,
        result.height,
      )
    return result
  }
  return function refresh() {
    cancelAnimationFrame(token)
    const next = profile + '/' + sizes[profile]
    if (next !== state) cache.clear()
    state = next
    const queue = Array.from(document.querySelectorAll('#training canvas[data-crop]'))
    function process() {
      if (adjusting || state !== profile + '/' + sizes[profile]) return
      if (drag?.moved || tween) {
        token = requestAnimationFrame(process)
        return
      }
      while (queue.length) {
        const node = queue.shift()
        if (!node.isConnected) continue
        const { crop: key, assist } = node.dataset
        const id = key + '/' + assist
        const fresh = !cache.has(id)
        if (fresh) {
          // Keep image memory bounded even after visiting the entire library.
          if (cache.size >= (lean ? 12 : 26)) cache.delete(cache.keys().next().value)
          cache.set(id, crop(key, assist))
        }
        const g = node.getContext('2d')
        g.clearRect(0, 0, node.width, node.height)
        g.drawImage(cache.get(id), 0, 0)
        if (fresh && queue.length) {
          token = requestAnimationFrame(process)
          break
        }
      }
    }
    if (queue.length) token = requestAnimationFrame(process)
  }
})()

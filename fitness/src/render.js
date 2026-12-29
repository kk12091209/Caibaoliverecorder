// Small orthographic software rasterizer. The visible surface and the hit-test
// buffer use the same depth test, including when WebGL is disabled.
const source = atob('@@FIGURE@@')
const raw = Uint8Array.from(source, (c) => c.charCodeAt(0))
const data = new Int16Array(raw.buffer),
  count = data[0]
const faces = new Uint16Array(raw.buffer, 4 + count * 8)
const atlas = makeAtlas()
const floats = () => new Float32Array(count)
const x = floats(),
  y = floats(),
  z = floats(),
  nx = floats(),
  ny = floats(),
  nz = floats()
const u = floats(),
  v = floats(),
  dist = floats(),
  fabric = floats(),
  shade = floats()
const sx = floats(),
  sy = floats(),
  sz = floats(),
  ao = floats()
const axis = 0.18,
  modelHeight = 18.1,
  modelTop = 9.6
function surface() {
  for (let i = 0; i < count; i++) {
    const k = 2 + i * 4,
      mat = data[k + 3]
    x[i] = data[k] / 3200
    y[i] = data[k + 1] / 3200
    z[i] = data[k + 2] / 3200
    const a = Math.abs(x[i]),
      b = y[i]
    // Signed position relative to the local coronal plane of each body segment.
    const mid =
      a > 1.78 && b > 0
        ? Math.max(0.01, 0.52 - 0.155 * b)
        : b > 1.7
          ? Math.max(0.01, 0.42 - 0.076 * b)
          : b > -0.7
            ? 0.14
            : Math.max(-0.08, 0.454 + 0.133 * b)
    u[i] = x[i] * unit
    v[i] = (topY - b) * unit
    dist[i] = z[i] - mid
    fabric[i] = mat
    ao[i] =
      mat === 0
        ? b > 5.85
          ? Math.min(1, Math.hypot(a * 0.67, (b - 6.99) * 1.16) * 0.76 + 0.48)
          : a < 2 && b < -0.95 && b > -1.5
            ? Math.min(1, 0.62 + (-1 - b) * 1.08)
            : b > 2 && b < 2.38 && a < 1.5
              ? Math.min(1, 0.79 + (b - 2) * 0.9)
              : b < -7.92
                ? 1 - 0.84 * (-7.92 - b)
                : 1
        : 1
  }
}
function updateNormals() {
  nx.fill(0)
  ny.fill(0)
  nz.fill(0)
  for (let i = 0; i < faces.length; i += 3) {
    const j = faces[i],
      k = faces[i + 1],
      l = faces[i + 2]
    const a = x[k] - x[j],
      b = drawY[k] - drawY[j],
      c = z[k] - z[j],
      d = x[l] - x[j],
      e = drawY[l] - drawY[j],
      f = z[l] - z[j]
    const X = b * f - c * e,
      Y = c * d - a * f,
      Z = a * e - b * d
    for (let m = i; m < i + 3; m++) {
      const p = faces[m]
      nx[p] += X
      ny[p] += Y
      nz[p] += Z
    }
  }
  for (let i = 0; i < count; i++) {
    const n = 1 / (Math.sqrt(nx[i] ** 2 + ny[i] ** 2 + nz[i] ** 2) || 1)
    nx[i] *= n
    ny[i] *= n
    nz[i] *= n
  }
}
surface()
const restX = x.slice(),
  restZ = z.slice(),
  drawY = floats()
for (let i = 0; i < count; i++) {
  const b = y[i]
  // A larger head and a short neck keep the full-body illustration close to
  // the chosen character sheet. Keep the source coordinates for texture lookup.
  drawY[i] =
    fabric[i] === 1 || fabric[i] > 200
      ? 6.355 + (b - 7.04) * 1.292
      : b - 0.246 * ramp(-7.5, 0.4, b) - 0.327 * ramp(1.11, 6.06, b)
}
const restHeight = drawY.slice()
const imagePlane = document.createElement('canvas')
imagePlane.style = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none'
imagePlane.setAttribute('aria-hidden', 'true')
const ctx = imagePlane.getContext('2d', { alpha: true, willReadFrequently: true })
const buffers = new Map()
let w, h, frame, ids, depth, pixels, layers
function makeSurface(w, h) {
  const frame = ctx.createImageData(w, h)
  return {
    frame,
    ids: new Uint8Array(w * h),
    layers: new Uint8Array(w * h),
    depth: new Float32Array(w * h),
    pixels: new Uint32Array(frame.data.buffer),
  }
}
function viewport(height) {
  if (h === height) return
  h = imagePlane.height = height
  w = imagePlane.width = Math.ceil(h * 0.53)
  let slot = buffers.get(h)
  if (!slot) {
    slot = makeSurface(w, h)
    if (buffers.size >= 2) buffers.delete(buffers.keys().next().value)
    buffers.set(h, slot)
  }
  ;({ frame, ids, depth, pixels, layers } = slot)
}
const paint = (r, g, b) => 0xff000000 | (r | 0) | ((g | 0) << 8) | ((b | 0) << 16)
const skin = new Uint32Array(256),
  amber = skin.slice(),
  pine = skin.slice(),
  tint = skin.slice()
for (let i = 0; i < 256; i++) {
  const L = i / 255
  skin[i] =
    i < 72 ? paint(232, 159, 104) : i < 109 ? paint(249, 187, 128) : paint(255, 194 + 24 * L, 146 + 23 * L)
  amber[i] = paint(255, 151 + 39 * L, 25 + 26 * L)
  pine[i] = i < 92 ? paint(10, 48, 38) : paint(9 + 12 * L, 55 + 23 * L, 42 + 20 * L)
  tint[i] = paint(255, 165 + 43 * L, 60 + 32 * L)
}
function project(yaw) {
  const c = Math.cos(yaw),
    s = Math.sin(yaw),
    scale = h / modelHeight
  for (let i = 0; i < count; i++) {
    const t = z[i] - axis,
      d = -s * x[i] + c * t
    sx[i] = w * 0.5 + (c * x[i] + s * t) * scale
    sy[i] = (modelTop - drawY[i] + d * (4 - drawY[i]) * (drawY[i] < 0 ? 0.0084 : 0.013)) * scale
    sz[i] = d
    const side = c * nx[i] + s * nz[i],
      toward = c * nz[i] - s * nx[i],
      up = ny[i]
    const key = side * 0.37 + up * 0.74 + toward * 0.56
    const rim = Math.max(0, 1 - Math.abs(toward))
    const l = 0.56 + key * 0.391 + 0.031 * toward - 0.092 * rim * rim
    shade[i] = Math.min(254, Math.max(4, 255 * l * ao[i]))
  }
}
// The same depth and material boundaries drive the ink at every angle.
// Use the same on-screen stroke width at every rendering resolution.
function brush(radius) {
  const offsets = [],
    weights = []
  for (let y = -Math.ceil(radius); y <= Math.ceil(radius); y++)
    for (let x = -Math.ceil(radius); x <= Math.ceil(radius); x++) {
      const coverage = Math.min(1, radius + 0.5 - Math.hypot(x, y))
      if (coverage > 0) {
        offsets.push(y * w + x)
        weights.push(Math.round(coverage * 255))
      }
    }
  return { o: Int32Array.from(offsets), a: Uint8Array.from(weights) }
}
// Draw the fine lines from the visible hit-test pixels, including fabric.
// Hidden triangles and the original unscaled silhouette never participate.
function inkGuide(i, layer, selected, hover) {
  const id = ids[i]
  const left = ids[i - 1],
    right = ids[i + 1],
    above = ids[i - w],
    below = ids[i + w]
  if (left === id && right === id && above === id && below === id) return
  const active = selected || hover
  const cloth = layer === 3 || layer === 5 || layer === 8
  const focused =
    active && (active === id || active === left || active === right || active === above || active === below)
  const alpha = (focused ? 0.85 : cloth ? 0.52 : 0.6) * (h < 850 ? 0.72 : 1)
  const r = focused ? 201 : cloth ? 255 : 170
  const g = focused ? 96 : cloth ? 233 : 89
  const b = focused ? 14 : cloth ? 183 : 46
  const j = i * 4,
    data = frame.data
  data[j] += (r - data[j]) * alpha
  data[j + 1] += (g - data[j + 1]) * alpha
  data[j + 2] += (b - data[j + 2]) * alpha
}
function inkEdges(selected, hover) {
  const body = brush(Math.max(0.82, h * 0.00216)),
    detail = brush(Math.max(0.66, h * 0.00145))
  const dark = paint(40, 44, 22),
    lighter = paint(76, 54, 25),
    bytes = frame.data
  for (let i = w + 1; i < layers.length - w - 1; i++) {
    const p = layers[i]
    if (!p) continue
    const r = layers[i + 1],
      b = layers[i + w],
      l = layers[i - 1],
      u = layers[i - w]
    let pen
    if (!r || !b || !l || !u) pen = body
    else if (p !== r || p !== b) pen = p === 1 || p === 2 ? body : detail
    else if (
      depth[i] - depth[i + 1] > 0.47 ||
      depth[i] - depth[i + w] > 0.47 ||
      depth[i] - depth[i - 1] > 0.47 ||
      depth[i] - depth[i - w] > 0.47
    )
      pen = detail
    else {
      if (p === 1 || p === 3 || p === 5 || p === 8) inkGuide(i, p, selected, hover)
      continue
    }
    const color = pen === body || p !== 1 ? dark : lighter
    const off = pen.o,
      alpha = pen.a
    for (let k = 0; k < off.length; k++) {
      const j = i + off[k],
        a = alpha[k]
      if (a === 255) {
        pixels[j] = color
        continue
      }
      const at = j * 4
      if (!layers[j]) {
        if (bytes[at + 3] < a) pixels[j] = (color & 0xffffff) | (a << 24)
      } else {
        const f = a / 255
        bytes[at] += ((color & 255) - bytes[at]) * f
        bytes[at + 1] += (((color >> 8) & 255) - bytes[at + 1]) * f
        bytes[at + 2] += (((color >> 16) & 255) - bytes[at + 2]) * f
      }
    }
  }
}
function render(yaw, selected, hover, destination = ctx, assist = null) {
  layers.fill(0)
  pixels.fill(0)
  ids.fill(0)
  depth.fill(-10)
  project(yaw)
  const definition = ramp(26, 100, currentSize) * (currentProfile ? 0.75 : 1)
  const woman = currentProfile === 1,
    portrait = portraits[currentProfile]
  for (let k = 0; k < faces.length; k += 3) {
    const a = faces[k],
      b = faces[k + 1],
      c = faces[k + 2]
    const mat = fabric[a]
    if ((woman && mat === 202) || (!woman && mat >= 203)) continue
    const ax = sx[a],
      ay = sy[a],
      bx = sx[b],
      by = sy[b],
      cx = sx[c],
      cy = sy[c]
    const dx1 = bx - ax,
      dx2 = cx - ax,
      dy1 = by - ay,
      dy2 = cy - ay
    const det = dx1 * dy2 - dx2 * dy1
    if (det >= -0.00001) continue
    const inv = 1 / det
    const l = Math.max(0, Math.ceil(Math.min(ax, bx, cx))),
      r = Math.min(w - 1, Math.max(ax, bx, cx) | 0)
    const first = Math.max(0, Math.ceil(Math.min(ay, by, cy))),
      last = Math.min(h - 1, Math.max(ay, by, cy) | 0)
    const head = mat === 1,
      cloth = mat >= 3 && mat <= 200
    const bu = dy2 * inv,
      cu = -dy1 * inv
    for (let py = first; py <= last; py++) {
      let B = ((l - ax) * dy2 - (py - ay) * dx2) * inv,
        C = ((py - ay) * dx1 - (l - ax) * dy1) * inv
      for (let px = l, j = py * w + l; px <= r; px++, j++, B += bu, C += cu) {
        const A = 1 - B - C
        if (A < -0.00001 || B < -0.00001 || C < -0.00001) continue
        const D = A * sz[a] + B * sz[b] + C * sz[c]
        if (D < depth[j]) continue
        depth[j] = D
        const light = A * shade[a] + B * shade[b] + C * shade[c]
        ids[j] = 0
        if (mat >= 201) {
          layers[j] = mat === 204 ? 6 : mat === 205 ? 7 : 4
          const hx = A * restX[a] + B * restX[b] + C * restX[c]
          const hy = A * y[a] + B * y[b] + C * y[c]
          const hz = A * restZ[a] + B * restZ[b] + C * restZ[c]
          const drop = hy - 0.6 * hx - 9.1
          const shine =
            hz > 0.56 &&
            ((hx + 0.593) ** 2 * 1.2 + drop ** 2 < 0.0081 ||
              (hx + 0.443) ** 2 + (drop + 0.142) ** 2 < 0.0032 ||
              (hx - 0.69) ** 2 + (hy - 8.536 + 0.65 * (hx - 0.69)) ** 2 < 0.006)
          pixels[j] =
            mat === 204
              ? paint(255, 192, 35)
              : shine
                ? paint(111, 125, 100)
                : light < 119
                  ? paint(17, 44, 36)
                  : light < 189
                    ? paint(24, 58, 48)
                    : light < 233
                      ? paint(35, 70, 58)
                      : paint(51, 86, 70)
          continue
        }
        if (head) {
          layers[j] = 2
          let color = light < 76 ? paint(239, 165, 102) : paint(255, 204, 146)
          const earX = Math.abs(A * restX[a] + B * restX[b] + C * restX[c]),
            earY = A * y[a] + B * y[b] + C * y[c]
          if (
            earX > 0.696 &&
            earY > 7.5 &&
            earY < 7.798 &&
            A * restZ[a] + B * restZ[b] + C * restZ[c] > 0.53
          ) {
            const d = (earX - 0.787) ** 2 + (earY - 7.612) ** 2
            if (d < 0.009 && earY > 7.553) color = paint(230, 146, 85)
            if (d < 0.011 && d > 0.0064 && earY > 7.622) color = paint(145, 90, 42)
          }
          if (A * restZ[a] + B * restZ[b] + C * restZ[c] > 0.655) {
            const px = (1 + A * restX[a] + B * restX[b] + C * restX[c]) * 160
            const py = (8.86 - A * y[a] - B * y[b] - C * y[c]) * 160
            if (py > 0 && py < 320) {
              const decal = portrait[(py | 0) * 320 + (px | 0)]
              if (decal >>> 24 > 85) color = decal | 0xff000000
            }
          }
          pixels[j] = color
          continue
        }
        layers[j] = cloth ? 3 : 1
        const X = A * u[a] + B * u[b] + C * u[c],
          U = Math.abs(X)
        const V = A * v[a] + B * v[b] + C * v[c]
        if (V < 0 || V >= halfRows) {
          const toeDepth = A * restZ[a] + B * restZ[b] + C * restZ[c]
          const toe = U / unit - toeDepth * 0.128 + 0.351
          const groove =
            toeDepth > 1.29 && toe > 1.767 && toe < 2.49 && Math.abs(((toe - 0.023) % 0.171) - 0.085) < 0.019
          pixels[j] = groove ? paint(173, 96, 43) : skin[light | 0]
          continue
        }
        const back = A * dist[a] + B * dist[b] + C * dist[c] < 0
        const m = (((V | 0) + (back ? halfRows : 0)) * stride + (U | 0)) * 4
        let id = atlas[m]
        if (cloth) {
          const t = A * fabric[a] + B * fabric[b] + C * fabric[c]
          const y = topY - V / unit
          const upperThigh = 0.06 - 0.44 * (U / unit - 1.02) ** 2
          // Both gluteal regions live on the shorts, in rest coordinates.
          // Keep their exact atlas boundaries when the hip width changes.
          if (id !== 14 && id !== 18) id = y < upperThigh ? (back ? 15 : id === 9 ? 9 : 8) : 0
          const seam = Math.abs(t - 104)
          // The flat front/back atlas meets edge-on at the side of the hip.
          // Round the insertion across that seam using the shorts' arc.
          if (id === 18) {
            const arc = 0.0004 * seam * seam
            if (y < 0.47 + (1.15 * arc) / (1 + arc)) id = back ? 14 : 0
          }
          ids[j] = id
          if (y < 1.76 && ((seam > 15 && seam < 19.12) || (seam > 22 && seam < 26.3))) {
            pixels[j] = id === 18 && id === selected ? paint(255, 221, 124) : paint(249, 193, 56)
            continue
          }
          if (X > unit * 1.05 && X < unit * 1.58 && !back && y < -0.35 && y > -0.94) {
            const u = X / unit - 1.248,
              v = y + 0.694
            const a = Math.atan2(u, v) + 0.23,
              d = Math.abs((a * 5) / Math.PI)
            const q = d % 2,
              rad = ((q > 1 ? 2 - q : q) * Math.PI) / 5
            if ((Math.cos(rad) + 1.92 * Math.sin(rad)) * Math.sqrt(u * u + v * v) < 0.251) {
              pixels[j] = paint(255, 207, 61)
              continue
            }
          }
          if (
            (!back &&
              y < 1.736 &&
              y > 0.16 &&
              Math.abs(U / unit - 0.219 - 0.068 * y) < 0.022 &&
              y > 0.55 + 0.21 * (X > 0)) ||
            (y > 1.783 && y < 1.855) ||
            (y > 1.86 && (U / unit) % 0.211 < 0.026)
          ) {
            pixels[j] = paint(6, 46, 33)
            continue
          }
          const L = y > 1.79 ? 79 : light
          // The fabric remains visible through a translucent amber selection.
          const strength = id === 14 || id === 18 ? 0.74 : 0.51 * ramp(upperThigh, upperThigh - 0.46, y)
          const k = id && id === selected ? strength : id && id === hover ? 0.19 : 0
          if (k) {
            pixels[j] = paint(8 + 235 * k, 19 + L * 0.26 + (77 + L * 0.16) * k, 13 + L * 0.22)
          } else if (assist && assist[id]) {
            pixels[j] = paint(218 + L * 0.1, 188 + L * 0.16, 92 + L * 0.14)
          } else pixels[j] = pine[L | 0]
          continue
        }
        ids[j] = id
        // Thin anatomical contour with a wider soft penumbra.
        let line = atlas[m + 1],
          thread = atlas[m + 2]
        if (V >= 1 && V < halfRows - 1) {
          const i = U - (U | 0),
            j = V - (V | 0),
            n = m + stride * 4
          line =
            (1 - j) * ((1 - i) * line + i * atlas[m + 5]) + j * ((1 - i) * atlas[n + 1] + i * atlas[n + 5])
          if (definition && id && (!woman || V > (topY - 3.55) * unit || U > 1.6 * unit)) {
            const crease =
              (1 - j) * ((1 - i) * atlas[m + 3] + i * atlas[m + 7]) +
              j * ((1 - i) * atlas[n + 3] + i * atlas[n + 7])
            line = Math.max(line, definition * crease)
          }
          if (id && id === selected)
            thread =
              (1 - j) * ((1 - i) * thread + i * atlas[m + 6]) +
              j * ((1 - i) * atlas[n + 2] + i * atlas[n + 6])
        }
        const localY = topY - V / unit,
          lateral = U / unit
        const band =
          X > unit * 2.48 &&
          localY - 0.31 * (lateral - 2.92) > 0.81 &&
          localY - 0.31 * (lateral - 2.92) < 1.32
        // A closed, opaque athletic tank. Front and back are cut from the same
        // surface as the muscles, so rotating or resizing cannot reveal gaps.
        let top = false,
          trim = false
        if (woman && localY > 3.52 && localY < 6.51 && lateral < 1.72) {
          const armhole = 1.625 - 0.382 * ramp(4.95, 6.24, localY)
          const neckline = (back ? 6.005 : 5.826) + 0.965 * lateral * lateral
          top = id === 1 || (lateral < armhole && localY < neckline)
          trim =
            top &&
            ((localY < 3.744 && localY > 3.625) ||
              localY > neckline - 0.055 ||
              (lateral > armhole - 0.052 && localY > 4.95))
        }
        if (top) layers[j] = 5
        if (band) layers[j] = 8
        if (id && id === selected) {
          const accent = thread * 0.0031
          if (accent > 0.025) {
            pixels[j] = paint(255, 153 + light * 0.142 + accent * 60, 10 + accent * 161)
          } else pixels[j] = amber[light | 0]
        } else if (assist && assist[id]) {
          pixels[j] = paint(245, 207 + light * 0.11, 103 + light * 0.12)
        } else if (id && id === hover) {
          pixels[j] = tint[light | 0]
        } else if (band) {
          pixels[j] =
            Math.abs(localY - 0.31 * (lateral - 2.92) - 1.074) < 0.069
              ? paint(255, 195, 34)
              : paint(5, 57, 51)
        } else if (top) {
          pixels[j] = trim ? paint(250, 185, 33) : localY < 3.79 ? pine[55] : pine[light | 0]
        } else {
          const tucked =
            localY < -0.94 && lateral < 1.88 && localY > -1.12 - 0.393 * Math.max(0, 1.62 - lateral)
          const collar = !back && localY > 6.531 + 0.78 * lateral && lateral < 0.55
          const sideShadow =
            !back &&
            !woman &&
            lateral < 1.472 &&
            localY < 4.37 + 0.423 * lateral &&
            lateral > 1.061 + 0.312 * Math.abs(localY - 4.28) &&
            localY > 3.32
          const underSleeve = woman && localY < 3.55 && localY > 3.382 && lateral < 1.19
          const tone = tucked || collar ? 60 : sideShadow || underSleeve ? 99 : light | 0
          if (line > 3) {
            const mix = line / 255
            pixels[j] = paint(255 - mix * 47, 212 - mix * 101, 161 - mix * 110)
          } else pixels[j] = skin[tone]
        }
      }
    }
  }
  inkEdges(selected, hover)
  destination.putImageData(frame, 0, 0)
}

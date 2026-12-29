// Shape the mesh, never the canvas. The atlas and hit map stay in rest coordinates.
function ramp(a, b, v) {
  const t = Math.max(0, Math.min(1, (v - a) / (b - a)))
  return t * t * (3 - 2 * t)
}
const lerp = (a, b, t) => a + (b - a) * t
const relief = Int8Array.from(atob('@@RELIEF@@'), (c) => c.charCodeAt(0))
function bulge(y, center, span) {
  return ramp(span, 0, Math.abs(y - center))
}

// The three control meshes follow different curves. Frame width grows early,
// while the sculpted relief around individual muscles builds up later.
function controlShape(woman, build, strength) {
  const xx = floats(),
    yy = restHeight.slice(),
    zz = floats()
  const shoulder = woman ? 0.82 + 0.232 * build : 0.91 + 0.278 * build
  const waist = woman ? 0.836 + 0.128 * build : 0.91 + 0.146 * build
  const pelvis = woman ? 0.949 + 0.193 * build : 0.915 + 0.154 * build
  const neck = woman ? 0.772 + 0.119 * build : 0.906 + 0.19 * build
  const arm = woman ? 0.794 + 0.402 * build : 0.855 + 0.524 * build
  const wrist = woman ? 0.947 + 0.057 * build : 0.993 + 0.077 * build
  const thigh = woman ? 0.908 + 0.367 * build : 0.849 + 0.396 * build
  const knee = woman ? 0.89 + 0.157 * build : 0.894 + 0.179 * build
  const calf = woman ? 0.866 + 0.233 * build : 0.869 + 0.292 * build
  const separation = 0.75 * (pelvis - 1) + 0.041 * strength

  for (let i = 0; i < count; i++) {
    const px = restX[i],
      a = Math.abs(px),
      sign = px < 0 ? -1 : 1,
      b = y[i],
      d = restZ[i],
      mat = fabric[i]
    if (mat === 1 || mat > 200) {
      xx[i] = px * (woman ? 1.335 : 1.365) * (mat === 1 && b < 7.63 ? 1 + 0.059 * ramp(7.63, 7.22, b) : 1)
      zz[i] = 0.31 + (d - 0.31) * 1.215
      continue
    }

    // A relatively stable waist, a gently flared rib cage and a distinct
    // scapular plane. The front and back do not share a depth scale.
    const rib = ramp(2.96, 5.6, b),
      collar = ramp(6.06, 6.78, b)
    const hip = ramp(2.73, 0.35, b)
    const trunk = lerp(lerp(waist, pelvis, hip), shoulder, rib)
    const width = lerp(trunk, neck, collar)
    const front = ramp(0.19, 0.9, d),
      back = ramp(0.03, -0.54, d)
    const torsoDepth = lerp(lerp(waist, pelvis, hip), woman ? 0.91 + 0.13 * build : 0.93 + 0.205 * build, rib)
    let X = a * width,
      Z = 0.18 + (d - 0.18) * lerp(torsoDepth, neck, collar)
    if (mat === 0 && b > 1.86) {
      const chest = bulge(b, 4.93, 1.04) * bulge(a, 0.71, 1.05)
      const lat = bulge(b, 4.35, 1.5) * ramp(0.35, 1.34, a)
      X += lat * (woman ? 0.043 : 0.084) * strength
      Z +=
        front * (chest * (woman ? 0.204 : 0.077 * build - 0.078) + (woman ? 0.06 * bulge(b, 4.79, 1.4) : 0))
      Z -= back * (lat * 0.072 * strength + bulge(b, 5.5, 1.1) * 0.05 * build)
      // A small lift at the shoulder, fading out before the neck.
      yy[i] += 0.041 * strength * bulge(b, 5.65, 1.15) * ramp(0.46, 1.7, a)
    }

    const armWeight =
      mat === 0 ? (b < 1.8 ? (a > 2.2 ? 1 : 0) : ramp(1.36, 1.69, a) * ramp(6.32, 5.82, b)) : 0
    if (armWeight) {
      const top = ramp(1, 5.56, b)
      const cx =
        b > 3.1 ? Math.max(1.729, 2.25 - 0.227 * (b - 3.1)) : Math.min(3.13, 2.25 + 0.352 * (3.1 - b))
      const cz = b > 3.1 ? 0.1 : Math.min(0.55, 0.155 + 0.147 * (3.1 - b))
      const upper = bulge(b, 4.09, 1.17),
        cap = bulge(b, 5.49, 1.04)
      const forearm = bulge(b, 2.37, 0.99)
      const elbow = woman ? 0.844 + 0.181 * build : 0.892 + 0.246 * build
      const girth =
        lerp(wrist, elbow, ramp(0.88, 2.05, b)) +
        (arm - elbow) * (1.13 * upper + 0.61 * forearm + 0.95 * cap) +
        0.134 * bulge(b, 1.08, 0.58)
      // Allow the arms to clear the lats without stretching wrists or hands.
      const shift =
        lerp(1.17 * (pelvis - 1) + (woman ? -0.07 : 0), 1.78 * (shoulder - 1), top) +
        0.22 * ramp(4.31, 1.4, b) +
        0.092 * strength * bulge(b, 3.9, 2.85)
      const Xarm = cx + shift + (a - cx) * girth
      const Zarm = cz + (d - cz) * (1 + (girth - 1) * 0.96) + 0.042 * build * upper
      X = lerp(X, Xarm, armWeight)
      Z = lerp(Z, Zarm, armWeight)
    } else if (mat === 0 && b < -0.7) {
      // Taper into the patella and Achilles, preserving heel and toe size.
      const shin = ramp(-2.74, -4.35, b),
        foot = ramp(-5.53, -7.4, b)
      const cx = lerp(1 + (Math.max(-b, 1) - 1) * 0.101, 1.65, foot)
      const cz = lerp(0.3, -0.08, shin)
      const quad = ramp(-3.2, -1.58, b)
      const leg = lerp(lerp(knee, thigh, quad), calf, shin)
      const f = lerp(leg + 0.046 * bulge(b, -4.38, 1.41), woman ? 1.06 : 1.12, foot)
      X = cx + (a - cx) * f + lerp(separation, 0.085 * (build - 0.38), shin)
      Z = cz + (d - cz) * (1 + 0.9 * (f - 1)) - 0.033 * strength * bulge(b, -4.45, 1.44) * back
    } else if (mat >= 3) {
      // Share the thigh centre and depth at the hem. The seat grows behind
      // the hips without making the waistband or the front equally deep.
      const hem = ramp(0.56, -1.02, b)
      const fit = Math.max(0, thigh - pelvis)
      X += hem * 0.35 * fit * a + 0.052 * ramp(1.88, 0.12, b) * a
      Z += hem * fit * (d - 0.27) * 0.86
      Z -= back * bulge(b, 0.49, 1.46) * (0.04 + strength * (woman ? 0.231 : 0.188))
    }
    const k = 3 * i
    if (k < relief.length) {
      const gain = (strength * (woman && b > 1.86 ? 0.62 : 0.87)) / 400
      X += sign * relief[k] * gain
      yy[i] += relief[k + 1] * gain
      Z += relief[k + 2] * gain
    }
    xx[i] = sign * X
    zz[i] = Z
  }
  return { xx, yy, zz }
}
const shapes = [[], []]
let currentProfile = -1,
  currentSize = -1
function updateShape(nextProfile, value) {
  if (nextProfile === currentProfile && value === currentSize) return
  const targets = shapes[nextProfile]
  if (!targets.length)
    targets.push(
      controlShape(nextProfile, 0, 0),
      controlShape(nextProfile, 0.5, 0.09),
      controlShape(nextProfile, 1, 1),
    )
  const [lean, mid, fit] = targets
  const t = value / 100,
    a = (1 - t) ** 2,
    b = 2 * t * (1 - t),
    c = t * t
  for (let i = 0; i < count; i++) {
    x[i] = a * lean.xx[i] + b * mid.xx[i] + c * fit.xx[i]
    drawY[i] = a * lean.yy[i] + b * mid.yy[i] + c * fit.yy[i]
    z[i] = a * lean.zz[i] + b * mid.zz[i] + c * fit.zz[i]
  }
  updateNormals()
  currentProfile = nextProfile
  currentSize = value
}

// Face decals use the same local coordinate frame as the head mesh.
// Each eye and eyebrow follows the curved surface into the profile view.
function faceInk(woman) {
  const page = document.createElement('canvas')
  page.width = page.height = 320
  const ctx = page.getContext('2d', { willReadFrequently: true })
  ctx.setTransform(160, 0, 0, -160, 160, 160 * 8.86)
  const ink = '#2e2e16'
  const shape = (d, color) => {
    ctx.fillStyle = color
    ctx.fill(new Path2D(d))
  }
  function oval(cx, cy, rx, ry, color, angle = 0) {
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.ellipse(cx, cy, rx, ry, angle, 0, 2 * Math.PI)
    ctx.fill()
  }
  for (const side of [-1, 1]) {
    ctx.save()
    ctx.scale(side, 1)
    // Eyebrow, eye whites, an amber iris and two points of reflected light.
    if (woman) shape('M.148 8.19 C.276 8.344 .479 8.341 .536 8.202 Q.354 8.292 .148 8.157Z', '#1d382a')
    else
      shape(
        'M.15 8.203 C.153 8.38 .478 8.345 .519 8.207 C.467 8.12 .441 8.235 .225 8.17 Q.157 8.151 .15 8.203Z',
        '#193827',
      )
    oval(0.363, 7.846, 0.185, 0.205, '#fff8de')
    oval(0.318, 7.848, 0.135, 0.179, ink)
    oval(0.313, 7.789, 0.107, 0.103, '#d7972b')
    oval(0.319, 7.872, 0.092, 0.122, '#222416')
    oval(0.319, 7.73, 0.061, 0.022, '#ffd563')
    oval(0.317 - 0.048 * side, 7.917, 0.039, 0.047, '#fffce6')
    oval(0.32 + 0.063 * side, 7.789, 0.015, 0.018, '#fffedf')
    shape('M.154 7.959 C.17 8.182 .53 8.196 .563 7.871 L.519 7.803 C.482 8.049 .327 8.132 .154 7.959Z', ink)
    if (woman) shape('M.422 8.037 Q.529 7.998 .624 8.083 Q.586 7.974 .477 7.94Z', ink)
    oval(0.471, 7.566, 0.115, 0.055, '#ffab81')
    for (let q = 0; q < 3; q++) oval(0.4 + q * 0.058, 7.562, 0.012, 0.043, '#ef8662', -0.268)
    ctx.restore()
  }
  oval(0, 7.616, 0.037, 0.046, '#e38d54')
  shape(
    'M-.261 7.488 Q-.223 7.505 0 7.479 Q.227 7.493 .258 7.51 C.265 7.183 -.208 7.101 -.261 7.488Z',
    '#713c1f',
  )
  shape('M-.224 7.453 Q0 7.432 .218 7.467 C.185 7.214 -.171 7.174 -.224 7.453Z', '#b4512c')
  shape('M-.167 7.349 Q-.021 7.434 .156 7.343 Q.011 7.183 -.167 7.349Z', '#fc9060')
  return new Uint32Array(ctx.getImageData(0, 0, 320, 320).data.buffer)
}
const portraits = [faceInk(false), faceInk(true)]

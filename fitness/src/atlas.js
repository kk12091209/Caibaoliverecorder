// Coordinates on the symmetric front and back projections of the standing mesh.
// Paint once in rest coordinates. Red = identifier, green = illustration details,
// blue = light strands on selection, alpha = definition of the trained pose.
const names = [
  '',
  '胸大肌',
  '腹直肌',
  '腹外斜肌',
  '三角肌',
  '肱二头肌',
  '肱三头肌',
  '前臂肌群',
  '股四头肌',
  '大腿内收肌群',
  '胫骨前肌',
  '斜方肌',
  '背阔肌',
  '竖脊肌',
  '臀大肌',
  '腘绳肌',
  '小腿肌群',
  '肩袖肌群',
  '臀中肌',
]
const unit = 112,
  stride = 448,
  topY = 7.25,
  halfRows = 1664
function makeAtlas() {
  const surface = document.createElement('canvas')
  surface.width = stride
  surface.height = halfRows * 2
  const g = surface.getContext('2d', { willReadFrequently: true, alpha: false })
  const results = new Uint8Array(stride * surface.height * 4)
  for (let layer = 0; layer < 4; layer++) {
    g.resetTransform()
    g.fillStyle = 'black'
    g.fillRect(0, 0, stride, surface.height)
    g.lineCap = g.lineJoin = 'round'
    const path = (d, alpha = 1, w = 0.018) => {
      if (layer !== 1) return
      g.lineWidth = w
      g.strokeStyle = 'rgba(255,255,255,' + alpha + ')'
      g.stroke(new Path2D(d))
    }
    const region = (id, d, lines = 0) => {
      const p = new Path2D(d)
      if (!layer) {
        // Threshold each path separately. Blending numeric IDs directly would
        // make stray clickable groups along antialiased boundaries.
        const xy = d.match(/-?(?:\d*\.)?\d+/g).map(Number)
        const xs = [],
          ys = []
        for (let i = 0; i < xy.length; i += 2) {
          xs.push(xy[i] * unit)
          ys.push(g.getTransform().f - xy[i + 1] * unit)
        }
        const x = Math.max(0, Math.floor(Math.min(...xs)) - 2),
          y = Math.max(0, Math.floor(Math.min(...ys)) - 2)
        const w = Math.min(stride, Math.ceil(Math.max(...xs)) + 2) - x
        const h = Math.min(surface.height, Math.ceil(Math.max(...ys)) + 2) - y
        g.fillStyle = 'white'
        g.fill(p)
        const mask = g.getImageData(x, y, w, h).data
        for (let r = 0; r < h; r++)
          for (let c = 0; c < w; c++) {
            if (mask[(r * w + c) * 4] >= 128) results[((r + y) * stride + c + x) * 4] = id
          }
        g.save()
        g.resetTransform()
        g.clearRect(x, y, w, h)
        g.restore()
      }
      if (layer === 1 && lines) path(d, lines)
    }
    const vein = (d, strength = 1, w = 0.014) => {
      if (layer !== 2) return
      g.lineWidth = w
      g.strokeStyle = 'rgba(255,255,255,' + strength + ')'
      g.stroke(new Path2D(d))
    }
    for (let back = 0; back <= 1; back++) {
      g.setTransform(unit, 0, 0, -unit, 0, unit * topY + halfRows * back)
      if (layer === 3) {
        // Taper the accents at both ends, like the existing knee and collar
        // lines. These never create IDs or change the touchable areas.
        const accent = (d, opacity = 0.74) => {
          g.fillStyle = 'rgba(255,255,255,' + opacity + ')'
          g.fill(new Path2D(d))
        }
        if (back) {
          accent('M.51 5.67 Q.46 5.07 .17 4.56 Q.55 5.05 .51 5.67Z')
          accent('M1.14 5.38 Q1.23 4.99 .86 4.79 Q1.32 4.93 1.14 5.38Z')
          accent('M1.16 4.17 Q1.13 3.86 .72 3.39 Q1.21 3.79 1.16 4.17Z')
          accent('M1.97 4.52 Q1.89 4.22 2.04 3.87 Q1.82 4.17 1.97 4.52Z')
          accent('M1.34 -3.72 Q1.44 -4.31 1.28 -4.66 Q1.52 -4.28 1.34 -3.72Z')
        } else {
          accent('M.13 4.47 Q.79 4.34 1.13 4.67 Q.87 4.26 .13 4.47Z')
          accent('M.05 4.26 Q.083 3.96 .028 3.18 Q.02 4.06 .05 4.26Z', 0.56)
          accent('M.064 3.98 Q.34 4.08 .564 3.978 Q.28 4.018 .064 3.98Z')
          accent('M.067 3.435 Q.35 3.54 .53 3.417 Q.29 3.47 .067 3.435Z')
          accent('M.045 2.924 Q.345 3.03 .47 2.908 Q.294 2.964 .045 2.924Z', 0.56)
          accent('M1.442 5.91 Q1.708 5.821 1.82 5.407 Q1.77 5.844 1.442 5.91Z')
          accent('M1.853 4.641 Q1.673 4.038 2.016 3.718 Q1.76 4.048 1.853 4.641Z')
          accent('M2.473 2.741 Q2.244 2.45 2.563 1.878 Q2.338 2.51 2.473 2.741Z')
          accent('M1.268 -1.327 Q1.54 -2.123 1.212 -2.641 Q1.618 -2.174 1.268 -1.327Z')
          accent('M.805 -2.072 Q.78 -2.569 1.036 -2.776 Q.713 -2.629 .805 -2.072Z')
        }
        continue
      }
      // Deltoid and arm. The two maps meet at the outer edge of the shoulder.
      const cap = back
        ? 'M1.345 6.41 C1.124 5.827 1.455 5.13 2.19 4.48 Q2.55 4.73 2.48 6.39Z'
        : 'M1.408 6.424 C.97 6.103 1.183 5.72 1.67 5.097 Q2.09 4.933 2.25 4.46 L2.61 5.406 L2.38 6.48Z'
      region(
        back ? 6 : 5,
        'M1.435 5.465 L2.38 5.28 C2.668 4.578 2.738 3.936 2.79 3.304 Q2.53 2.85 2.13 2.777 Q1.8 3.18 1.49 4.1Z',
      )
      region(4, cap)
      region(7, 'M1.72 3.173 C2.147 2.82 2.535 3.066 2.84 3.24 L3.45 .97 Q3.15 1.05 2.57 .93Z')
      const mark = (d) => {
        if (layer === 1) {
          g.fillStyle = 'rgba(255,255,255,.85)'
          g.fill(new Path2D(d))
        }
      }
      if (!back) {
        mark(
          'M.10 5.84 Q.178 6.02 .293 6.015 L1.14 6.096 Q1.157 6.048 1.065 6.02 L.3 5.952 Q.202 5.916 .1 5.84Z',
        )
        mark('M.625 2.41 Q.733 3.053 1.116 3.388 Q.752 2.898 .625 2.41Z')
        path('M2.289 3.441 Q2.345 3.251 2.388 3.168', 0.65, 0.045)
        path('M3.25 -.095 Q3.286 -.51 2.956 -.876', 0.99, 0.049)
        mark('M1.497 4.91 Q1.51 4.66 1.392 4.323 L1.402 4.666Z')
        // Front torso. The medial border separates left and right pectorals.
        region(3, 'M.228 4.53 C.821 4.52 1.206 4.872 1.502 5.04 L1.524 3.72 1.35 1.82 .26 1.82Z')
        region(2, 'M0 4.549 C.28 4.517 .662 4.46 .695 4.129 Q.724 3.75 .442 1.81 L0 1.81Z')
        const pec =
          'M.078 5.573 Q.445 5.714 .954 5.717 Q1.285 5.739 1.67 5.097 Q1.426 5.071 1.275 4.771 Q1.014 4.369 .078 4.556Z'
        region(1, pec)
        g.save()
        g.clip(new Path2D(pec))
        for (let i = 0; i < 6; i++) {
          const q = i / 5
          vein(
            'M0 ' +
              (5.67 - 1.27 * q) +
              ' C.51 ' +
              (5.94 - 1.7 * q) +
              ' 1 ' +
              (5.88 - 0.83 * q) +
              ' 1.62 ' +
              (5.12 - 0.08 * q),
            0.78,
            0.02,
          )
        }
        g.restore()

        // Thigh and lower leg.
        region(8, 'M.06 .23 L1.81 .14 L1.91 -2.95 Q1.31 -3.57 .49 -3.1Z')
        region(9, 'M0 .01 L.29 0 C.46 -1.6 1.24 -1.98 .65 -2.79 L.11 -2.56Z')
        path('M.98 -2.89 C1.138 -3.213 1.308 -3.256 1.432 -2.765', 0.78, 0.068)
        path('M.012 2.81 Q.05 2.69 .01 2.559', 0.91, 0.053)
        region(
          10,
          'M.73 -3.056 Q1.304 -3.372 1.936 -3.018 L2.225 -5.02 Q2.111 -6.009 1.888 -6.846 Q1.58 -7.08 1.342 -6.708Z',
        )
        region(
          16,
          'M.83 -3.235 C1.34 -3.694 1.383 -4.833 1.26 -5.653 Q1.242 -6.166 1.059 -6.35 L.601 -5.683Z',
        )
        path('M1.482 -4.22 Q1.575 -4.611 1.445 -5.053', 0.67, 0.045)
      } else {
        region(12, 'M0 4.225 C.55 4.397 1.006 4.746 1.574 4.986 Q1.486 3.4 1.263 2.079 L.805 1.935 0 1.92Z')
        region(17, 'M.474 5.839 L1.41 6.078 Q1.48 5.414 1.58 4.98 C1.066 4.734 .727 4.463 .305 4.33Z')
        region(13, 'M0 4.066 C.283 3.829 .332 3.094 .873 2.09 L.82 1.83 0 1.95Z')
        const trap = 'M0 7.13 L.42 7.05 C.56 6.36 1.17 6.28 1.65 6.18 Q.97 5.8 .77 5.42 Q.62 4.69 0 3.87Z'
        region(11, trap)
        mark('M.05 6.255 Q.082 5.097 0 4.16 Q.02 5.609 .05 6.255Z')
        mark('M2.185 3.142 Q2.316 3.466 2.212 4.138 Q2.438 3.466 2.185 3.142Z')
        region(15, 'M.05 .15 L1.77 .03 L1.85 -3.48 Q1.25 -3.13 .65 -3.61Z')
        region(14, 'M0 1.48 Q.87 1.97 1.53 1.46 Q1.94 .57 1.44 -.06 C1.08 -.47 .41 -.41 0 .11Z')
        region(9, 'M.05 -.24 Q.34 -1.46 .74 -2.11 L.63 -2.98 .1 -2.43Z')
        region(
          16,
          'M.748 -3.488 Q1.35 -3.141 1.864 -3.441 L2.243 -5.36 C2.082 -6.061 1.84 -6.836 1.636 -6.899 Q1.225 -6.657 .905 -5.673Z',
        )
        mark('M1.058 -1.46 L1.299 -2.951 Q1.092 -2.274 1.058 -1.46Z')
        mark('M1.448 -4.508 Q1.297 -5.416 1.691 -5.727 Q1.434 -5.328 1.448 -4.508Z')
      }
      // The gluteus medius fans across the upper lateral hip, narrowing
      // toward the greater trochanter. Only its outer rim wraps to the front.
      region(
        18,
        back
          ? 'M.557 1.696 Q.977 1.811 1.56 1.587 L1.72 .476 Q1.531 .41 1.399 .604 C1.179 .926 .985 1.348 .557 1.696Z'
          : 'M1.56 1.587 Q1.287 1.75 1.233 1.51 C1.274 1.15 1.389 .75 1.571 .472 L1.72 .476Z',
      )
      // Fine longitudinal fibres for the other areas.
      for (let i = 0; i < 6; i++) {
        const t = i / 5
        if (!back)
          vein(
            'M' + (0.1 + t * 0.86) + ' 4.48 Q' + (0.14 + t * 0.97) + ' 3.68 ' + (0.065 + t * 0.68) + ' 1.92',
            0.64,
          )
        vein(
          'M' +
            (1.72 + t * 0.47) +
            ' 5.09 C' +
            (1.46 + t * 0.84) +
            ' 4.67 ' +
            (1.64 + t * 1.23) +
            ' 3.68 ' +
            (2.1 + t * 0.38) +
            ' 3.03',
          0.69,
        )
        vein(
          'M' + (1.05 + t * 0.75) + ' 6.12 Q' + (1.94 + t * 0.55) + ' 5.67 ' + (2.01 + t * 0.33) + ' 4.36',
          0.64,
        )
        vein(
          'M' + (2.19 + t * 0.41) + ' 3.12 Q' + (2.46 + t * 0.92) + ' 2.21 ' + (2.97 + t * 0.18) + ' .9',
          0.65,
        )
        vein(
          'M' + (0.6 + t * 0.89) + ' -1.04 Q' + (0.45 + t * 1.44) + ' -1.98 ' + (1.05 + t * 0.43) + ' -3.38',
          0.64,
        )
        vein(
          'M' + (1.22 + t * 0.44) + ' -3.55 Q' + (0.87 + t * 1.52) + ' -4.37 ' + (1.5 + t * 0.28) + ' -6.75',
          0.68,
        )
        if (back) {
          vein('M.04 ' + (6.92 - t * 2.31) + ' Q.4 ' + (6.05 - t * 0.6) + ' 1.51 ' + (6.04 - t * 0.36), 0.66)
          vein('M.09 ' + (4.59 - t * 2.99) + ' Q1 ' + (4.26 - t * 0.9) + ' 1.72 ' + (5.08 - t * 0.6), 0.68)
        }
      }
    }
    if (layer) {
      const color = g.getImageData(0, 0, stride, surface.height).data
      for (let i = 0; i < color.length; i += 4) results[i + layer] = color[i]
    }
  }
  return results
}

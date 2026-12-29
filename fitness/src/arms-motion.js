// Each grip and its load are derived from the same joint coordinates.
// Auxiliary views use the same rotation or compression as the main pose.
const armsDraw = (() => {
  const at = (p, dx, dy) => [p[0] + dx, p[1] + dy]
  const polar = (p, a, r) => at(p, r * Math.cos(a), r * Math.sin(a))
  const deg = (a) => (180 * a) / Math.PI
  const rotate = (p, a, s) => G(pos(...p) + ' rotate(' + deg(a) + ')', s)
  const marker = (a, b, offset = 0) => {
    const d = Math.hypot(b[0] - a[0], b[1] - a[1])
    return rotate(a, Math.atan2(b[1] - a[1], b[0] - a[0]), oval(0.39 * d, offset, 0.25 * d, 3.1, gold))
  }
  const inset = (cx, cy, r) => dot(cx, cy, r, '#fffdf6', mint)
  const label = (x, y, text) =>
    '<text x="' +
    x +
    '" y="' +
    y +
    '" text-anchor="middle" font-family="system-ui,sans-serif" font-size="14" font-weight="700" fill="' +
    ink +
    '">' +
    text +
    '</text>'
  const guide = (a, b) => line(a, b, steel, 1.6, 'stroke-dasharray="3 5"')

  // Two independent levers of the preacher machine rotate about the
  // elbow axis. The padded arc stays in contact with the upper arm.
  function preacher() {
    const hip = [127, 119],
      sh = [143, 66],
      e = [169, 88],
      a = 0.54 - 1.87 * t
    const w = polar(e, a, 34)
    const rear = (p) => at(p, 15, -5)
    const pivot = at(e, 11, 1)
    const handle = at(w, 11, 1)
    let s = floor(36, 317) + beam([57, 175], [234, 175], 7) + stack(73, 25, 149, 21 * t)
    s += beam([93, 151], [122, 173], 5) + beam([124, 173], [124, 132], 7) + beam([115, 174], [151, 88], 7)
    s +=
      beam([189, 173], pivot, 6) +
      beam(pivot, rear(pivot), 6) +
      rect(98, 131, 58, 10, 4, shorts) +
      dot(123, 148, 4, gold, ink)
    s += dbLeg(hip, [162, 119], [153, 173], true)
    s += beam(rear(pivot), rear(handle), 5, steel) + line(rear(handle), rear(w), ink, 7)
    s += arm(at(sh, 10, 0), rear(e), rear(w), 10, deep) + held(...rear(w))
    s += dbShirt(hip, sh) + dbLeg(hip, [173, 123], [183, 173])
    s += path('M135 76 Q137 68 145 72 Q161 80 177 98 Q181 103 175 107 L170 111 Q148 97 135 84Z', shorts)
    s += path('M137 78 Q155 88 173 105', 'none', steel, 2)
    s += beam(pivot, handle, 6, steel) + dot(...pivot, 7, mint, ink) + dot(...pivot, 3, gold, ink)
    s += line(handle, at(w, -3, 0), ink, 7) + arm(sh, e, w, 11) + marker(sh, e, -1) + held(...w)
    return s + arcArrow([239, 112], [260, 65], [207, 33])
  }
  function dip() {
    const hip = [149, 118],
      sh = [150, 62],
      axis = [102, 116]
    const hand = polar(axis, -0.22 + 0.3 * t, 64),
      e = elbow(sh, hand, 31.4, 1)
    const rear = (p) => at(p, 17, -5)
    const lever = (a, w) => {
      const tip = at(w, 9, 0)
      return (
        beam(a, tip, 5.5, steel) +
        dot(...a, 7, mint, ink) +
        dot(...a, 3, gold, ink) +
        line(at(w, -9, 0), tip, ink, 7) +
        dot(...tip, 3, mint, ink)
      )
    }
    let s = floor(36, 318) + beam([48, 175], [251, 175], 7) + stack(67, 26, 148, 19 * t)
    s += beam([104, 175], axis, 7) + beam([101, 121], [117, 47], 6) + beam([116, 48], [128, 132], 6)
    s +=
      beam([151, 173], [151, 132], 7) + rect(120, 47, 13, 85, 6, shorts) + rect(125, 130, 58, 10, 4, shorts)
    s +=
      dbLeg(hip, [188, 119], [192, 173], true) +
      lever(rear(axis), rear(hand)) +
      arm(at(sh, 12, -1), rear(e), rear(hand), 10, deep) +
      held(...rear(hand))
    s += dbShirt(hip, sh) + dbLeg(hip, [204, 122], [213, 173])
    s += lever(axis, hand) + arm(sh, e, hand, 11) + marker(sh, e, 1.6) + held(...hand)
    return s + arrow(247, 75, 248, 129)
  }

  // Grip points sit on the inclined sections, between the two bends.
  function ez(center, slope, scale = 1) {
    const pt = (x, dy = 0) => at(center, x * scale, (dy + slope * x) * scale)
    const point = (side) => pt(side * 18, -4)
    let s = ''
    for (const side of [-1, 1]) {
      const seg = (x, dy = 0) => pt(side * x, dy)
      const pathData =
        'M' +
        center +
        ' L' +
        seg(9) +
        ' L' +
        seg(27, -8) +
        ' L' +
        seg(37, -1) +
        ' L' +
        seg(46, -4) +
        ' L' +
        seg(62, -4)
      s += path(pathData, 'none', ink, 6.6) + path(pathData, 'none', '#d9e8df', 3.2)
      s += line(seg(12, -1.4), seg(24, -6.6), shorts, 5.6)
      s += G(
        pos(...seg(51, -4)) + ' rotate(' + deg(Math.atan(slope)) + ') scale(' + scale + ')',
        oval(-3 * side, 0, 7.2, 13.7, steel, ink) +
          oval(0, 0, 7, 13.7, '#315856', ink) +
          oval(0, 0, 4.3, 9, '#294441', steel, 1.2),
      )
      s += beam(seg(51, -4), seg(61, -4), 3.6, steel) + line(seg(58, -4), seg(59, -4), gold, 5)
    }
    return { left: point(-1), right: point(1), s }
  }
  // A fixed, larger frontal view of the grip makes pronation visible
  // even at the bottom of the rep, where the bar covers the wrists.
  function ezGrip(over) {
    let s = inset(285, 99, 63)
    for (const side of [-1, 1]) {
      s += G(
        'translate(285 87) scale(' + side + ' 1)',
        limb([24, 3], [32, 26], 14) +
          rotate([29, 17], -0.34, rect(-8, -5, 16, 10, 2, shorts) + line([-6, -1], [6, -1], gold, 2.6)) +
          path('M0 0 H10 L34 -11 L43 -3 L54 -7', 'none', ink, 9) +
          path('M0 0 H10 L34 -11 L43 -3 L54 -7', 'none', '#b6cec5', 5) +
          G(
            'translate(22 -5) rotate(-24)',
            rect(-11, -9, 22, 20, 6, skin, ink, 1.6) +
              (over
                ? path('M-9 4 H9 M-5 4 L-5 8 M0 4 V9 M5 4 V8', 'none', deep, 1.5) +
                  path('M-10 -3 Q-16 -1 -12 6 L-8 8', skin, ink, 1.5)
                : path('M-10 1 H10 M-5 -8 V1 M0 -8 V1 M5 -7 V1', 'none', deep, 1.5) +
                  path('M10 4 Q16 -2 10 -6 L5 -4 Q2 0 8 1', skin, ink, 1.5)),
          ),
      )
    }
    return s + label(285, 139, over ? '掌心向下' : '掌心斜向上')
  }
  function ezCurl() {
    const over = kind === 'ezreverse'
    const hip = [119, 110],
      sh = [120, 61],
      e = [118, 91]
    const a = 1.24 - (over ? 2.02 : 2.2) * t
    const load = ez(polar(e, a, 30), -0.14, 1.09)
    const near = at(e, -16, 0),
      far = at(e, 16, -5)
    let s = floor(37, 195) + dbLeg(hip, [135, 138], [140, 173], true)
    s += arm([132, 59], far, load.right, 10, deep) + dbShirt(hip, sh) + dbLeg(hip, [106, 140], [105, 173])
    s +=
      arm([106, 63], near, load.left, 11) + (over ? marker(near, load.left) : marker([106, 63], near, -1))
    s += load.s + held(...load.left) + held(...load.right) + ezGrip(over)
    return s + arcArrow([48, 121], [27, 77], [68, 45])
  }
  function ezTriceps() {
    const sh = [145, 121],
      hip = [204, 121],
      a = -1.64 - 1.17 * t
    const e = [143, 88],
      load = ez(polar(e, a, 33), 0.12, 1.14)
    const near = at(sh, 18, 2),
      far = at(sh, -18, -2)
    const nearE = at(e, 20, 2),
      farE = at(e, -20, -2)
    let s = floor(37, 314) + dbBench(97, 137, 129)
    s += dbLeg(hip, [240, 119], [230, 173], true) + arm(far, farE, load.left, 10, deep)
    s +=
      dbShirt(hip, sh) +
      dbLeg(hip, [251, 122], [255, 173]) +
      arm(near, nearE, load.right, 11) +
      marker(near, nearE, 1)
    s += load.s + held(...load.left) + held(...load.right)
    return s + arcArrow([121, 15], [59, 7], [28, 48])
  }
  function bandCurl() {
    const a = 1.27 - 2.38 * t
    let s =
      floor(59, 301) + line([150, 180], [210, 180], ink, 5) + line([150, 180], [210, 180], '#ec8253', 2.4)
    for (const side of [-1, 1]) {
      const hip = [180 + side * 9, 111],
        knee = [180 + side * 15, 141],
        ankle = [180 + side * 19, 172]
      s +=
        limb(hip, knee, 15) +
        limb(knee, ankle, 12) +
        dot(...knee, 5, skin) +
        G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0))
      s +=
        limb(hip, at(hip, 3 * side, 16), 20, shorts) +
        line([180 + 17 * side, 112], [180 + 20 * side, 127], gold, 2.4)
    }
    s +=
      limb([180, 48], [180, 64], 10) +
      path(
        'M165 58 Q152 59 156 73 L163 94 L162 111 L198 111 L197 94 L204 73 Q208 59 195 58 L188 56 Q180 65 172 56Z',
        jersey,
      ) +
      rect(161, 106, 38, 10, 3, shorts) +
      line([163, 105], [197, 105], mint, 2.5) +
      head(180, 39, 0.91, 0, true)
    for (const side of [-1, 1]) {
      const sh = [180 + 22 * side, 65],
        e = [180 + 27 * side, 93],
        w = at(e, side * 15 * Math.cos(a), 30 * Math.sin(a))
      const anchor = [180 + 30 * side, 180],
        tip = at(w, side * 4, 0)
      s += arm(sh, e, w, 11) + marker(sh, e, side)
      s +=
        beam(anchor, tip, 3.4, '#ec8253') +
        line(at(w, -side * 8, -2), at(w, side * 8, 1), ink, 6) +
        held(...w)
      s += arcArrow([180 + 67 * side, 130], [180 + 87 * side, 91], [180 + 64 * side, 54])
    }
    return s
  }
  function hammer() {
    const hip = [141, 110],
      sh = [140, 62],
      e = [141, 90],
      a = 0.86 - 1.92 * t
    const near = polar(e, a, 31),
      far = at(near, 19, -5)
    const anchor = [226, 163]
    let s = floor(53, 310) + pulley(...anchor)
    s += dbLeg(hip, [154, 141], [158, 173], true) + arm([155, 59], [160, 85], far, 10, deep)
    s += dbShirt(hip, sh) + dbLeg(hip, [131, 142], [126, 173])
    s += arm(sh, e, near, 11) + marker(e, near)
    // Keep the rope in tension and draw its two rubber end stops
    // beyond the thumb side of each closed hand.
    const mid = mixPt(near, far, 0.5),
      join = mixPt(mid, anchor, 27 / Math.hypot(anchor[0] - mid[0], anchor[1] - mid[1]))
    s += line(join, anchor, ink, 2.4)
    for (const w of [far, near]) {
      const stop = mixPt(join, w, 1.31)
      s += line(join, stop, ink, 5) + dot(...stop, 4, steel, ink)
      s += rotate(w, a, rect(-6, -6, 12, 12, 4, skin) + rect(0, -7, 8, 5, 2.5, skin, ink, 1.4))
    }
    return s + dot(...join, 3.9, gold, ink) + arcArrow([83, 118], [68, 77], [104, 43])
  }

  function wrist() {
    const hip = [73, 119],
      sh = [101, 74],
      e = [99, 105],
      w = [135, 105]
    const a = 0.3 - 0.85 * t,
      hand = polar(w, a, 12),
      rear = (p) => at(p, 14, -5)
    let s = floor(19, 189) + dbBench(30, 131, 74)
    s += dbLeg(hip, [138, 116], [149, 173], true)
    s += arm(at(sh, 10, 0), rear(e), rear(w), 10, deep) + limb(rear(w), rear(hand), 8, deep)
    s += dbShirt(hip, sh) + dbLeg(hip, [126, 120], [128, 173])
    s += arm(sh, e, w, 11) + marker(e, w, -1) + limb(w, hand, 8)
    const point = (k) => at(hand, k, -k * 0.36)
    s += beam(point(-23), point(36), 3.5, '#dde9e2')
    for (const n of [-25, 31]) {
      s += beam(point(n), point(n + 8), 6, steel) + line(point(n + 3), point(n + 4), gold, 5)
    }
    s += held(...rear(hand)) + held(...hand) + guide([172, 114], [209, 113]) + inset(268, 98, 70)
    const grip =
      path('M-6 -8 L8 -10 Q17 -17 29 -11 L35 5 Q34 15 22 15 L-6 9Z', skin) +
      rotate([23, 0], -0.34 - a, beam([-24, 0], [24, 0], 7, '#c0d0cb')) +
      path('M7 0 Q9 -7 14 -6 L32 1 Q37 3 34 9 L31 13 Q25 18 16 14 L8 10', skin) +
      path('M15 0 L13 8 M22 3 L20 11 M28 5 L26 13', 'none', deep, 1.7) +
      path('M-3 0 Q7 -12 14 -10 L23 -8 Q28 -3 22 -1 L13 -2 L9 3', skin)
    s +=
      path('M208 85 L245 89 L245 107 L208 111', skin) +
      oval(222, 93, 11, 4, gold) +
      rotate([245, 97], a, grip) +
      rect(228, 86, 10, 24, 3, shorts) +
      line([232, 88], [232, 108], gold, 2)
    return s + arcArrow([305, 124], [328, 92], [299, 62]) + label(268, 151, '掌心向上')
  }

  function spring() {
    // The rear handle rests against the palm. All four fingertips move
    // with the closing front handle while the spring stays above the hand.
    const a = 0.34 - 0.36 * t
    const x = (y) => 10 + y * Math.sin(a)
    const handle = (origin, angle) =>
      rotate(
        origin,
        angle,
        beam([0, 3], [0, 22], 4, steel) +
          rect(-7, 17, 14, 70, 5, shorts) +
          line([-5, 23], [5, 23], gold, 3) +
          line([-5, 81], [5, 81], mint, 2.3) +
          path('M-4 34 H4 M-4 43 H4 M-4 52 H4 M-4 61 H4 M-4 70 H4', 'none', steel, 1.4),
      )
    let s = path(
      'M-74 35 L-44 33 Q-33 16 -10 21 L' +
        [x(32) + 5, 30] +
        ' L' +
        [x(69) + 5, 69] +
        ' Q8 84 -32 73 L-74 71',
      skin,
    )
    s += rect(-59, 31, 14, 43, 4, shorts) + line([-53, 34], [-53, 71], gold, 3)
    s += handle([-10, 0], 0.12) + handle([10, 0], -a)
    s +=
      dot(0, 0, 12, steel, ink) +
      dot(0, 0, 7, '#fffdf6', ink) +
      path('M-8 6 A10 10 0 1 1 8 6', 'none', mint, 1.7)
    for (let i = 0; i < 4; i++) {
      const y = 34 + i * 11.3,
        xx = x(y)
      s += rotate(
        [xx, y],
        -a,
        rect(-11 + i, -6, 25 - i, 12, 5.8, skin, ink, 1.5) + line([-4 + i, -3], [-4 + i, 2], deep, 1.4),
      )
    }
    s += path('M-39 43 Q-35 26 -22 24 L-8 26 Q-1 28 -4 35 Q-7 40 -18 36 L-21 42 Q-19 52 -31 57', skin)
    return s + path('M-11 28 Q-8 31 -11 35', 'none', deep, 1.5)
  }
  function grip() {
    const hip = [96, 109],
      sh = [101, 60],
      e = [102, 90],
      w = [134, 89]
    let s = floor(34, 174) + dbLeg(hip, [109, 141], [113, 173], true)
    s += arm([108, 60], [116, 88], [122, 114], 10, deep) + held(122, 114)
    s += dbShirt(hip, sh) + dbLeg(hip, [86, 141], [81, 173]) + arm(sh, e, w, 11) + marker(e, w)
    const shape = spring()
    s += G('translate(148 78) scale(.23)', shape)
    s += guide([163, 87], [212, 87]) + inset(258, 99, 80) + G('translate(258 53)', shape)
    return s + arrow(314, 70, 287, 70)
  }
  return {
    preachercurl: preacher,
    ezcurl: ezCurl,
    bandcurl: bandCurl,
    eztriceps: ezTriceps,
    dipmachine: dip,
    bbwrist: wrist,
    ropehammer: hammer,
    ezreverse: ezCurl,
    grip,
  }
})()

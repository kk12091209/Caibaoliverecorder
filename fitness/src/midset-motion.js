// Floor exercises. When alternating sides the second half passes through
// neutral before reaching the opposite side. Thumbnails use the same poses.
const midsetDraw = (() => {
  const pi = Math.PI
  const pair = returning ? 2 * t - 1 : t
  const add = (p, x, y) => [p[0] + x, p[1] + y]
  const theta = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0])
  const ray = (p, a, r, d = 0) => add(p, Math.cos(a) * r - Math.sin(a) * d, Math.sin(a) * r + Math.cos(a) * d)
  const deg = (a) => (a * 180) / pi
  const local = (p, a, s) => G(pos(...p) + ' rotate(' + deg(a) + ')', s)
  const mat = () => floor(14, 346) + rect(22, 175, 316, 5, 2, jersey, ink, 1.4)
  const foam = () => rect(19, 8, 322, 190, 16, '#e3eee7', '#bed5c9', 1.4)
  const hint = (start, mid, end) => (returning ? arcArrow(end, mid, start) : arcArrow(start, mid, end))
  const armHand = (s, e, w, a = 0, far = false) =>
    arm(s, e, w, far ? 10 : 11, far ? deep : skin) + palm(...w, a)
  function leg(h, k, f, rot, far = false) {
    const col = far ? deep : skin
    const hem = mixPt(h, k, 0.45)
    return (
      limb(h, k, far ? 14 : 16, col) +
      limb(k, f, far ? 11 : 13, col) +
      dot(...k, far ? 5.6 : 6.3, col) +
      limb(h, hem, far ? 19 : 21, shorts) +
      local(hem, theta(h, k), line([0, -9], [0, 9], gold, 2.6)) +
      (rot === null ? '' : shoe(...f, rot))
    )
  }
  function body(h, c, s, neck = theta(h, s), offset = 1) {
    const angle = theta(h, s)
    const face = ray(s, neck, 25)
    const spine = 'M' + h + 'Q' + c + ' ' + s
    const patch =
      'M' +
      ray(h, angle, 12, 8 * offset) +
      'Q' +
      ray(c, angle, 0, 8 * offset) +
      ' ' +
      ray(s, angle, -16, 8 * offset)
    return (
      limb(s, face, 10) +
      path(spine, 'none', ink, 29) +
      path(spine, 'none', jersey, 25) +
      path(patch, 'none', gold, 6) +
      local(h, angle, rect(-9, -13, 14, 26, 4, shorts) + line([6, -11], [6, 11], mint, 2.5)) +
      head(...face, 0.92, deg(neck) + 90)
    )
  }

  // Raising a straight leg rotates the entire chain at the hip. The four
  // curls instead flex the upper spine, with an independent reach path.
  function lying() {
    const touch = kind === 'toetouch',
      reach = kind === 'curlreach',
      tuck = kind === 'tuckup',
      v = kind === 'vup',
      flutter = kind === 'flutter'
    const h = [v ? 190 : 170, 160]
    const lift = v ? 1.02 * t : tuck ? 0.48 * t : touch ? 0.48 * t : reach ? 0.4 * t : 0
    const c = ray(h, pi + lift * (v ? 0.8 : 0.35), 34)
    const s = ray(c, pi + lift * (v ? 1.2 : 1.62), 39)
    const neck = pi + lift * 1.15
    const drawLeg = (far) => {
      const p = add(h, far ? 8 : 0, far ? -4 : 0)
      let k, f, rot
      if (reach) {
        k = add(p, 36, -51)
        f = add(p, 71, 7)
        rot = 0
      } else if (tuck) {
        k = ray(p, -0.16 - 1.85 * t, 56)
        f = ray(k, -0.16 + 0.19 * t, 56)
        rot = -45 + 12 * t
      } else {
        const a = touch
          ? -1.53
          : v
            ? -0.01 - 1.18 * t
            : flutter
              ? -0.32 + (far ? -1 : 1) * 0.24 * pair
              : -0.14 - 1.33 * t
        k = ray(p, a, 57)
        f = ray(p, a, 114)
        rot = touch ? -146 : deg(a) - (flutter || v ? 14 : 50)
      }
      return leg(p, k, f, rot, far)
    }
    const drawArm = (far) => {
      const shoulder = add(s, far ? 5 : 0, far ? -5 : 0)
      const a = v
        ? pi + 0.17 + 2.39 * t
        : touch
          ? -1.5 + 0.57 * t
          : reach
            ? -0.22 - 0.06 * t
            : tuck
              ? 0.06 - 0.15 * t
              : 0.12
      const length = reach ? 72 + 9 * t : touch ? 76 : v ? 76 : tuck ? 70 : 67
      const w = ray(shoulder, a, length)
      return armHand(shoulder, ray(shoulder, a, length * 0.5, reach ? -4 : 0), w, deg(a), far)
    }
    let pic =
      mat() +
      drawLeg(true) +
      drawArm(true) +
      (v && t < 0.44 ? drawArm(false) : '') +
      body(h, c, s, neck) +
      drawLeg(false) +
      (v && t < 0.44 ? '' : drawArm(false))
    if (flutter) {
      const flip = returning ? -1 : 1
      return (
        pic +
        hint([315, 111 - 22 * flip], [321, 111], [315, 111 + 22 * flip]) +
        hint([246, 60 + 17 * flip], [240, 60], [246, 60 - 17 * flip])
      )
    }
    if (reach) return pic + arcArrow([113, 101], [140, 79], [172, 82])
    if (touch) return pic + arcArrow([48, 127], [45, 100], [64, 77])
    if (tuck) return pic + arcArrow([51, 116], [61, 73], [96, 68]) + arcArrow([313, 95], [297, 48], [252, 43])
    if (v) return pic + arcArrow([36, 74], [53, 26], [98, 19]) + arcArrow([332, 94], [323, 44], [292, 31])
    return pic + arcArrow([308, 112], [307, 42], [225, 24])
  }

  function lyingTurn() {
    const roll = kind === 'kneeroll'
    const flex = Math.abs(pair)
    const shsign = roll ? 0 : pair
    const mid = [109 + 12 * Math.abs(shsign), 103 + 13 * shsign]
    const face = add(mid, -28, shsign * 10)
    const sh = (d) => add(mid, -d * 14 * shsign, d * (23 - 3 * Math.abs(shsign)))
    let pic = foam() + limb(mid, face, 12)
    const trunk =
      'M' + sh(-1) + ' Q148 86 177 86 L177 120 Q148 120 ' + sh(1) + ' Q' + add(mid, -15, 0) + ' ' + sh(-1) + 'Z'
    pic += path(trunk, jersey)
    for (const d of [-1, 1]) {
      const rib = mixPt(sh(d), [168, 103 + d * 9], 0.36)
      pic += line(rib, [154, 103 + d * 11], gold, 6)
    }
    pic += rect(166, 85, 22, 36, 6, shorts) + line([165, 87], [165, 119], mint, 2.7)
    const order = pair > 0 ? [1, -1] : [-1, 1]
    for (const d of order) {
      const pivot = [181, 103 + d * 10]
      const k = [211 + 4 * flex, 103 + d * (roll ? 10 : 14) + (roll ? 47 * pair : 0)]
      const f = [247, 103 + d * (roll ? 10 : 16) + (roll ? 6 * pair : 0)]
      pic += local(
        f,
        roll ? 0.32 * pair : d * 0.14,
        rect(-10, -8, 34, 16, 6, shorts) + line([8, -6], [8, 6], gold, 2.7),
      )
      pic += leg(pivot, k, f, null, roll && pair * d > 0) + dot(...k, 8, skin, ink)
    }
    pic += head(...face, 1, -90 - 24 * shsign, true)
    for (const d of [-1, 1]) {
      const p = sh(d)
      if (roll) {
        const w = [111, 103 + 68 * d]
        pic += armHand(p, mixPt(p, w, 0.5), w, d * 89)
      } else {
        const active = Math.max(0, -d * pair)
        const e = [100 + 49 * active, 103 + d * (49 - 41 * active) + 15 * pair]
        const w = add(face, -d * 7 * pair, 16 * d)
        pic += arm(p, e, w, 11) + held(...w)
      }
    }
    if (roll) return pic + hint([281, 103 - 55 * pair], [323, 102], [281, 103 + 55 * (returning ? -1 : 1)])
    const d = returning ? 1 : -1
    return pic + hint([89, 103 + 67 * d], [143, 103 + 78 * d], [183, 103 + 33 * d])
  }

  // Frontal three-quarter projection of the seated torso. The stance
  // is fixed and the joined hands travel around the spinal axis.
  function seated() {
    const center = [148, 91]
    const sh = (d) => add(center, d * (24 - 6 * Math.abs(pair)) + 18 * pair, d * 8 * pair)
    const h = [178, 155]
    const a = sh(-1),
      b = sh(1)
    const chin = add(center, 17 * pair - 8, -26)
    let pic = mat() + limb(center, chin, 12)
    pic += path('M' + a + ' Q' + add(center, 0, -13) + ' ' + b + ' L199 155 L158 155 Z', jersey)
    for (const d of [-1, 1]) pic += line(mixPt(sh(d), add(h, 16 * d, 0), 0.36), add(h, 13 * d, -15), gold, 5)
    pic += rect(156, 147, 45, 27, 8, shorts) + line([158, 148], [196, 148], mint, 3)
    pic += head(...chin, 0.97, 10 * pair, true)
    for (const d of [1, -1]) {
      const hip = add(h, d * 10, 6)
      const k = [215 + d * 19, 127 - d * 7]
      const f = [241 + d * 23, 167 - d * 2]
      pic += leg(hip, k, f, -18, d === 1)
    }
    for (const d of pair > 0 ? [1, -1] : [-1, 1]) {
      const w = add(center, 14 + d * 3 + 49 * pair, 12 + 8 * Math.abs(pair))
      const e = mixPt(sh(d), w, 0.52)
      pic += arm(sh(d), add(e, d * 7, 18 - 7 * Math.abs(pair)), w, 11) + held(...w)
    }
    const start = returning ? 1 : -1
    return pic + hint([156 + start * 67, 48], [152, -9], [156 - start * 67, 48])
  }

  // Supporting palms or elbows stay planted during floor transitions.
  // Raise one forearm at a time during the up-down plank.
  function braced() {
    const high = kind === 'highplank',
      bear = kind === 'bearhold',
      low = kind === 'kneeplank'
    const foot = [40, 154]
    const farStep = Math.min(1, t / 0.64)
    const nearStep = Math.max(0, (t - 0.36) / 0.64)
    const lift = (farStep + nearStep) / 2
    const sh = high ? [222, 94] : bear ? [222, 95] : low ? [196 + 28 * t, 128 - 1 * t] : [224, 129 - 38 * lift]
    const h = high
      ? [151, 106 + 11 * t]
      : bear
        ? [149, 106 - 10 * t]
        : low
          ? [131 + 20 * t, 112 + 37 * t]
          : mixPt(foot, sh, 0.59)
    const drawLeg = (far) => {
      const p = add(h, far ? 7 : 0, far ? -4 : 0)
      const stage = far ? farStep : nearStep
      let f,
        k,
        angle = 72
      if (bear) {
        k = [151, 165 - 11 * t]
        f = [92, 154]
      } else if (low) {
        k = [94, 165]
        f = [40, 166]
        angle = 180
      } else if (high) {
        f = [89 - 49 * stage, 154 - 7 * Math.sin(pi * stage)]
        k = elbow(h, f, 58.4, -1)
        k[1] = Math.min(165, k[1])
      } else {
        f = foot
        k = mixPt(h, f, 0.51)
      }
      const offset = (q) => add(q, far ? 7 : 0, far ? -4 : 0)
      return leg(p, offset(k), offset(f), angle, far)
    }
    const drawArm = (far) => {
      const step = far ? farStep : nearStep
      const alt = high || bear
      const base = add(sh, far ? 10 : 0, far ? -4 : 0)
      const support = add([224, 168], far ? 11 : 0, far ? -4 : 0)
      const wrist = add(support, alt ? 0 : low ? 39 : 39 * (1 - step), 2)
      const e = alt ? mixPt(base, wrist, 0.5) : low ? support : elbow(base, wrist, 39.54, 1)
      return armHand(base, e, wrist, 0, far)
    }
    let s =
      mat() +
      drawLeg(true) +
      drawArm(true) +
      body(h, mixPt(h, sh, 0.5), sh, low ? -0.04 : theta(h, sh)) +
      drawLeg(false) +
      drawArm(false)
    if (high) s += arrow(100, 118, 47, 118)
    else if (bear) s += arrow(181, 157, 181, 126)
    else if (low) s += arcArrow([145, 77], [167, 75], [192, 90])
    else s += arrow(298, 135, 298, 85)
    return s
  }

  // Shoulder taps and mountain climbers cross the centre line in plan view.
  // For the climber use a view from below so the near knee stays visible.
  function faceDown() {
    const climb = kind === 'crossclimb',
      tap = kind === 'tapplank'
    const hip = [148, 103],
      sh = [226, 103]
    let s = foam(),
      under = ''
    for (const sign of pair < 0 ? [-1, 1] : [1, -1]) {
      const active = climb ? Math.max(0, -sign * pair) : 0
      const p = add(hip, 0, sign * 10)
      const spread = climb ? 14 : tap ? 24 : 10 + 51 * t
      const run = climb ? 104 : Math.sqrt(105 ** 2 - (spread - 10) ** 2)
      const f = [148 - run + 102 * active, 103 + sign * (spread - 55 * active)]
      const k = add(mixPt(p, f, 0.51), active * 52, -sign * 18 * active)
      under += local(
        f,
        sign * ((-0.52 * (spread - 10)) / 50 - 0.35 * active),
        rect(-15, -7, 24, 14, 6, shorts) + line([-9, -5], [-9, 5], mint, 2.7),
      )
      under += leg(p, k, f, null)
    }
    s +=
      path('M145 86 Q182 85 210 78 Q237 70 235 103 Q237 136 210 128 Q182 121 145 120 Z', jersey) +
      rect(135, 83, 23, 40, 6, shorts) +
      line([159, 87], [159, 119], mint, 2.6)
    for (const d of [-1, 1]) {
      s += line([168, 103 + 14 * d], [197, 103 + 18 * d], gold, 4)
    }
    for (const d of pair > 0 ? [-1, 1] : [1, -1]) {
      const shoulder = add(sh, 0, d * 23)
      const active = tap ? Math.max(0, d * pair) : 0
      const e = add(sh, -6 - 25 * active, d * (30 - 14 * active))
      const hand = add(sh, 13 - 15 * active, d * (42 - 64 * active))
      s += armHand(shoulder, e, hand, d * (-15 - 62 * active), false)
    }
    s += (climb ? head(252, 103, 1, 90, true) : crown(253, 103, -90)) + under
    if (climb || tap) {
      const d = returning ? -1 : 1
      s += tap
        ? hint([284, 103 + d * 41], [314, 103], [284, 103 - d * 41])
        : hint([104, 103 + d * 68], [171, 103 + d * 82], [208, 103 + d * 48])
    } else {
      for (const d of [-1, 1]) s += arrow(34, 103 + 32 * d, 39, 103 + 68 * d)
    }
    return s
  }

  function lateral() {
    const dip = kind === 'sidedip'
    const ankle = [65, 166]
    const h = [164, 130 + (dip ? 25 * t : 0)]
    const bottom = [239, 132]
    const angle = theta(h, bottom) - Math.atan2(18, 75)
    const top = ray(h, angle, 74, -18)
    let s = mat() + armHand(bottom, [239, 168], [211, 170], 180, true)
    for (const d of [0, 1]) {
      const p = add(h, 0, -d * 9)
      const f = add(ankle, 2 * d, -d * 13)
      s += leg(p, mixPt(p, f, 0.5), f, null, !d)
      s += local(f, theta(ankle, h), rect(-8, -6, 16, 13, 5, shorts) + line([-5, -4], [-5, 4], mint, 2.5))
    }
    s += local(
      h,
      angle,
      limb([73, 0], [89, 0], 10) +
        path('M0 -15 L25 -14 L64 -22 Q80 -25 79 -12 L78 13 Q78 22 66 21 L27 14 L0 16Z', jersey) +
        path('M9 12 L10 4 Q24 5 47 10 L53 16 Q31 12 9 12Z', gold, ink, 1.3) +
        rect(-11, -15, 15, 31, 6, shorts) +
        line([5, -13], [5, 13], mint, 2.7) +
        (dip ? head(98, 0, 1, 90, true) : head(98, 0, 1, 90 + 12 * t, t < 0.52)),
    )
    if (dip) {
      const hand = ray(h, angle, 13, -13)
      return s + arm(top, ray(h, angle, 49, -38), hand, 11) + held(...hand) + arrow(115, 80, 115, 117)
    }
    const shoulder = add(top, 0, 18 * t)
    const a = -pi * 0.5 - 2.28 * t
    const f = ray(shoulder, a, 73 - 18 * Math.sin(pi * t) - 15 * t)
    const e = add(mixPt(shoulder, f, 0.5), 8 * t, -9 * Math.sin(pi * t) + 8 * t)
    s += armHand(shoulder, e, f, deg(a))
    return s + arcArrow([172, 37], [119, 40], [146, 91])
  }

  // Opposite reaching hand and knee fold towards one another. The other
  // shin and supporting palm stay on the same two points on the mat.
  function dog() {
    const h = [141 + 2 * t, 104 - 19 * t],
      sh = [210 - 4 * t, 104 - 9 * t]
    const base = [205, 170]
    const reach = add(sh, 6, -4)
    const e = ray(reach, 2.31 * t, 39)
    const w = ray(e, 0.95 * Math.sin(t * pi) - 0.44 * t, 34)
    const k = ray(h, pi - 2.28 * t, 56)
    const f = ray(k, pi + 0.08 * t, 55)
    const neck = theta(h, sh) + 0.61 * t
    return (
      mat() +
      leg(h, [141, 165], [86, 166], 180, true) +
      armHand(reach, e, w, deg(theta(e, w)), true) +
      body(h, add(mixPt(h, sh, 0.5), 0, -25 * t), sh, neck, -1) +
      leg(h, k, f, 180 - 32 * t) +
      armHand(sh, mixPt(sh, base, 0.5), base) +
      arcArrow([67, 71], [95, 37], [129, 50]) +
      arcArrow([272, 69], [254, 37], [226, 47])
    )
  }
  return {
    curlreach: lying,
    toetouch: lying,
    tuckup: lying,
    vup: lying,
    legup: lying,
    flutter: lying,
    crosscrunch: lyingTurn,
    twistfloor: seated,
    kneeroll: lyingTurn,
    highplank: braced,
    kneeplank: braced,
    tapplank: faceDown,
    plankup: braced,
    plankjack: faceDown,
    bearhold: braced,
    sidedip: lateral,
    sidethread: lateral,
    crossclimb: faceDown,
    slowdog: dog,
  }
})()

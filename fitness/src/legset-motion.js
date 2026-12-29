// Lower-body drills. The sole or the ball of the foot stays at ground
// level as the leg folds. Frontal views make the stance width visible.
const legsetDraw = (() => {
  const { PI, sin, cos, hypot, atan2 } = Math
  const plus = (p, x, y) => [p[0] + x, p[1] + y]
  const ray = (p, a, r, n = 0) => plus(p, r * cos(a) - n * sin(a), r * sin(a) + n * cos(a))
  const bearing = (p, q) => atan2(q[1] - p[1], q[0] - p[0])
  const local = (p, a, s) => G(pos(...p) + ' rotate(' + (180 * a) / PI + ')', s)
  const ease = (x) => {
    x = Math.max(0, Math.min(1, x))
    return x * x * (3 - 2 * x)
  }
  const wall = (x) => rect(x, 22, 14, 158, 3, '#cfdfd6', steel, 1.7)
  const mark = (a, b, d, n) => local(mixPt(a, b, d), bearing(a, b), oval(0, n, 7.6, 3.1, gold))
  // Arrows that follow an advancing foot point forward even on step 3.
  const cue = (a, b) => (returning ? arrow(...b, ...a) : arrow(...a, ...b))
  const hand = (s, e, w, far = false) => arm(s, e, w, far ? 9 : 10.5, far ? deep : skin) + held(...w)
  function leg(hip, knee, ankle, far = false, pitch = 0, zone = '') {
    const c = far ? deep : skin,
      hem = mixPt(hip, knee, 0.44)
    let s = limb(knee, ankle, far ? 10 : 12, c) + limb(hip, knee, far ? 13 : 15, c) + dot(...knee, 5, c)
    s +=
      limb(hip, hem, far ? 18 : 20, shorts) +
      local(hem, bearing(hip, knee), line([0, -8.7], [0, 8.7], gold, 2.6))
    if (zone === 'quad' || zone === 'ham') s += mark(hip, knee, 0.74, zone === 'quad' ? -3 : 3)
    if (zone === 'calf' || zone === 'shin') s += mark(knee, ankle, 0.4, zone === 'calf' ? 2.6 : -2.6)
    if (zone === 'glute') s += oval(hip[0] - 3, hip[1] + 1, 6, 5.5, gold, ink, 1.25)
    if (zone === 'adductor') s += mark(hip, knee, 0.69, ankle[0] < hip[0] ? -3 : 3)
    return s + (typeof pitch === 'string' ? pitch : shoe(...ankle, (180 * pitch) / PI))
  }
  function body(hip, sh, look = 0, grounded = false) {
    const len = hypot(hip[0] - sh[0], hip[1] - sh[1]),
      tilt = bearing(hip, sh) + PI / 2
    return local(
      hip,
      tilt,
      limb([0, -len + 4], [0, -len - 9], 9) +
        G(
          'scale(1 ' + len / 55 + ')',
          path('M-11 2Q-9 -18 -14 -39Q-19 -59 -4 -59L7 -57Q20 -52 16 -40L11 -2L11 3Z', jersey) +
            path('M-10 -40 Q-6 -25 -8 -13', 'none', '#5f9d88', 2) +
            line([-11, -5], [10, -5], mint, 2.7) +
            rect(-13, -2, 27, 13, 5, shorts),
        ) +
        (grounded ? '' : head(1, -len - 17, 0.84, (180 * (look - tilt)) / PI)),
    )
  }
  const frontShoe = (p, side, k = 1) => G(pos(...p) + ' scale(' + side * k + ' 1)', shoe(0, 0))
  function front(hip, k = 1, hands = true) {
    let s =
      limb([0, -58], [0, -44], 10) +
      path('M-16 1L-16 -11L-23 -37Q-25 -49 -9 -51Q0 -41 9 -51Q25 -49 23 -37L16 -11L16 1Z', jersey) +
      line([-16, -5], [16, -5], mint, 2.6) +
      rect(-18, -2, 36, 11, 4, shorts) +
      head(0, -68, 0.86, 0, true)
    if (hands) for (const side of [-1, 1]) s += hand([18 * side, -44], [29 * side, -21], [4 * side, -37])
    return G(pos(...hip) + ' scale(1 ' + k + ')', s)
  }
  // A positive shoe pitch rocks around the toes. Negative pitch keeps
  // the heel in contact instead. The resulting point is the ankle.
  const foot = (x, a = 0, lift = 0) => {
    const pivot = a > 0 ? 20 : -6
    return ray([x + pivot, 180 - lift], a, -pivot, -7)
  }
  function widthSquat() {
    const wide = kind === 'sumofree',
      start = wide ? 108 : 100,
      half = wide ? 50 : 10
    const hip = [180, start + (wide ? 28 : 26) * t]
    let s = floor(53, 307) + front(hip, 1 - 0.17 * t)
    for (const d of [-1, 1]) {
      const h = plus(hip, d * (wide ? 11 : 10), 0),
        a = [180 + d * half, 173]
      const knee = wide ? [180 + d * (32 + 22 * t), 140 - 4 * t] : [180 + d * (10 + t), 137 + 3 * t]
      s += leg(h, knee, a, false, frontShoe(a, d, wide ? 0.93 : 0.59), wide ? 'adductor' : '')
      if (!wide) s += oval(knee[0], knee[1] - 8, 3.1, 6, gold)
    }
    if (!wide) {
      // The frontal view shows the small gap between shoes. A secondary
      // sagittal projection shows hip depth when the thighs foreshorten.
      const a = [0, 0],
        k = ray(a, -PI / 2 + 0.05 + 0.44 * t, 36)
      const h = ray(k, -PI / 2 - 0.1 - 1.28 * t, 37),
        sh = ray(h, -PI / 2 + 0.04 + 0.54 * t, 49)
      const profile =
        body(h, sh, 0.19 * t) + leg(h, k, a, false, 0, 'quad') + hand(sh, plus(sh, 0, 24), plus(sh, 23, 6))
      s += rect(44, 50, 84, 120, 12, '#e3eee6', mint, 1.5) + G('translate(81 155) scale(.57)', profile)
    }
    s += arrow(265, 73, 265, 118)
    if (arrows) {
      const x = wide ? 49 : 13
      s += line([180 - x, 190], [180 + x, 190], steel, 1.9)
      for (const d of [-1, 1]) s += line([180 + x * d, 186], [180 + x * d, 194], steel, 2)
    }
    return s
  }
  function powerSquat() {
    const jump = kind === 'squatjump',
      heel = kind === 'squatcalf'
    const q = jump ? 1 - ease(t / 0.78) : heel ? (returning ? 0 : 1 - ease(t / 0.85)) : t
    const lift = jump ? Math.max(0, (t - 0.68) / 0.32) : 0
    const pitch = jump ? 0.38 * lift : heel ? 0.49 * (returning ? t : ease((t - 0.66) / 0.34)) : 0
    const ankle = foot(179, pitch, 17 * lift * (2 - lift))
    const knee = ray(ankle, -PI / 2 + 0.05 + 0.42 * q + 0.08 * lift, 36)
    const hip = ray(knee, -PI / 2 - 0.09 - (jump ? 1.08 : 1.32) * q - 0.08 * lift, 37)
    const sh = ray(hip, -PI / 2 + 0.035 + 0.56 * q, 49)
    const swing = jump ? 2.5 - 3.22 * (1 - q) : 0.03
    const e = jump ? ray(sh, swing + 0.4, 25) : plus(sh, 0, 24)
    const w = jump ? ray(e, swing - 0.3, 25) : plus(sh, 23, 6)
    let s =
      leg(hip, plus(knee, -11, -3), plus(ankle, -12, -3), true, pitch) +
      body(hip, sh, 0.21 * q) +
      leg(hip, knee, ankle, false, pitch, heel ? 'calf' : 'quad') +
      hand(sh, e, w)
    if (jump) {
      s = G(pos(180, 181) + ' scale(.84) ' + pos(-180, -181), s) + arrow(103, 139, 103, 66)
      if (lift > 0.05 && arrows)
        s += line([155, 164], [148, 169], orange, 2.2) + line([208, 165], [216, 168], orange, 2.2)
    } else if (heel) {
      s = G(pos(180, 181) + ' scale(.93) ' + pos(-180, -181), s)
      s += returning ? arrow(135, 169, 135, 140) : arrow(106, 147, 106, 85) + arrow(139, 169, 139, 139)
    } else {
      s += arrow(103, 73, 103, 122)
      if (t > 0.94)
        s +=
          dot(256, 111, 14, '#f0f7ed', ink) +
          line([253, 106], [253, 116], orange, 3.2) +
          line([259, 106], [259, 116], orange, 3.2)
    }
    return floor(53, 309) + s
  }
  function lunge() {
    const advancing = kind === 'walklunge' && returning
    // The heel of the rear foot rises about its toe, then the rear foot
    // travels up to the front one on walking lunges only.
    const reach = Math.sin((t * PI) / 2)
    const bend = ease(t)
    const f = advancing ? 230 : 128 + 102 * reach
    const r = advancing ? 225 - 102 * reach : 123
    const pitch = 0.94 * reach
    const moving = 12 * sin(PI * t)
    const lead = foot(f, 0, advancing ? 0 : moving),
      rear = foot(r, pitch, advancing ? moving : 0)
    const hip = [advancing ? 227 - 34 * bend : 127 + 66 * bend, 101 + 36 * bend]
    const sh = ray(hip, -PI / 2 + 0.03 + 0.16 * bend, 49)
    let s = floor(42, 324) + leg(hip, elbow(hip, rear, 36.6, -1), rear, true, pitch) + body(hip, sh, 0.04)
    s +=
      leg(hip, elbow(hip, lead, 36.6, -1), lead, false, 0, 'quad') + hand(sh, plus(sh, 2, 24), plus(sh, 24, 6))
    if (advancing) s += cue([65, 123], [119, 123])
    else s += arrow(252, 151, 298, 151)
    return s + arrow(272, 63, 272, 110)
  }
  function lateral() {
    const cross = kind === 'curtsy'
    const reach = ease(t * 1.45),
      bend = ease((t - 0.24) / 0.76)
    const hip = [180 + (cross ? 13 : 39) * bend, 101 + (cross ? 24 : 16) * bend]
    const left = plus(hip, -11, 0),
      right = plus(hip, 11, 0)
    const back = [cross ? 161 + 71 * reach : 159, 173 - (cross ? 15 * reach : 0) - 9 * sin(reach * PI)]
    const lead = [cross ? 199 : 201 + 51 * reach, 173 - (cross ? 0 : 9 * sin(reach * PI))]
    const k1 = cross ? [166 + 12 * reach, 137 + 18 * bend] : mixPt(left, back, 0.49)
    const k2 = cross ? [200 + 3 * bend, 137 + 2 * bend] : [196 + 48 * reach, 137 - 4 * bend]
    let s = floor(56, 303) + leg(left, k1, back, cross, frontShoe(back, -1, 0.68), cross ? '' : 'adductor')
    s +=
      front(hip, 1 - 0.14 * bend) + leg(right, k2, lead, false, frontShoe(lead, 1, 0.68), cross ? 'glute' : '')
    if (cross) s += arcArrow([132, 187], [185, 197], [242, 171])
    else s += arrow(247, 54, 300, 54)
    return s + arrow(284, 91, 284, 131)
  }
  function bridge() {
    const frog = kind === 'frogbridge',
      march = kind === 'glutemarch'
    const sh = [97, 153]
    const tilt = frog ? 0.075 - 0.53 * t : march ? -0.51 : -0.5 + 0.26 * t
    const hip = ray(sh, tilt, 77)

    const link = (i) => {
      if (frog) {
        // Oblique projection separates the knees without separating feet.
        const ankle = [230, 164 + i * 3],
          knee = [204, 130 + i * 11 - 20 * t]
        return leg(hip, knee, ankle, i < 0, -29 + i * 7)
      }
      if (march) {
        const u = i > 0 ? t : 0
        const knee = ray(hip, -0.55 - u * 0.97, 52)
        const ankle = ray(knee, PI / 2 - u * 0.94, 54)
        return leg(hip, plus(knee, 5 * i, -2), plus(ankle, 5 * i, -1), i < 0, -27 * u)
      }
      const steps = t * 6
      const shift = i < 0 ? 0 : 1
      let d = 0,
        lift = 0
      for (let j = shift; j < 6; j += 2) {
        const p = ease(steps - j)
        d += 20 * p
        lift += 6 * sin(p * PI)
      }
      const ankle = foot(213 + 5 * i + d, -0.34, lift)
      return leg(hip, elbow(hip, ankle, 52, -1), ankle, i < 0, -0.34, i > 0 ? 'ham' : '')
    }
    let s = floor(32, 331)
    if (frog) {
      s += path('M56 134H288L325 178H24Z', '#e3eee6', steel, 1.5)
      // Small overhead view: knees apart and both soles touching.
      let inset = rect(-47, -39, 94, 88, 14, '#e3eee6', mint, 1.5) + rect(-15, -31, 30, 14, 4, shorts)
      for (const d of [-1, 1]) {
        const kn = [d * 32, 0],
          heel = [d * 7, 32]
        inset += leg(
          [d * 8, -22],
          kn,
          heel,
          false,
          G(pos(...heel) + ' rotate(-90) scale(0.9 ' + -d + ')', shoe(0, 0)),
        )
      }
      s += G('translate(286 72) scale(.88)', inset)
    }
    s += link(-1) + limb([74, 155], sh, 11) + head(74, 156, 0.91, -90) + body(hip, sh, 0, true) + link(1)
    if (march || frog) s += oval(hip[0], hip[1] + 5, 9, 4.9, gold, ink, 1.3)
    s += arm(sh, [125, 168], [156, 173], 10.5) + palm(156, 173)
    if (frog) s += arrow(147, 103, 147, 69)
    if (march) s += arcArrow([274, 106], [257, 61], [206, 46])
    if (!march && !frog) s += arrow(259, 118, 316, 118)
    return G(pos(0, -20), s)
  }
  function hinge() {
    const single = kind === 'hingeone'
    const tilt = single ? 1.22 * t + 0.06 : 0.8 * t + 0.03
    const ankle = [single ? 193 : 197, 173]
    const knee = ray(ankle, -PI / 2 + 0.04 + 0.05 * t, 36)
    const hip = ray(knee, -PI / 2 - 0.1 - (single ? 0.33 : 0.66) * t, 38)
    const sh = ray(hip, tilt - PI / 2, 50)
    const wrist = ray(sh, PI / 2 - 0.09, 54)
    let s = floor(35, 327)
    if (single) {
      const a = PI / 2 + 0.3 + 1.09 * t
      const k = ray(hip, a - 0.06, 37)
      s += leg(hip, k, ray(k, a + 0.1, 35), true, 67 * t)
    } else s += wall(148) + leg(hip, plus(knee, -9, -3), plus(ankle, -10, -2), true)
    s += body(hip, sh, tilt * 0.87) + leg(hip, knee, ankle, false, 0, single ? 'ham' : 'glute')
    if (single) {
      s +=
        hand(sh, elbow(sh, wrist, 27.4, 1), wrist) +
        arcArrow([123, 170], [79, 156], [72, 110]) +
        arcArrow([254, 43], [287, 62], [292, 105])
    } else {
      s += hand(sh, plus(sh, 4, 24), plus(sh, 24, 3)) + arrow(137, 112, 98, 112)
    }
    return s
  }
  function kneeRaise() {
    const h = [178, 111]
    const k = [217, 140 - 33 * t],
      a = [261 - 12 * t, 118 - 52 * t]
    let s = oval(175, 166, 143, 10, '#193e3011') + path('M42 131H293L320 167H19Z', '#e3eee6', steel, 1.5)
    s += leg([181, 130], [217, 155], [261, 136], true, 31)
    s += arm([127, 126], [92, 135], [60, 136], 10) + G(pos(60, 136) + ' scale(-1 1)', palm(0, 0))
    s += limb([105, 117], [128, 117], 10)
    s += path('M125 106Q128 94 143 98L174 105H186V142L162 140L134 140Q119 138 125 126Q134 117 125 106Z', jersey)
    s +=
      rect(168, 105, 24, 35, 5, shorts) +
      line([168, 108], [168, 138], mint, 2.4) +
      head(103, 116, 0.91, -82, true)
    s += arm([134, 106], [151, 110], [148, 144], 10) + G(pos(148, 144) + ' scale(-1 1)', palm(0, 0))
    s += leg(h, k, a, false, 31) + oval(180, 109, 8, 4.6, gold, ink, 1.25)
    return s + arrow(194, 85, 194, 53) + arrow(306, 130, 306, 80)
  }
  function abduct() {
    const hip = [174, 101],
      base = [164, 174],
      h = plus(hip, 11, 0)
    const a = PI / 2 - 0.06 - 0.62 * t
    const sh = plus(hip, -18, -45)
    const wrist = [108, 61]
    let s = floor(47, 307) + wall(89)
    s += front(hip, 1, false) + leg(plus(hip, -11, 0), [164, 138], base, false, frontShoe(base, -1, 0.62))
    s +=
      leg(h, ray(h, a, 37), ray(h, a, 73), false, frontShoe(ray(h, a, 73), 1, 0.61)) +
      oval(189, 102, 5, 7, gold, ink, 1.4)
    s += arm(sh, elbow(sh, wrist, 25, -1), wrist, 10) + palm(...wrist, -90)
    s += hand(plus(hip, 18, -45), plus(hip, 32, -25), plus(hip, 14, -10))
    return s + arcArrow([231, 173], [267, 160], [275, 121])
  }
  function calf() {
    const a = 0.57 * t
    const ankle = foot(171, a)
    const knee = ray(ankle, -PI / 2 + 0.42, 36)
    const hip = ray(knee, -PI / 2 - 0.5, 37)
    const sh = ray(hip, -PI / 2 + 0.18, 48),
      wrist = [232, 64]
    let s = floor(55, 304) + wall(237) + leg(hip, plus(knee, -9, -3), plus(ankle, -11, -2), true, a)
    s +=
      arm(plus(sh, 4, -2), elbow(plus(sh, 4, -2), plus(wrist, 0, -9), 26, 1), plus(wrist, 0, -9), 9, deep) +
      palm(232, 55, -90)
    s += body(hip, sh, 0.07) + leg(hip, knee, ankle, false, a, 'calf')
    s += arm(sh, elbow(sh, wrist, 27, 1), wrist, 10.5) + palm(...wrist, -90)
    return s + arrow(122, 168, 122, 136)
  }
  // Each half cycle advances one foot. The supporting heel or toe is
  // locked to the floor throughout its stance phase.
  function walk() {
    const heel = kind === 'heelwalk'
    const clock = Number.isFinite(cardioPhase) ? cardioPhase : 0
    const travel = Number.isFinite(cardioPhase) ? clock * 2 : returning ? 2 - t : t
    const a = heel ? -0.47 : 0.48
    const x = Number.isFinite(cardioPhase) ? 111 : 169
    const step = 25
    const footAt = (near) => {
      const n = near ? 0 : 1
      const index = Math.floor((travel + n) / 2)
      const p = Math.max(0, travel - (2 * index + 1 - n))
      const X = x + step * (2 * index - n + 2 * ease(p))
      return foot(X, a, 9 * sin(PI * p))
    }
    const lead = footAt(true),
      rear = footAt(false)
    const hip = [(lead[0] + rear[0]) / 2, heel ? 101 : 93]
    const sh = plus(hip, 1, -49)
    const reach = (rear[0] - lead[0]) * 0.32
    const swing = (d) => {
      const e = ray(sh, PI / 2 + 0.2 - d * reach * 0.045, 25)
      return hand(sh, e, ray(e, 0.82 - d * reach * 0.045, 24), d < 0)
    }
    let s = leg(hip, elbow(hip, rear, 36.3, -1), rear, true, a) + swing(-1) + body(hip, sh)
    s += leg(hip, elbow(hip, lead, 36.3, -1), lead, false, a, heel ? 'shin' : 'calf') + swing(1)
    return floor(42, 316) + G(pos(180, 181) + ' scale(.94) ' + pos(-180, -181), s) + cue([261, 111], [316, 111])
  }
  return {
    sumofree: widthSquat,
    pausesquat: powerSquat,
    squatjump: powerSquat,
    narrowleg: widthSquat,
    squatcalf: powerSquat,
    frontlunge: lunge,
    sidelunge: lateral,
    walklunge: lunge,
    curtsy: lateral,
    glutemarch: bridge,
    frogbridge: bridge,
    bridgeout: bridge,
    hingeone: hinge,
    wallhinge: hinge,
    kneeabduct: kneeRaise,
    wallabduct: abduct,
    kneecalf: calf,
    heelwalk: walk,
    walktoe: walk,
  }
})()

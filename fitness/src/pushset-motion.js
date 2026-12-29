// Push-up variants. A front projection shows hand placement and weight shifts.
// The side view preserves the height of the bench and fixed points of support.
const pushsetDraw = (() => {
  const { sin, cos, PI, atan2, hypot } = Math
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const ray = (p, a, r) => at(p, cos(a) * r, sin(a) * r)
  const angle = (p, q) => atan2(q[1] - p[1], q[0] - p[0])
  const place = (p, a, s, k = 1) => G(pos(...p) + ' rotate(' + (a * 180) / PI + ') scale(' + k + ')', s)
  const clamp = (x) => Math.max(0, Math.min(1, x))
  const smooth = (x) => clamp(x) ** 2 * (3 - 2 * clamp(x))
  const span = (p, q) => hypot(p[0] - q[0], p[1] - q[1])
  const marks = (p, q, d = 0.5) => place(mixPt(p, q, d), angle(p, q), oval(0, 0, 8, 3.65, gold))
  const workArrow = (p, q) => arrow(...p, ...q)
  const fixedArrow = (p, q) => (returning ? workArrow(q, p) : workArrow(p, q))
  const shortLeg = (h, k, f, far = false, r = 1) => {
    const hEnd = mixPt(h, k, 0.48)
    return (
      limb(k, f, (far ? 10 : 12) * r, far ? deep : skin) +
      limb(h, k, (far ? 13 : 15) * r, far ? deep : skin) +
      dot(...k, 5.5 * r, far ? deep : skin) +
      limb(h, hEnd, (far ? 19 : 22) * r, shorts) +
      place(hEnd, angle(h, k), line([0, -9], [0, 9], gold, 2.9), r)
    )
  }
  const stand = (x, y, w) =>
    beam([x + 8, y + 9], [x + 8, 175], 6) +
    beam([x + w - 8, y + 9], [x + w - 8, 175], 6) +
    rect(x - 2, 173, 20, 7, 2, steel) +
    rect(x + w - 18, 173, 20, 7, 2, steel) +
    rect(x, y, w, 10, 4, shorts) +
    line([x + 5, y + 3], [x + w - 5, y + 3], jersey, 1.7)
  // Viewed sideways, two fixed hands and a rotating straight body determine
  // elbow bend. The airborne interval starts only after the arms extend.
  function sidePress() {
    const high = kind === 'handhigh',
      feet = kind === 'feethigh',
      kneel = kind === 'kneeclose'
    const negative = kind === 'negativepush',
      power = kind === 'powerpush',
      release = kind === 'releasepush'
    const kneeRoll = negative && returning ? smooth((1 - t) * 3.9) : 0
    const depth = power
      ? 1 - t
      : release
        ? smooth(t / 0.82)
        : negative && returning
          ? 1 - smooth((0.77 - t) / 0.77)
          : t
    const anchor = feet ? [61, 106] : [53, 161]
    const theta = high
      ? -0.614 + 0.24 * depth
      : feet
        ? -0.036 + 0.253 * depth
        : -0.39 + (release ? 0.388 : 0.32) * depth
    const sh0 = ray(anchor, theta, 191)
    const bendKnee = kneel ? 1 : kneeRoll
    const kneeAnchor = [106, 172],
      pivot = ray(kneeAnchor, -0.543 + 0.404 * depth, 137)
    const sh = mixPt(sh0, pivot, bendKnee)
    if (power) {
      const flight = smooth((t - 0.63) / 0.37)
      sh[0] -= 8 * flight
      sh[1] -= 24 * flight
    }
    const knee = mixPt(mixPt(anchor, sh, 0.294), kneeAnchor, bendKnee)
    const foot = mixPt(anchor, [54, 157], bendKnee)
    const hip = mixPt(knee, sh, 0.455)
    const lift = power ? Math.max(0, 174 - sh[1] - 86) : release ? smooth((t - 0.82) / 0.18) * 13 : 0
    const wr = [high ? 207 : feet ? 247 : kneel ? 223 : 229, (high ? 117 : 174) - lift]
    const far = at(wr, -9, 0)
    const len = power ? 43 : feet ? 38 : high ? 32.2 : 42.5 - 5.7 * bendKnee
    const bent = elbow(sh, wr, len, 1)
    // Viewed from the side the lifted elbows tuck back rather than folding over the wrists.
    const e = release ? mixPt(bent, [204, 140], smooth((depth - 0.56) / 0.44)) : bent
    const farSh = at(sh, -7, -2)
    const farE = at(e, -7, -2)
    const farFoot = at(foot, -8, -1)
    const footAngle = 1.19 + bendKnee * 0.69
    let s = floor(16, 340)
    if (high) s += stand(184, 123, 91)
    if (feet) s += stand(24, 126, 75)
    s += arm(farSh, farE, far, 10, deep) + palm(...far)
    s += shortLeg(hip, at(knee, -7, -1), farFoot, true) + place(farFoot, footAngle, shoe(0, 0))
    s += shortLeg(hip, knee, foot) + place(foot, footAngle, shoe(0, 0)) + torso(hip, sh, 1)
    s += arm(sh, e, wr, 12) + palm(...wr, release ? -lift * 1.5 : 0)
    if (kneel) s += marks(sh, e) + tuckedElbow()
    if (negative && returning) {
      s += fixedArrow([92, 125], [92, 151])
    }
    if (power) {
      s += arrow(309, 143, 309, 63)
      if (arrows && lift > 4) s += line([202, 175], [260, 175], steel, 2, 'stroke-dasharray="4 5"')
    } else if (release && lift > 1) {
      s += fixedArrow([259, 177], [259, 155])
    } else s += arrow(317, high ? 36 : 92, 317, high ? 89 : 144)
    return G(pos(0, high ? 0 : -15), s)
  }
  // Inset in plan clarifies that the elbows track close to the rib cage.
  function tuckedElbow() {
    let s = dot(102, 70, 35, '#e7efe8', '#c1d6c8') + rect(89, 50, 26, 43, 10, jersey)
    for (const i of [-1, 1]) {
      const p = [102 + 11 * i, 57],
        q = [102 + 21 * i, 77],
        h = [102 + i * 9, 66]
      s += arm(p, q, h, 6.8) + dot(...h, 3.8, skin, ink) + marks(p, q)
    }
    return s + crownTiny([102, 50], 0.49, PI)
  }
  const crownTiny = (p, k, a = 0) => place(p, a, crown(0, 0), k)
  function kneelingPike() {
    const knee = [121, 171],
      ankle = [61, 170],
      hip = ray(knee, -1.39 + 0.12 * t, 78)
    const sh = ray(hip, 0.23 + 0.32 * t, 74)
    const wrist = [200, 175],
      e = elbow(sh, wrist, 32.1, 1)
    let s =
      floor(22, 338) +
      arm(at(sh, 9, -2), at(e, 9, -3), at(wrist, 10, -2), 10, deep) +
      palm(...at(wrist, 10, -2))
    s += shortLeg(hip, at(knee, -8, -2), at(ankle, -9, -1), true) + shoe(...at(ankle, -9, -1), 180)
    s += shortLeg(hip, knee, ankle) + shoe(...ankle, 180)
    s += torso(hip, sh, 0.96) + arm(sh, e, wrist, 12) + palm(...wrist) + dot(...sh, 6.6, gold, ink)
    return G(pos(0, -25), s + arcArrow([266, 96], [285, 117], [279, 146]))
  }
  function scapular() {
    const foot = [46, 161],
      w = [222, 175],
      sh = [221, 92]
    const chest = at(sh, 2 * t, 12 * t)
    const hip = mixPt(foot, chest, 0.616),
      knee = mixPt(foot, hip, 0.47)
    let s = floor(26, 312) + arm(at(sh, 10, -2), [231, 134], at(w, 10, -2), 10, deep) + palm(...at(w, 10, -2))
    s += shortLeg(hip, knee, foot) + shoe(...foot, 68) + torso(hip, chest, 0.95)
    // The arms remain straight and the shoulder blades glide around the rib cage.
    s += arm(sh, mixPt(sh, w, 0.5), w, 12) + palm(...w) + oval(sh[0] - 14, chest[1] + 3, 7.7, 5, gold, ink, 1.3)
    s += arrow(298, 87, 298, 112)
    // Magnified view of the two moving shoulder blades, not elbow flexion.
    let inset = dot(0, 0, 44, '#e8f2e9', '#c1d6c8')
    inset += path('M-18 30Q-21 17 -29 -7Q-34 -18 -11 -22Q0 -15 11 -22Q34 -18 29 -7Q21 17 18 30Z', jersey)
    inset += line([0, -16], [0, 26], mint, 1.5)
    for (const i of [-1, 1]) {
      const a = 15 - 7 * t
      inset += G(
        'scale(' + i + ' 1) translate(' + a + ' 0)',
        path('M-4 -9Q2 -17 10 -8L3 13Q-2 16 -4 -9Z', gold, ink, 1.4),
      )
      inset += arrow(i * 31, -25, i * 9, -25)
    }
    return G(pos(0, -9), s + G(pos(89, 60), inset))
  }
  // The raised side and planted side are drawn separately to keep the hand
  // gripping the floor visible even as the upper body shifts across it.
  function frontPress() {
    const diamond = kind === 'diamond',
      clap = kind === 'clappush',
      archer = kind === 'archerpush',
      tap = kind === 'tapush'
    const touch = tap && returning ? smooth(1 - t * 2.15) : 0
    const low = clap ? 1 - t : tap && returning ? 1 - smooth((1 - t) * 1.72) : t
    const drive = clap ? smooth((t - 0.52) / 0.48) : 0
    const cx = 180 - (archer ? 51 * low : touch * 11)
    const y = (archer ? 107 : 89) + (archer ? 32 : 47) * low - 27 * drive
    const spacing = archer ? 101 : diamond ? 14 : 43
    const near = [cx, y],
      right = at(near, 33, 0),
      left = at(near, -33, 0)
    const hip = [180 + (cx - 180) * 0.42, 91 + 12 * low - drive * 5]
    let s = floor(35, 325)
    for (const i of [-1, 1]) {
      const tip = [180 + i * (archer ? 21 : 19), 119]
      s += oval(...tip, 7, 11, shorts, ink) + line(at(tip, -5, 4), at(tip, 5, 4), gold, 2)
      s +=
        limb(tip, at(hip, i * 12, 0), 11) +
        limb(at(hip, i * 12, 0), mixPt(at(hip, i * 12, 0), tip, 0.5), 17, shorts)
    }
    s += rect(hip[0] - 25, hip[1] - 10, 50, 20, 7, shorts)
    s += path(
      'M' +
        at(hip, -22, 1) +
        'L' +
        at(near, -37, -7) +
        'Q' +
        at(near, -44, 13) +
        ' ' +
        at(near, -15, 15) +
        'L' +
        at(near, 15, 15) +
        'Q' +
        at(near, 44, 13) +
        ' ' +
        at(near, 37, -7) +
        'L' +
        at(hip, 22, 1) +
        'Z',
      jersey,
    )
    s += oval(cx, y + 6, 28, 10, diamond ? jersey : gold, ink, 1.2)
    const leftW = [180 - spacing, 174 - 37 * drive]
    for (const i of [-1, 1]) {
      const shoulder = i < 0 ? left : right
      let wr = [180 + i * (spacing - (spacing - 5) * drive), 174 - 37 * drive]
      if (tap && i > 0) wr = mixPt(wr, at(left, 4, 7), touch)
      const support = archer && i === 1
      let e = elbow(shoulder, wr, archer ? 49 : 44.5, -i)
      if (diamond) e[1] -= 29 * low
      if (i === -1 && tap) e = mixPt(e, mixPt(shoulder, wr, 0.5), 0.85 * touch)
      if (support) e = mixPt(e, mixPt(shoulder, wr, 0.5), 0.72 + 0.28 * low)
      // The tapping hand crosses the chest only once the supporting arm is long.
      if (tap && i === 1) {
        const mid = sin(PI * touch)
        wr = at(wr, mid * 14, -mid * 4)
        // Elbow stays below and to the side as the forearm reaches across.
        e = mixPt(e, [cx + 22, y + 37], touch)
        e = at(e, mid * 32, mid * 8)
      }
      if (clap && drive > 0.2) {
        const rising = clamp((drive - 0.2) / 0.8)
        e = mixPt(e, [cx + i * 30, y + 43], rising)
      }
      s += arm(shoulder, e, wr, 13)
      if (diamond) {
        s +=
          marks(shoulder, e) +
          G(
            pos(180, 174) + ' scale(' + i + ' 1)',
            path('M18 5L6 5L0 1Q-1 -2 3 -2L8 0L2 -6Q0 -9 4 -10L12 -7L19 -3Z', skin, ink, 1.7),
          )
      } else if (tap && i === 1 && touch > 0.02) {
        s += palm(...wr, 175 * touch)
      } else if (clap) {
        s += G(pos(...wr) + ' scale(' + i + ' 1) rotate(' + -90 * drive + ')', palm(0, 0))
      } else s += G(pos(...wr) + ' scale(' + i + ' 1)', palm(0, 0))
    }
    s += head(cx, y - 13 - 6 * touch, 1.1, 0, true)
    if (diamond) {
      // Inset is from overhead to show both thumbs and forefingers meeting.
      let grip = dot(0, 0, 39, '#e8f2e9', '#c1d6c8')
      for (const i of [-1, 1])
        grip += G(
          'scale(' + i + ' 1)',
          path(
            'M12 23Q12 16 6 13L0 11Q-2 8 2 6L11 6Q16 2 8 -8L1 -17Q-1 -21 4 -22L14 -14L13 -22Q15 -25 18 -22L21 -14Q23 -20 26 -16L28 -9Q31 -10 31 -6L30 5L23 23Z',
            skin,
            ink,
            1.8,
          ),
        )
      s += G(pos(70, 64), grip) + arrow(289, 85, 289, 142)
    } else if (archer) s += arrow(214, 37, 143, 50)
    else if (clap) {
      s += arrow(80, 124, 80, 55)
      if (drive > 0.9) {
        s +=
          line([163, 124], [154, 117], orange, 3) +
          line([197, 124], [206, 117], orange, 3) +
          line([180, 110], [180, 101], orange, 3)
      } else if (arrows && low > 0.92 && returning) {
        for (const p of [leftW, [223, 174]]) s += line(at(p, -8, 9), at(p, 8, 9), gold, 3)
      }
    } else if (returning) s += arcArrow([161, 117], [196, 177], [246, 162])
    else s += arrow(306, 92, 306, 148)
    return s
  }
  const mat = () => rect(19, 8, 321, 190, 17, '#e3eee7', '#c6dbcd', 1.4)
  const sole = (p, a = 0) => place(p, a, rect(-12, -7, 22, 14, 5, shorts) + line([-3, -5], [-3, 5], gold, 2.2))
  function trunk(hip, sh, back = false) {
    const l = span(hip, sh)
    let s = path(
      'M-3 -16 Q' +
        [l * 0.45, -15] +
        ' ' +
        [l - 12, -26] +
        ' Q' +
        [l + 7, -32] +
        ' ' +
        [l + 7, 0] +
        ' Q' +
        [l + 7, 32] +
        ' ' +
        [l - 12, 26] +
        ' Q' +
        [l * 0.45, 15] +
        ' -3 16Z',
      jersey,
    )
    s += rect(-11, -19, 24, 38, 6, shorts) + line([13, -16], [13, 16], mint, 2.8)
    if (back) {
      for (const i of [-1, 1])
        s += G(
          'translate(' + l + ' 0) scale(1 ' + i + ')',
          kind === 'pronew'
            ? path('M-28 1L-2 17L8 5L6 1Z', gold, ink, 1.2)
            : path('M-8 9L1 21L-45 13Z', gold, ink, 1.2),
        )
    } else {
      s += line([24, 0], [l - 8, 0], '#287f6a', 1.7)
      s += line([l - 12, -8], [l - 8, -11], mint, 1.7) + line([l - 12, 8], [l - 8, 11], mint, 1.7)
    }
    return place(hip, angle(hip, sh), s)
  }
  function planPush() {
    const stagger = kind === 'staggerpush',
      spider = kind === 'spiderpush',
      one = kind === 'onepush'
    const center = 103
    const foot = (i) => [48, center + i * (one ? 43 : 12)]
    const sh = [222 + 20 * t, center + (one ? 13 + 6 * t : 0)]
    const hip = [153 + 9 * t, center + (one ? 6 : 0)]
    let s = mat() + oval(161, center, 135, 37, '#173d3511')
    for (const i of [-1, 1]) {
      const pivot = at(hip, 0, i * 10),
        toe = foot(i)
      if (spider && i === 1) {
        // The lifted leg travels out of plane as the knee tracks to the elbow.
        const q = ray(pivot, PI - 2.43 * t, 54)
        const r = ray(q, PI - 0.1 * t, 52)
        s += shortLeg(pivot, q, r) + sole(r, -0.19 * t)
        if (arrows) s += arcArrow([89, 156], [138, 197], [181, 169])
      } else s += shortLeg(pivot, mixPt(pivot, toe, 0.53), toe) + sole(toe, i * (one ? 0.2 : 0))
    }
    s += trunk(hip, sh)
    for (const i of [-1, 1]) {
      const shoulder = at(sh, 0, 22 * i)
      if (one && i < 0) {
        const e = at(shoulder, -33, -17)
        const wrist = at(mixPt(sh, hip, 0.58), -5, -2)
        s += arm(shoulder, e, wrist, 12) + palm(...wrist, 170)
      } else {
        const hand = [stagger ? 227 + i * 23 : 226, center + i * (one ? 30 : 36)]
        const e = [shoulder[0] - 10 - 30 * t + (stagger ? i * 10 : 0), shoulder[1] + i * (9 + 20 * t)]
        s += arm(shoulder, e, hand, 12) + palm(...hand, i * 8)
        if (stagger && arrows) {
          const y = center + i * 67
          s += line([hand[0], hand[1] + i * 8], [hand[0], y], steel, 1.8, 'stroke-dasharray="3 4"')
          s += line([hand[0] - 8, y], [hand[0] + 8, y], orange, 3.2)
        }
      }
    }
    s += crownTiny(at(sh, 28, 0), 0.95, -PI / 2)
    if (one) s += arrow(287, 168, 246, 168)
    if (stagger) s += arrow(252, 33, 278, 33)
    return s
  }
  function sweep() {
    const wPose = kind === 'pronew'
    const sh = [218, 103],
      hip = [143, 103]
    let s = mat()
    for (const i of [-1, 1]) {
      const h = at(hip, 0, 9 * i),
        foot = [46, 103 + 12 * i]
      s += shortLeg(h, mixPt(h, foot, 0.52), foot) + sole(foot)
    }
    s += trunk(hip, sh, true)
    for (const i of [-1, 1]) {
      const p = at(sh, 0, i * 20)
      if (wPose) {
        const e = ray(p, i * (0.34 + 2.05 * t), 43)
        const r = ray(e, i * (0.08 + 0.45 * t), 40)
        s += arm(p, e, r, 11.5) + palm(...r, i * (6 + 22 * t))
        s += arrow(307, 103 + i * 84, 257, 103 + i * 84)
      } else {
        // The arms sweep from the trouser seam to the ears, palms slightly off the floor.
        const a = i * (PI - 0.11 - (PI - 0.21) * t)
        const e = ray(p, a, 37),
          r = ray(e, a, 38)
        const flatten = ([x, y]) => [x, 103 + (y - 103) * 0.726]
        s += arm(flatten(p), flatten(e), flatten(r), 11) + palm(...flatten(r), (a * 180) / PI)
        if (arrows) s += arcArrow([130, 103 + i * 50], [213, 103 + i * 134], [306, 103 + i * 50])
      }
    }
    return s + crownTiny(at(sh, 26, 0), 0.9, -PI / 2)
  }
  function wallGlide() {
    const y = 88
    let s = rect(73, 8, 214, 174, 9, '#e5efe9', '#ccddd2', 1.3) + floor(44, 315)
    for (const i of [-1, 1]) {
      const knee = [180 + i * 16, 154],
        ankle = [180 + i * 21, 173]
      s += shortLeg([180 + i * 9, 132], knee, ankle, false, 0.88)
      s += G(pos(...ankle) + ' scale(' + i + ' 1)', shoe(0, 0))
    }
    s +=
      limb([180, y - 13], [180, y + 5], 9) +
      path('M171 83L159 85Q150 85 158 99L162 126L198 126L202 99Q210 85 201 85L189 83Q180 94 171 83Z', jersey)
    s +=
      rect(161, 124, 38, 12, 4, shorts) + line([164, 123], [196, 123], mint, 2.6) + head(180, 66, 0.87, 0, true)
    for (const i of [-1, 1]) {
      const a = [180 + i * 21, y]
      const u = 0.55 - 1.83 * t
      const b = at(a, i * 31 * cos(u), 31 * sin(u))
      const c = at(b, i * (3 + 3 * t), -30)
      s += arm(a, b, c, 10) + palm(...c, -90) + dot(...a, 5.2, gold, ink)
      s += arrow(180 + 92 * i, 94, 180 + 92 * i, 43)
    }
    return s
  }
  function backLift() {
    const hip = [170, 161],
      sh = ray(hip, PI + 0.07 + 0.205 * t, 76)
    const face = ray(sh, PI + 0.08 + 0.12 * t, 26)
    const foot = [247, 173],
      knee = elbow(hip, foot, 56, -1)
    const e = [132, 174],
      w = [131, 132]
    let s =
      floor(33, 320) + shortLeg(hip, at(knee, -11, -5), at(foot, -11, -4), true) + shoe(...at(foot, -11, -4))
    s += arm(sh, at(e, 13, -3), at(w, 11, -4), 10, deep) + held(...at(w, 11, -4))
    s += limb(sh, face, 10) + head(...face, 0.96, -86 + 6 * t)
    s += place(
      hip,
      angle(hip, sh),
      path('M-4 -12L37 -11Q86 -21 80 -2Q84 21 51 14L-4 10Z', jersey) +
        path('M34 -11L68 -14Q67 -8 53 -5Z', gold, ink, 1.4) +
        line([11, -10], [11, 10], mint, 2.6),
    )
    s += shortLeg(hip, knee, foot) + shoe(...foot) + arm(sh, e, w, 12) + held(...w)
    s += arrow(85, 120, 90, 91)
    if (arrows) s += line([122, 179], [141, 179], orange, 3.4)
    return G(pos(0, -29), s)
  }
  function tRaise() {
    const pressDepth = returning ? 1 - smooth((1 - t) * 1.7) : t
    const twist = returning ? smooth(1 - t * 2.27) : 0
    const ankle = [66, 160]
    const theta = -0.378 + 0.296 * pressDepth
    const mid = ray(ankle, theta, 178)
    const hip = mixPt(ankle, mid, 0.61)
    const lower = at(mid, 1, 17 * twist),
      upper = at(mid, 0, -17 * twist)
    const w = [228, 174],
      farW = at(w, 5, 0)
    let s = floor(31, 331)
    for (const i of [-1, 1]) {
      const heel = at(ankle, -5 + i * 6, i * 2)
      const pelvis = at(hip, 0, i * 10 * twist)
      s += shortLeg(pelvis, mixPt(pelvis, heel, 0.52), heel, i === -1)
      s += shoe(...heel, 70 - 7 * twist)
    }
    s +=
      arm(lower, mixPt(elbow(lower, farW, 40, 1), mixPt(lower, farW, 0.5), twist), farW, 11, deep) +
      palm(...farW)
    const depth = 13 + 10 * twist
    s += place(
      hip,
      theta,
      limb([60, 0], [83, 0], 10) +
        path(
          'M-5 -11L29 -12Q58 -' + depth + ' 68 -' + depth + 'Q77 -9 68 ' + depth + 'L52 ' + depth + 'L-3 11Z',
          jersey,
        ) +
        rect(-12, -12 - 4 * twist, 20, 24 + 8 * twist, 5, shorts) +
        line([8, -11], [8, 11], mint, 2.7) +
        path('M12 5Q34 8 46 ' + (depth - 2) + 'L17 11Z', gold, ink, 1.1) +
        head(91, 0, 1, 13 * (1 - twist), twist > 0.52),
    )
    const reach = at(w, 5 * twist - 52 * sin(PI * twist), -152 * twist)
    const joint = mixPt(elbow(upper, w, 40, 1), mixPt(upper, reach, 0.49), smooth(twist * 2.1))
    s += arm(upper, joint, reach, 12) + palm(...reach, -90 * twist)
    return s + (returning ? arcArrow([211, 32], [131, 53], [136, 103]) : arrow(306, 89, 306, 149))
  }
  return {
    handhigh: sidePress,
    feethigh: sidePress,
    diamond: frontPress,
    negativepush: sidePress,
    scapglide: scapular,
    tapush: frontPress,
    staggerpush: planPush,
    spiderpush: planPush,
    archerpush: frontPress,
    powerpush: sidePress,
    clappush: frontPress,
    onepush: planPush,
    releasepush: sidePress,
    kneeclose: sidePress,
    tpush: tRaise,
    pronew: sweep,
    snowangel: sweep,
    wallslide: wallGlide,
    elbowpress: backLift,
    kneepike: kneelingPike,
  }
})()

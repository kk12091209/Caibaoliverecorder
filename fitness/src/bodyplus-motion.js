// Every support point is on the floor, the wall or the opposite hand.
// In the closer upper-body views the full grip is kept in frame.
const bodyplusDraw = (() => {
  const pi = Math.PI,
    { cos, sin } = Math
  const foam = '#e6efe8'
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const ray = (p, a, r) => at(p, cos(a) * r, sin(a) * r)
  const angle = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0])
  const local = (p, a, s, k = 1) => G(pos(...p) + ' rotate(' + (a * 180) / pi + ') scale(' + k + ')', s)
  function body(hip, sh, k = 1, look = 0, grounded = false) {
    const a = angle(hip, sh) + pi / 2,
      height = Math.hypot(sh[0] - hip[0], sh[1] - hip[1]) / k
    let highlight = ''

    if (kind === 'superalt') highlight = path('M-13 -42L-6 -38L-3 -8L-9 -9Z', gold, ink, 1.3)
    return local(
      hip,
      a,
      limb([0, -height + 4], [0, -height - 11], 9) +
        G(
          'scale(1 ' + height / 55 + ')',
          path('M-11 3 Q-9 -17 -14 -41Q-19 -57 -5 -59L7 -57Q21 -53 16 -40L11 -3L12 4Z', jersey) +
            path('M-11 -41Q-8 -29 -8 -13', 'none', '#609f8a', 2) +
            highlight +
            line([-11, -5], [10, -5], mint, 2.7) +
            rect(-13, -2, 27, 13, 5, shorts),
        ) +
        (grounded ? '' : head(1, -height - 18, 0.85, ((look - a) * 180) / pi)),
      k,
    )
  }
  function thigh(p, q, far, k) {
    const end = mixPt(p, q, 0.43)
    let s =
      limb(p, q, (far ? 13 : 15) * k, far ? deep : skin) +
      limb(p, end, (far ? 18 : 20) * k, shorts) +
      local(end, angle(p, q), line([0, -9], [0, 9], gold, 2.7), k)
    if (!far && ['bwstep', 'wallsit', 'bwgood', 'heelbridge'].includes(kind))
      s += local(
        mixPt(p, q, 0.72),
        angle(p, q),
        oval(0, kind === 'bwgood' || kind === 'heelbridge' ? 2.8 : -3.4, 7.2, 3.2, gold),
        k,
      )
    return s
  }
  function leg(p, q, r, far = false, k = 1, pitch = 0) {
    const hue = far ? deep : skin
    return (
      limb(q, r, (far ? 10 : 12) * k, hue) +
      thigh(p, q, far, k) +
      dot(...q, 5 * k, hue) +
      local(r, pitch, shoe(0, 0), k)
    )
  }
  function hand(p, q, r, far = false, k = 1) {
    return arm(p, q, r, (far ? 9 : 10.4) * k, far ? deep : skin) + local(r, 0, held(0, 0), k)
  }
  const grip = (p, r, l, far, k, sign = 1) => hand(p, elbow(p, r, l, sign), r, far, k)
  const patch = (p, q, u = 0.48, off = 0) => local(mixPt(p, q, u), angle(p, q), oval(0, off, 8, 3.5, gold))
  const wallAt = (x) => rect(x, 13, 16, 167, 3, '#c8d8d0', steel, 1.6)
  const contact = (a, b, c, far = false, width = 10, rot = 0) =>
    arm(a, b, c, width, far ? deep : skin) + palm(...c, rot)
  function pike() {
    const heel = [87, 160],
      hip = ray(heel, -0.95 + 0.16 * t, 100),
      sh = ray(hip, 0.42 + 0.13 * t, 76)
    const wrist = [207, 175],
      knee = mixPt(heel, hip, 0.48)
    const rear = at(wrist, 9, -3)
    return (
      floor(42, 309) +
      leg(hip, at(knee, 9, -3), at(heel, 11, -2), true, 0.94, 0.96) +
      contact(at(sh, 8, -2), elbow(at(sh, 8, -2), rear, 30.6, 1), rear, true) +
      body(hip, sh, 1, 2.08 + 0.26 * t) +
      leg(hip, knee, heel, false, 1, 0.96) +
      contact(sh, elbow(sh, wrist, 32.1, 1), wrist, false, 11.5) +
      dot(...sh, 6, gold, ink) +
      arcArrow([261, 95], [280, 113], [277, 151])
    )
  }
  function wallElbow() {
    const foot = [134, 173],
      sh = ray(foot, -pi / 2 + 0.44 + 0.31 * t, 114),
      hip = mixPt(foot, sh, 0.57)
    const wrist = [245, 55],
      e = elbow(sh, wrist, 31.6, 1),
      knee = mixPt(foot, hip, 0.48)
    const rear = at(sh, 6, -4),
      gr = at(wrist, -3, -7)
    return (
      floor(70, 290) +
      wallAt(250) +
      leg(hip, at(knee, -10, -2), at(foot, -11, -2), true, 0.93) +
      contact(rear, elbow(rear, gr, 30, 1), gr, true, 9, -90) +
      body(hip, sh, 0.95, 0.33) +
      leg(hip, knee, foot, false, 0.95) +
      contact(sh, e, wrist, false, 10.5, -90) +
      patch(sh, e, 0.48, 1.7) +
      arrow(111, 78, 150, 85)
    )
  }
  // The working hand stays supinated. Resistance is applied just above
  // the wrist for curls and on the palm for wrist flexion.
  function oppose() {
    const curl = kind === 'selfcurl'
    const sh = [140, 80],
      e = [145, 127],
      hip = [142, 162]
    const a = curl ? 0.55 - 1.53 * t : 0,
      pitch = curl ? a : 0.07 - 0.86 * t
    const w = ray(e, a, 45)
    const press = curl ? ray(ray(w, a, -5), a - pi / 2, 10) : ray(ray(w, pitch, 16), pitch - pi / 2, 8.5)
    const far = [159, 80],
      farElbow = elbow(far, press, 44, -1)
    const pad = local(
      press,
      curl ? a : pitch,
      rect(-11, -5, 22, 10, 5, skin) + line([-5, 0], [-5, 3], deep, 1.6),
    )
    let s =
      body(hip, sh, 1.46, 0.08) +
      arm(far, farElbow, press, 13, deep) +
      arm(sh, e, w, 15) +
      local(
        w,
        pitch,
        path('M-3 -5L9 -4L15 -6Q19 -7 18 -3L25 -5Q31 -4 26 2L14 6L-3 5Z', skin) +
          line([15, 0], [24, -2], deep, 1.8),
      )
    s += pad + (curl ? patch(sh, e, 0.47, -3.5) : patch(e, w, 0.44, -3))
    if (curl) s += arcArrow([230, 151], [259, 112], [226, 78])
    else s += arcArrow([236, 135], [246, 105], [222, 87])
    if (arrows) {
      const p = at(press, 20, -9)
      s +=
        line(at(p, 0, -12), p, steel, 2.7) +
        path('M' + at(p, -4, -4) + 'L' + p + 'L' + at(p, 4, -4), 'none', steel, 2.4)
    }
    return s
  }
  function outward() {
    // Isometric pressure changes, not the elbow angle or hand position.
    const sh = [211, 91],
      e = [213, 148],
      w = [221, 120]
    const other = [232, 116],
      otherElbow = [164, 144]
    let s =
      limb([182, 61], [182, 91], 14) +
      path('M152 174L151 127Q134 90 153 82L171 78Q181 92 193 78L211 83Q226 88 212 120L210 174Z', jersey) +
      rect(151, 167, 60, 16, 4, shorts) +
      line([154, 165], [208, 165], mint, 3.1) +
      head(182, 50, 1.22, 0, true) +
      arm(sh, e, w, 14) +
      oval(211, 91, 9.6, 8, gold, ink) +
      local(w, -1.26, rect(-4, -6, 21, 12, 5, skin), 1) +
      arm([151, 92], otherElbow, other, 13) +
      local(other, -1.31, rect(-3, -5, 21, 10, 4, skin), 1)
    if (arrows) {
      const shift = 8 * t - (returning ? (1 - t) * 5 : 0)
      s +=
        line([173, 107], [191 + shift, 107], orange, 3.4) +
        local([191 + shift, 107], 0, path('M-7 -5L0 0L-7 5', 'none', orange, 3)) +
        line([279, 107], [255 - shift, 107], steel, 3.4) +
        local([255 - shift, 107], 0, path('M7 -5L0 0L7 5', 'none', steel, 3))
      if (t > 0.4) s += line([228, 93], [227, 86], gold, 3) + line([235, 95], [240, 88], gold, 3)
    }
    return s
  }
  function plan() {
    const close = kind === 'narrowpush',
      raise = kind === 'pronet'
    const x = close ? 225 + 21 * t : raise ? 218 : 215,
      y = raise ? 109 : 103
    const pelvis = close ? 150 + 11 * t : 143
    let s = oval(171, y, 134, 40, '#193e3010')
    const P = (u, v) => [u, y + v]
    for (const sign of [-1, 1]) {
      const foot = P(46, sign * 12),
        hip = P(pelvis, sign * 10),
        knee = mixPt(foot, hip, 0.52)
      s +=
        limb(foot, knee, 13) +
        thigh(hip, knee, false, 1) +
        local(foot, 0, rect(-16, -7, 26, 14, 6, shorts) + line([-8, -5], [-8, 5], mint, 2.4))
    }
    s +=
      path(
        'M' +
          P(pelvis, -16) +
          ' Q' +
          P(pelvis + 30, -15) +
          ' ' +
          P(x - 14, -25) +
          ' Q' +
          P(x + 13, -31) +
          ' ' +
          P(x + 7, 0) +
          ' Q' +
          P(x + 13, 31) +
          ' ' +
          P(x - 14, 25) +
          ' Q' +
          P(pelvis + 30, 15) +
          ' ' +
          P(pelvis, 16) +
          'Z',
        jersey,
      ) +
      rect(pelvis - 14, y - 20, 24, 40, 6, shorts) +
      line(P(pelvis + 11, -16), P(pelvis + 11, 16), mint, 3)
    if (raise)
      s += path(
        'M' + P(x - 36, 0) + 'L' + P(x, -18) + 'L' + P(x + 9, 0) + 'L' + P(x, 18) + 'Z',
        gold,
        ink,
        1.4,
      )
    for (const sign of [-1, 1]) {
      const sh = P(x, sign * 21)
      if (close) {
        const wrist = P(226, sign * 14),
          e = P(x - 6 - 32 * t, sign * (29 + 9 * t))
        s +=
          contact(sh, e, wrist, false, 12) +
          patch(sh, e, 0.54) +
          arrow(232, y + sign * 59, 195, y + sign * 59)
      } else if (raise) {
        // Foreshortening and a ground projection show the T rising out
        // of the support plane, with both elbows staying nearly straight.
        const wrist = P(x - 20 * t, sign * (74 - 4 * t) - 10 * t)
        const thumb = at(wrist, -4, -7)
        s +=
          line(sh, P(x, sign * 74), '#173d351a', 13) +
          arm(sh, mixPt(sh, wrist, 0.49), wrist, 11) +
          held(...wrist) +
          limb(at(wrist, -2, 0), thumb, 3.1)
        s += arrow(x + 33, y + sign * 68, x + 12, y + sign * 68 - 16)
      } else {
        const a = 0.43 + 2.09 * t,
          e = ray(sh, sign * a, 43),
          w = ray(e, sign * (0.26 - 0.52 * t), 39)
        s +=
          path(
            'M' +
              P(x - 14, sign * 21) +
              ' L' +
              P(x - 4, sign * 10) +
              ' L' +
              P(x - 50, sign * 12) +
              ' L' +
              P(x - 36, sign * 19) +
              'Z',
            gold,
            ink,
            1.2,
          ) +
          contact(sh, e, w, false, 11, sign * (14 - 29 * t)) +
          arrow(278, y + sign * 81, 224, y + sign * 81)
      }
    }
    return s + crown(x + 26, y, -90)
  }
  function bridge() {
    const long = kind === 'heelbridge'
    const sh = [93, 158],
      hip = ray(sh, 0.05 - (long ? 0.43 : 0.58) * t, 75)
    const foot = long ? [262, 170] : [211, 173]
    const knee = elbow(hip, foot, long ? 55.7 : 50, -1)
    let s = floor(30, 320)
    if (long) s += leg(hip, at(knee, -9, -3), at(foot, -10, -2), true, 0.95, -0.5)
    else {
      const a = -0.21 - 0.32 * t
      s += leg(hip, ray(hip, a, 50), ray(hip, a, 99), true, 0.96, -0.87)
    }
    // Rotate the trunk around a stationary shoulder without rolling the head.
    s +=
      limb([69, 158], sh, 10) +
      head(69, 158, 0.94, -90) +
      body(hip, sh, 1.01, -pi / 2, true) +
      leg(hip, knee, foot, false, 1, long ? -0.5 : 0) +
      contact(sh, [127, 172], [163, 175], false, 11)
    if (!long) s += oval(hip[0], hip[1] + 5, 10, 5, gold, ink, 1.3)
    return s + arrow(143, 108, 143, 72)
  }
  function hollow() {
    const hip = [168, 161],
      waist = [144, 160]
    const sh = ray(waist, pi + 0.02 + 0.69 * t, 45)
    const knee = [177, 106],
      ankle = [229, 106]
    const headPt = ray(sh, pi + 0.06 + 0.43 * t, 25)
    const w = at(sh, 73, -13 - 6 * t)
    let s = floor(35, 314) + leg(hip, at(knee, 11, -3), at(ankle, 10, -3), true, 0.98, 0.96)
    const spine = 'M' + hip + ' Q' + waist + ' ' + sh
    s +=
      limb(sh, headPt, 11) +
      path(spine, 'none', ink, 31) +
      path(spine, 'none', jersey, 27) +
      head(...headPt, 0.98, -89 + 35 * t) +
      rect(154, 149, 24, 25, 5, shorts) +
      leg(hip, knee, ankle, false, 1, 0.96) +
      path(
        'M' + [sh[0] + 18, sh[1] - 8] + ' Q144 144 157 150 L155 159 Q135 157 ' + [sh[0] + 18, sh[1]] + 'Z',
        gold,
        ink,
        1.2,
      ) +
      contact(sh, mixPt(sh, w, 0.5), w, false, 11)
    return s + arcArrow([41, 109], [40, 79], [78, 70])
  }
  function sideKnee() {
    const knee = [108, 171],
      hip = ray(knee, -0.19 - 0.28 * t, 60)
    const down = [239, 134],
      el = [239, 173],
      handPt = [211, 174]
    const a = angle(hip, down) - Math.atan2(18, 75)
    let s = floor(38, 326) + contact(down, el, handPt, true, 11, 180)
    for (const i of [0, 1]) {
      const heel = [89 + i * 9, 135 - i * 9]
      const k = at(knee, 4 * i, -11 * i),
        h = at(hip, 0, -8 * i)
      s += leg(h, k, heel, !i, 0.94, -2.38)
    }
    s += local(
      hip,
      a,
      limb([73, 0], [90, 0], 10) +
        path('M0 -15 L25 -14 L64 -22 Q80 -25 79 -12 L78 13 Q78 22 66 21 L27 14 L0 16Z', jersey) +
        path('M9 12 L10 4 Q24 5 47 10 L53 16 Q31 12 9 12Z', gold, ink, 1.3) +
        rect(-11, -15, 15, 31, 6, shorts) +
        line([5, -13], [5, 13], mint, 2.7) +
        head(98, 0, 1, 90, true) +
        hand([71, -17], [41, -40], [11, -14]),
    )
    return s + arrow(134, 128, 134, 87)
  }
  function superalt() {
    const hip = [160, 157],
      sh = [224, 156 - 6 * t]
    const ankle = ray(hip, pi - 0.13 + 0.34 * t, 98)
    const forward = at(sh, 8, -1),
      reach = ray(forward, 0.18 - 0.49 * t, 78)
    const rear = [64, 165]
    return (
      floor(14, 345) +
      leg(hip, mixPt(hip, rear, 0.5), rear, true, 0.99, pi) +
      contact(forward, mixPt(forward, reach, 0.5), reach, true, 11, 8 - 22 * t) +
      body(hip, sh, 0.95, 1.47 - 0.09 * t, true) +
      limb(sh, at(sh, 21, -5), 9) +
      head(sh[0] + 25, sh[1] - 6, 0.82, 76) +
      leg(hip, mixPt(hip, ankle, 0.5), ankle, false, 1, pi - 0.13 + 0.34 * t) +
      contact(sh, [258, 174], [300, 175], false, 10.5) +
      arrow(44, 122, 44, 91) +
      arrow(306, 111, 306, 80)
    )
  }
  function squat() {
    const split = kind === 'bwstep',
      sit = kind === 'wallsit'
    const foot = split ? [224, 173] : sit ? [178, 173] : [173, 173]
    const hip = split ? [174 + 7 * t, 114 + 24 * t] : sit ? [138, 109 + 27 * t] : [166 - 33 * t, 105 + 12 * t]
    const sh = ray(hip, -pi / 2 + (split ? 0.11 + 0.13 * t : sit ? 0 : 0.06 + 0.93 * t), 51)
    const front = elbow(hip, foot, split ? 39.5 : sit ? 37.9 : 34.7, -1)
    const back = split ? [124, 159] : at(foot, -10, -2)
    const rear = split ? elbow(hip, back, 39, -1) : at(front, -11, -2)
    let s = floor(56, 310) + (sit ? wallAt(108) : '')
    s +=
      leg(hip, rear, back, true, 0.92, split ? 1.16 : 0) +
      body(hip, sh, 0.93, sit ? 0 : split ? 0.13 : 0.14 + 0.68 * t) +
      leg(hip, front, foot, false, 0.94)
    if (split) {
      s += hand(sh, at(sh, -10, 24), at(hip, 6, -4))
    } else {
      const a = angle(hip, sh) + pi / 2
      s += local(sh, a, arm([6, 3], [25, 20], [5, 17], 8, deep) + hand([0, 1], [3, 27], [17, 7]))
    }
    if (kind === 'bwgood') return s + arcArrow([221, 42], [250, 63], [235, 104]) + arrow(133, 102, 99, 113)
    return s + arrow(split ? 91 : 234, 81, split ? 91 : 234, 125)
  }
  function quadruped() {
    const out = kind === 'firehydrant'
    const hip = out ? [164, 112] : [153, 108]
    const sh = out ? [232, 99] : [225, 108],
      a = angle(hip, sh)
    const resting = out ? [182, 154] : [164, 171],
      foot = out ? [128, 143] : [108, 169]
    const first = out ? [253, 150] : [239, 171],
      second = out ? [216, 174] : [220, 174]
    const hipNear = out ? at(hip, -7, 4) : hip
    let knee, ankle, pitch
    if (out) {
      // A rear three-quarter projection keeps the lifted knee apart from
      // the supporting shin. The calf stays bent as the thigh opens.
      knee = at(hipNear, -50 * sin(1.28 * t), 55 * cos(1.28 * t))
      ankle = ray(knee, pi + 0.08 + 0.46 * t, 49)
      pitch = pi + 0.08 + 0.46 * t
    } else {
      const b = pi / 2 + (pi / 2) * t
      knee = ray(hip, b, 63)
      ankle = ray(knee, b + pi / 2, 52)
      pitch = b + pi / 2
    }
    return (
      floor(28, 320) +
      leg(hip, resting, foot, true, 0.99, pi) +
      contact(at(sh, 7, -4), mixPt(sh, first, 0.47), first, true, 11) +
      body(hip, sh, 1, 1.26 + a) +
      contact(at(sh, -5, 2), mixPt(sh, second, 0.48), second, false, 11.7) +
      leg(hipNear, knee, ankle, false, 1, pitch) +
      local(hipNear, a, oval(-2, 1, 10, 6.4, gold, ink, 1.3)) +
      (out ? arcArrow([104, 104], [85, 89], [95, 70]) : arcArrow([61, 129], [36, 99], [65, 62]))
    )
  }
  function onecalf() {
    // Rotate around the ball of the supporting foot, keeping the toe fixed.
    const a = 0.64 * t
    const pt = (u, v) => [183 + u * cos(a) - v * sin(a), 180 + u * sin(a) + v * cos(a)]
    const ankle = pt(-14, -7),
      hip = at(ankle, -4, -65),
      sh = at(hip, 11, -46)
    const farK = at(hip, 10, 30),
      farAnkle = at(farK, -29, 18)
    const wall = [221, 65],
      w = at(wall, -1, 10)
    const shoeTop =
      path(
        'M190 180L183 180L' +
          pt(-20, 0) +
          ' Q' +
          pt(-22, -8) +
          ' ' +
          pt(-20, -13) +
          ' Q' +
          pt(-14, -9) +
          ' ' +
          pt(-8, -13) +
          ' Q' +
          pt(-4, -7) +
          ' 187 174Q192 175 190 180Z',
        shorts,
      ) +
      line(pt(-18, -2), pt(0, -2), '#fcf9ec', 2.6) +
      line(pt(0, -2), [189, 178], '#fcf9ec', 2.6) +
      line(pt(-8, -9), pt(-4, -7), gold, 2)
    const knee = at(mixPt(hip, ankle, 0.5), 3, 0)
    return (
      floor(69, 294) +
      wallAt(226) +
      leg(hip, farK, farAnkle, true, 0.91, 0.65) +
      contact(at(sh, 3, -4), elbow(sh, wall, 26, 1), wall, true, 9, -90) +
      body(hip, sh, 0.87, 0.1) +
      limb(knee, ankle, 11) +
      thigh(hip, knee, false, 0.9) +
      dot(...knee, 5, skin) +
      patch(knee, ankle, 0.44, 2.6) +
      shoeTop +
      contact(sh, elbow(sh, w, 27, 1), w, false, 10, -90) +
      arrow(112, 164, 112, 126)
    )
  }
  function pausePush() {
    // Same shoulder-width hand support and full elbow travel as the
    // standard press-up. Mark the existing bottom hold explicitly.
    return (
      push() +
      (t > 0.97
        ? dot(284, 105, 14, foam, ink) +
          line([281, 100], [281, 110], orange, 3.6) +
          line([287, 100], [287, 110], orange, 3.6)
        : '')
    )
  }
  // Centre low floor movements, keeping the whole contact plane intact.
  const lowerView = (draw) => () => G(pos(0, -23), draw())
  return {
    pikepush: lowerView(pike),
    selfcurl: oppose,
    narrowpush: plan,
    wallext: wallElbow,
    selfwrist: oppose,
    floorlat: plan,
    heelbridge: lowerView(bridge),
    selfer: outward,
    hollow: lowerView(hollow),
    kneeside: lowerView(sideKnee),
    superalt: lowerView(superalt),
    pronet: plan,
    wallsit: squat,
    bwstep: squat,
    singlebridge: lowerView(bridge),
    donkey: quadruped,
    onecalf,
    firehydrant: lowerView(quadruped),
    bwgood: squat,
    scappush: pausePush,
  }
})()

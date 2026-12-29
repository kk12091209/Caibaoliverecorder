// Smith rails, free kettlebells, tension bands and suspended grips share the
// same hand positions as the figure. All helpers stay local to these lessons.
const moregearDraw = (() => {
  const { sin, cos, PI } = Math
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const ray = (p, a, r) => at(p, r * cos(a), r * sin(a))
  const place = (p, d, a = 0, k = 1) => G(pos(...p) + ' rotate(' + (180 * a) / PI + ') scale(' + k + ')', d)
  const mirror = (p, sign, d) => G(pos(...p) + ' scale(' + sign + ' 1)', d)
  const elastic = (d, w = 3.5) => path(d, 'none', ink, w + 2.8) + path(d, 'none', '#ec8253', w)
  const pin = (p) => dot(...p, 4, gold, ink)
  const patch = (p, q) => {
    const d = mixPt(p, q, 0.48)
    return place(d, oval(0, -1, 8, 3.6, gold, ink, 1.25), Math.atan2(q[1] - p[1], q[0] - p[0]))
  }
  const sides = [-1, 1]
  const frontHead = (x, sh, hip, headY = sh - 21) =>
    place(
      [x, sh],
      limb([0, headY - sh + 8], [0, 9], 10) +
        G(
          'scale(1 ' + (hip - sh) / 47 + ')',
          path('M-17 48L-15 38L-24 10Q-28 -3 -9 -5Q0 6 9 -5Q28 -3 24 10L15 38L17 48Z', jersey) +
            line([-16, 44], [16, 44], mint, 2.8) +
            rect(-18, 47, 36, 10, 4, shorts),
        ) +
        head(0, headY - sh, 0.88, 0, true),
    )
  function frontLegs(x, hip, walk = 0, step = 0) {
    let s = ''
    for (const sign of sides) {
      const u = walk * sign
      const h = [x + 9 * sign, hip + 3],
        k = [180 + 15 * sign, 144 + 5 * u - 6 * Math.max(0, sign * step)]
      const ankle = [180 + 17 * sign + 4 * walk, 173 + 5 * u - 9 * Math.max(0, sign * step)]
      if (kind !== 'kbcarry') ankle[1] = 173
      const hem = mixPt(h, k, 0.45)
      s +=
        limb(h, k, 16) +
        limb(k, ankle, 12) +
        dot(...k, 5, skin) +
        limb(h, hem, 20, shorts) +
        line(at(h, sign * 8, 1), at(hem, sign * 8, 1), gold, 2.4) +
        mirror(ankle, sign, G('scale(' + (1 + 0.09 * u) + ')', shoe(0, 0)))
    }
    return s
  }
  function guides(left, right, top, limit) {
    let s =
      floor(25, 335) +
      beam([left - 29, 175], [right + 29, 175], 7, steel) +
      beam([left - 18, top], [right + 18, top], 7)
    for (const x of [left, right]) {
      const p = x + (x === left ? -16 : 16)
      s += beam([p, top], [p, 172], 7, steel) + beam([x, top], [x, 172], 4)
      for (let y = top + 12; y < 168; y += 13) s += dot(p, y, 1.7, ink)
      s += rect(x - 6, limit, 12, 7, 2, gold)
    }
    return s
  }
  function smithFront() {
    const press = kind === 'smithohp'
    const shoulders = press ? 82 : 63 - 10 * t,
      bar = press ? 26 + 52 * t : shoulders + 54
    let s = guides(93, 267, 11, press ? 88 : 131)
    if (press) {
      s +=
        beam([180, 135], [180, 172], 9) + rect(153, 43, 54, 93, 8, shorts) + rect(144, 132, 72, 10, 4, shorts)
      for (const sign of sides) {
        const k = [180 + sign * 31, 133],
          foot = [180 + sign * 35, 173]
        s +=
          limb([180 + sign * 11, 123], k, 20, shorts) +
          limb(k, foot, 13) +
          dot(...k, 8, skin, ink) +
          mirror(foot, sign, shoe(0, 0))
      }
    } else s += frontLegs(180, 106)
    s += frontHead(180, shoulders, press ? 122 : 106, press ? 59 : 40)
    const hands = []
    for (const sign of sides) {
      const sh = [180 + sign * 21, shoulders],
        wr = [180 + sign * (press ? 49 : 32), bar]
      const e = press ? elbow(sh, wr, 31.5, sign) : mixPt(sh, wr, 0.5)
      hands.push(wr)
      s += arm(sh, e, wr, 10.5)
      s += press
        ? dot(...sh, 6.4, gold, ink)
        : path(
            'M' +
              [180 + sign * 6, 52] +
              ' L' +
              at(sh, 0, -4) +
              ' L' +
              at(sh, -sign * 3, 5) +
              ' L' +
              [180 + sign * 6, 60] +
              'Z',
            gold,
            ink,
            1.3,
          )
    }
    s += beam([55, bar], [305, bar], 5)
    for (const sign of sides) {
      s += mirror(
        [180, bar],
        sign,
        rect(81, -9, 12, 18, 3, steel) +
          rect(100, -18, 11, 36, 3, shorts) +
          line([105, -13], [105, 13], steel, 2),
      )
      s += press
        ? arrow(180 + sign * 142, 30, 180 + sign * 142, 72)
        : arrow(180 + sign * 58, 87, 180 + sign * 58, 62)
    }
    return s + hands.map((p) => held(...p)).join('')
  }
  function smithSide() {
    const row = kind === 'smithrow'
    const ankle = [168, 173],
      knee = row ? [179, 135] : ray(ankle, -1.48 + 0.25 * t, 34)
    const hip = row ? [143, 115] : ray(knee, -1.7 - 0.85 * t, 34)
    const sh = row ? [190, 85] : ray(hip, -1.5 + 0.88 * t, 47)
    const bar = row ? 139 - 32 * t : sh[1] + Math.sqrt(55 * 55 - (186 - sh[0]) ** 2)
    const far = [196, bar - 2],
      near = [176, bar + 2]
    const reach = (p, q, f) => arm(p, row ? elbow(p, q, 27.3, 1) : mixPt(p, q, 0.5), q, 10, f ? deep : skin)
    let s = guides(148, 224, 8, row ? 154 : 171)
    s +=
      rect(218, bar - 14, 12, 18, 3, steel) +
      place([224, bar - 6], plate(0, 0), 0, 0.79) +
      beam([224, bar - 6], far, 4) +
      dbLeg(hip, at(knee, 10, -1), at(ankle, 13, -2), true) +
      reach(at(sh, 10, -2), far, true) +
      held(...far) +
      dbShirt(hip, sh, row) +
      dbLeg(hip, knee, ankle)
    if (!row) s += patch(mixPt(hip, knee, 0.42), knee)
    s +=
      reach(at(sh, -10, 2), near, false) +
      beam(far, [148, bar + 6], 4) +
      rect(142, bar - 3, 12, 18, 3, steel) +
      place([148, bar + 6], plate(0, 0), 0, 0.86) +
      held(...near)
    return s + (row ? arrow(269, 141, 269, 108) : arrow(269, 108, 269, 153) + arrow(107, 99, 72, 99))
  }
  function bell(p, tilt = 0) {
    return place(
      p,
      path('M-9 16Q-15 0 -6 0H6Q15 0 9 16', 'none', ink, 5) +
        path('M-8 12 Q-17 17 -10 30Q0 34 10 30Q17 17 8 12Z', '#335756') +
        path('M-8 20Q-7 16 -3 16', 'none', mint, 2.4) +
        line([-5, 27], [5, 27], gold, 2.5),
      tilt,
      0.92,
    )
  }
  function kbrow() {
    const h = [132, 108],
      sh = [181, 79],
      w = [181 - 22 * t, 136 - 33 * t],
      support = [219, 127]
    return (
      floor(44, 319) +
      dbBench(204, 132, 91) +
      dbLeg(h, [165, 130], [173, 172], true) +
      arm(at(sh, 6, -1), elbow(at(sh, 6, -1), support, 29.5, -1), support, 10, deep) +
      palm(...support) +
      dbShirt(h, sh, true) +
      dbLeg(h, [137, 143], [114, 173]) +
      arm(sh, elbow(sh, w, 28.7, 1), w, 11) +
      bell(w) +
      held(...w) +
      arcArrow([77, 151], [61, 128], [79, 104])
    )
  }
  function kbfront() {
    const walk = kind === 'kbcarry',
      cyclic = Number.isFinite(cardioPhase)
    // Preserve the balanced starting stance during the setup phase and
    // finish on the opposite step, matching the final static illustration.
    const progress = cyclic ? Math.max(0, Math.min(1, (cardioPhase - 0.56) / 2.24)) : 0
    const phase = 2 * PI * 2.75 * progress
    const stride = cyclic ? sin(phase) : returning ? 2 * t - 1 : t
    const swing = walk ? stride : 0
    const x = 180 + 2 * swing,
      y = walk ? 62 + 1.3 * Math.abs(swing) : 69
    const sh = [x - 21, y],
      w = walk ? at(sh, -14, 53 - 2 * swing) : [x - 35 + 7 * t, 64 - 51 * t]
    const e = walk ? mixPt(sh, w, 0.5) : elbow(sh, w, 28.6, -1)
    const other = [x + 21, y],
      free = at(other, walk ? 14 : 23, walk ? 49 + 5 * swing : 41)
    let s =
      floor(64, 296) +
      frontLegs(x, 107, swing, cyclic ? cos(phase) * Math.min(1, progress * 20) : 0) +
      frontHead(x, y, 107)
    if (walk) s += path('M' + [x + 14, y + 19] + ' l4 20 -9 1 -4 -19Z', gold, ink, 1.4)
    s +=
      arm(other, at(other, 10, 26), free, 10) +
      held(...free) +
      bell(w, walk ? 0 : 0.92 - 0.28 * t) +
      arm(sh, e, w, 10.5) +
      held(...w)
    if (!walk) return s + dot(...sh, 6.5, gold, ink) + arrow(101, 71, 101, 19)
    // Both steps advance toward the viewer, including the third pose.
    return s + (returning ? arrow(256, 169, 244, 125) : arrow(244, 125, 256, 169))
  }
  function mat() {
    return floor(34, 326) + rect(51, 174, 258, 7, 3, mint, steel, 1.5)
  }
  function bandrow() {
    const h = [120, 161],
      sh = [124, 106]
    let s = mat()
    for (const far of [true, false]) {
      const k = far ? [181, 139] : [172, 143],
        a = far ? [240, 163] : [230, 165]
      const p = far ? at(sh, 6, -3) : sh,
        w = at(p, 55 - 40 * t, 18 + 3 * t)
      const end = at(a, 7, -10)
      if (!far) s += dbShirt(h, sh, true)
      s +=
        limb(k, a, 12, far ? deep : skin) +
        limb(h, k, 16, far ? deep : skin) +
        limb(h, mixPt(h, k, 0.45), 22, shorts) +
        shoe(...a, -84) +
        elastic('M' + w + ' L' + end + ' q5 4 0 8', 3) +
        arm(p, elbow(p, w, 29.1, 1), w, 10, far ? deep : skin) +
        held(...w)
    }
    return s + arrow(221, 91, 170, 91)
  }
  function bandpull() {
    const a = 0.06 + 1.41 * t,
      hands = []
    let s = oval(180, 99, 85, 56, '#193e3010')
    for (const sign of sides) {
      s += mirror([180, 80], sign, rect(9, -2, 19, 41, 8, shorts) + line([13, 24], [25, 24], gold, 2.5))
    }
    s += rect(146, 53, 68, 42, 17, jersey)
    for (const sign of sides) {
      const p = [180 + 30 * sign, 75],
        e = at(p, sin(a) * 42 * sign, cos(a) * 42)
      const w = at(e, sin(a - 0.16) * 41 * sign, cos(a - 0.16) * 41)
      hands.push(w)
      s +=
        arm(p, e, w, 13) +
        oval(p[0], p[1] - 6, 8, 5, gold, ink) +
        arcArrow([180 + sign * 48, 175], [180 + sign * 103, 162], [180 + sign * 124, 117])
    }
    return (
      s + elastic('M' + hands[0] + ' L' + hands[1]) + hands.map((w) => held(...w)).join('') + crown(180, 64)
    )
  }
  function bandtri() {
    const sh = [159, 63],
      e = [151, 92],
      w = ray(e, 3.68 - 1.98 * t, 29),
      anchor = [165, 72]
    return (
      floor(66, 294) +
      frontLegs(180, 106) +
      frontHead(180, 63, 106) +
      arm([202, 63], [209, 89], anchor, 10, deep) +
      arm(sh, e, w, 11) +
      patch(sh, e) +
      elastic('M' + anchor + ' L' + w) +
      held(...anchor) +
      held(...w) +
      arcArrow([104, 78], [95, 110], [125, 133])
    )
  }
  function bandsquat() {
    const ankle = [169, 173],
      k = ray(ankle, -1.48 + 0.43 * t, 36)
    const h = ray(k, -1.69 - 1.31 * t, 37),
      sh = ray(h, -1.49 + 0.4 * t, 50)
    let s = floor(44, 316)
    for (const far of [true, false]) {
      const a = far ? at(ankle, 11, -2) : ankle,
        p = far ? at(sh, 9, -2) : sh,
        w = at(p, 14, 6)
      if (!far) s += dbShirt(h, sh)
      s += dbLeg(h, far ? at(k, 10, -2) : k, a, far)
      if (!far) s += patch(mixPt(h, k, 0.42), k)
      s +=
        elastic('M' + at(a, 1, 7) + ' l14 0 L' + w, 3.4) +
        arm(p, at(p, 8, 29), w, 9.5, far ? deep : skin) +
        held(...w)
    }
    return s + arrow(246, 64, 246, 110) + arrow(119, 110, 87, 122)
  }
  function bandbridge() {
    const sh = [111, 160],
      h = ray(sh, -0.395 * t, 70)
    const a = [231, 167],
      k = elbow(h, a, 52, -1)
    const farK = at(k, 14, -7),
      farA = at(a, 12, -3)
    const near = mixPt(h, k, 0.63),
      far = mixPt(at(h, 7, -4), farK, 0.63)
    const hand = [167, 170]
    // Keep the back of the head on the mat while the hip pivots about
    // the shoulder contact, instead of turning the neck with the torso.
    const body =
      limb(sh, [97, 159], 9) +
      head(89, 158, 0.88, -84) +
      place(
        sh,
        path('M-3 12 Q-11 2 -5 -11 L70 -11 L70 11Z', jersey) +
          line([58, -10], [58, 10], mint, 3) +
          rect(62, -12, 17, 24, 5, shorts),
        -0.395 * t,
      )
    return (
      mat() +
      dbLeg(at(h, 6, -3), farK, farA, true) +
      body +
      dbLeg(h, k, a) +
      dot(h[0] - 3, h[1] + 2, 7, gold, ink) +
      elastic(
        'M' +
          at(near, -8, -4) +
          ' L' +
          at(far, -8, -5) +
          ' Q' +
          at(far, 6, -11) +
          ' ' +
          at(far, 9, 3) +
          ' L' +
          at(near, 9, 5) +
          ' Q' +
          at(near, -3, 9) +
          ' ' +
          at(near, -8, -4),
        5,
      ) +
      arm(sh, [139, 168], hand, 9) +
      palm(...hand) +
      arrow(153, 112, 153, 76)
    )
  }
  function chinup() {
    const y = 108 - 53 * t,
      hip = y + 37
    let s = beam([94, 51], [266, 51], 6, steel)
    for (const sign of sides) {
      const x = 180 + sign * 85
      s += beam([x, 51], [x, 15], 6) + beam([x - 12, 13], [x + 12, 13], 6) + pin([x, 51])
      const k = [180 + sign * 11, hip + 24],
        a = [180 - sign * 5, hip + 42 - (sign < 0 ? 5 : 0)]
      const h = [180 + sign * 8, hip]
      s +=
        limb(k, a, 10) +
        mirror(a, -sign, G('scale(.78)', shoe(0, 0, 24))) +
        limb(h, k, 13) +
        limb(h, mixPt(h, k, 0.58), 17, shorts) +
        line(at(h, 7 * sign, 0), at(h, 9 * sign, 11), gold, 2.2) +
        dot(...k, 5, skin)
    }
    s += frontHead(180, y, hip, y - 20)
    for (const sign of sides) {
      const sh = [180 + sign * 18, y],
        w = [180 + sign * 28, 51],
        e = elbow(sh, w, 29.2, sign)
      s += arm(sh, e, w, 10) + patch(sh, e)
    }
    s += beam([111, 51], [249, 51], 6, steel)
    for (const sign of sides) {
      s += mirror(
        [180 + sign * 28, 51],
        sign,
        rect(-7, -5, 14, 12, 4, skin) +
          line([-2, -5], [-2, 0], deep, 1.7) +
          line([2, -5], [2, 0], deep, 1.7) +
          oval(5, 3, 3, 3.5, skin, ink, 1.3),
      )
    }
    return G('translate(9 3) scale(.95)', s + arrow(68, 114, 68, 62))
  }
  function suspension() {
    const tri = kind === 'trxtri'
    const a = tri ? 0.39 + 0.43 * t : -0.77 + 0.3 * t * t
    const ankle = tri ? [117, 173] : [228, 173]
    const sh = ray(ankle, a - PI / 2, 130),
      h = mixPt(ankle, sh, 0.585),
      k = mixPt(ankle, h, 0.5)
    const hook = tri ? [130, 12] : [266, 12]
    // Straps have a fixed length. Each handle follows an arc about its
    // overhead anchor and the elbow is solved from that position.
    const w = ray(hook, tri ? 0.74 - 0.29 * t : 2.48 + 0.4 * t, tri ? 117 : 86.5)
    const e = elbow(sh, w, 31.5, 1)
    const offset = (p) => at(p, tri ? 10 : 9, -5)
    function strap(start, end) {
      const stop = mixPt(end, start, 0.135),
        clip = mixPt(end, start, 0.66)
      const theta = Math.atan2(start[1] - end[1], start[0] - end[0])
      return (
        beam(start, stop, 3, gold) +
        line(start, clip, shorts, 5) +
        pin(start) +
        place(clip, rect(-4, -5, 8, 10, 2, mint), theta) +
        place(end, path('M0 -8L13 0L0 8', 'none', ink, 3) + line([0, -8], [0, 8], steel, 5), theta)
      )
    }
    const farHook = at(hook, 10, 0)
    const strapLine = strap(hook, w)
    return (
      floor(55, 304) +
      beam(at(hook, -23, 0), at(hook, 33, 0), 6) +
      dbLeg(h, offset(k), at(ankle, 11, -1), true) +
      strap(farHook, offset(w)) +
      arm(offset(sh), offset(e), offset(w), 9, deep) +
      held(...offset(w)) +
      (tri ? strapLine : '') +
      dbShirt(h, sh) +
      dbLeg(h, k, ankle) +
      (tri ? '' : strapLine) +
      arm(sh, e, w, 10) +
      patch(sh, e) +
      held(...w) +
      (tri ? arcArrow([262, 49], [251, 79], [270, 110]) : arcArrow([69, 108], [73, 69], [102, 43]))
    )
  }
  return {
    smithohp: smithFront,
    smithshrug: smithFront,
    smithrow: smithSide,
    smithrdl: smithSide,
    kbrow,
    kbpress: kbfront,
    kbcarry: kbfront,
    bandrow,
    bandpull,
    bandtri,
    bandsquat,
    bandbridge,
    chinup,
    trxcurl: suspension,
    trxtri: suspension,
  }
})()

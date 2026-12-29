// A lever's grip and weight pin have a fixed angular offset about the
// same axle. The athlete follows the moving grip, not a linear tween.
const uppergearDraw = (() => {
  const add = (p, x, y) => [p[0] + x, p[1] + y]
  const ray = (p, a, r, s = 1) => add(p, s * r * Math.cos(a), r * Math.sin(a))
  const rot = (p, a, d) => G(pos(...p) + ' rotate(' + (a * 180) / Math.PI + ')', d)
  const hub = (p) => dot(...p, 7, mint, ink) + dot(...p, 3, gold, ink)
  const load = (p, r = 1) => G(pos(...p) + ' scale(' + r + ')', plate(0, 0))
  const front = (x, s, d) => G(pos(x, 0) + ' scale(' + s + ' 1)', d)
  const base = (l, r) => floor(21, 339) + beam([l, 175], [r, 175], 7, steel)
  const seat = (x, y) =>
    beam([x, y], [x, 171], 8) + rect(x - 24, y, 57, 10, 4, shorts) + dot(x, y + 20, 4, gold, ink)
  const frontShirt = (y = 122) =>
    G(
      pos(180, y),
      limb([0, -57], [0, -42], 11) +
        path('M-17 1 L-16 -9 L-24 -36 Q-26 -49 -10 -50 Q0 -40 10 -50 Q26 -49 24 -36 L16 -9 L17 1Z', jersey) +
        line([-15, -2], [15, -2], mint, 2.6) +
        rect(-18, 0, 36, 9, 3, shorts) +
        head(0, -68, 0.88, 0, true),
    )
  function standing(x) {
    let s = ''
    for (const sign of [-1, 1]) {
      const hip = [x + 9 * sign, 112],
        knee = [x + 13 * sign, 142],
        ankle = [x + 18 * sign, 173]
      s += limb(hip, knee, 15) + limb(knee, ankle, 12) + dot(...knee, 5, skin)
      s += front(x, sign, shoe(18, 173)) + limb(hip, [x + sign * 11, 128], 20, shorts)
      s += line([x + 17 * sign, 112], [x + 20 * sign, 128], gold, 2.5)
    }
    return s + rect(x - 19, 106, 38, 11, 3, shorts)
  }

  function declinepress() {
    const pivot = [215, 13],
      a = 2.29 - 0.46 * t
    const hand = ray(pivot, a, 81),
      pin = ray(pivot, a - 1.24, 91)
    const hip = [142, 119],
      sh = [135, 66]
    let s =
      base(70, 293) +
      beam([263, 173], [263, 29], 7) +
      beam([263, 29], pivot, 7) +
      beam([263, 139], [229, 174], 6) +
      beam([99, 174], [135, 134], 6)
    s += seat(140, 131) + beam([126, 126], [116, 44], 11, shorts)
    s += beam(pivot, pin, 7) + beam(pivot, hand, 6) + hub(pivot) + load(pin, 1.1)
    s += dbLeg(hip, [182, 118], [181, 173], true) + torso(hip, sh) + dbLeg(hip, [197, 123], [200, 173])
    s +=
      line(add(hand, 0, -11), add(hand, 0, 10), ink, 7) +
      arm(sh, elbow(sh, hand, 32, 1), hand, 11) +
      held(...hand)
    return s + arrow(212, 104, 248, 123)
  }

  // Both rows keep the chest against the pad. A low fulcrum gives a
  // horizontal reach; the high-row grip starts above the shoulder.
  function row() {
    const high = kind === 'highrow'
    const pivot = high ? [258, 93] : [190, 149],
      a = high ? -2.32 - 0.88 * t : -1.41 - 0.77 * t
    const hand = ray(pivot, a, high ? 87 : 76)
    const pin = ray(pivot, a + (high ? 3.02 : 1.28), high ? 65 : 73)
    const hip = [131, 119],
      sh = high ? [146, 67] : [139, 68]
    let s = base(79, 301) + seat(131, 131)
    s += beam([91, 174], [130, 142], 6) + beam([188, 173], [170, 87], 7)
    if (high) s += beam([249, 174], pivot, 8) + beam(pivot, [289, 174], 6)
    else s += beam([218, 174], pivot, 8) + beam(pivot, [157, 173], 6)
    s += beam(pivot, pin, 7) + beam(pivot, hand, 6) + hub(pivot) + load(pin, 1.03)
    s += dbLeg(hip, [175, 120], [180, 172], true) + dbShirt(hip, sh, true) + dbLeg(hip, [185, 123], [197, 172])
    const chest = add(sh, 18, 4)
    const near = high ? add(sh, 8 * (1 - t), 3) : sh
    s += beam(chest, add(chest, -6, 28), 10, shorts)
    if (!high) s += beam(pivot, hand, 5, steel) + hub(pivot)
    s +=
      line(add(hand, 0, -11), add(hand, 0, 11), ink, 7) +
      arm(near, elbow(near, hand, 32, 1), hand, 11) +
      held(...hand)
    return s + (high ? arrow(281, 23, 245, 56) : arrow(239, 40, 189, 48))
  }

  function overhead() {
    const down = kind === 'platepull'
    let s = base(46, 314) + beam([180, 136], [180, 172], 9)
    if (!down) s += rect(152, 49, 56, 83, 8, shorts)
    s += rect(144, 131, 72, 10, 5, shorts)
    for (const sign of [-1, 1]) {
      const axis = [180 + sign * 118, down ? 21 : 14]
      s += beam(axis, [axis[0], 173], 7) + beam([axis[0], 137], [180 + sign * 83, 173], 6)
      s += beam(axis, add(axis, -sign * 81, 0), 6)
      const knee = [180 + 32 * sign, 134],
        ankle = [180 + 37 * sign, 173]
      s +=
        limb(knee, ankle, 12) +
        front(180, sign, shoe(37, 173)) +
        limb([180 + 11 * sign, 125], knee, 19, shorts) +
        dot(...knee, 9, skin, ink)
    }
    s += frontShirt()
    if (down) {
      s += path('M159 85 L170 91 L164 109Z M201 85 L190 91 L196 109Z', gold, ink, 1.3)
      s += beam([180, 155], [180, 120], 5) + rect(143, 115, 74, 10, 5, shorts) + hub([180, 120])
    }
    for (const sign of [-1, 1]) {
      const pivot = [180 + sign * 118, down ? 21 : 14]
      const a = down ? 3.13 - 0.72 * t : 2.35 + 0.67 * t
      const grip = ray(pivot, a, down ? 81 : 85, sign)
      const pin = ray(pivot, a - (down ? 2.19 : 0.35), 39, sign)
      const sh = [180 + 22 * sign, 81]
      s += beam(pivot, grip, 6) + beam(pivot, pin, 6, steel) + hub(pivot) + load(pin, 0.96)
      // Project the near-vertical forearm with both hands moving in
      // unison. Foreshortening decreases as the elbow bends.
      const dx = grip[0] - sh[0],
        dy = grip[1] - sh[1],
        d = Math.hypot(dx, dy)
      const upper = 31.9 + 6 * (down ? t : 1 - t),
        reach = (upper * upper - 900 + d * d) / (2 * d)
      const height = sign * Math.sqrt(Math.max(0, upper * upper - reach * reach))
      const e = [sh[0] + (reach * dx - height * dy) / d, sh[1] + (reach * dy + height * dx) / d]
      s += line(add(grip, -10, 0), add(grip, 10, 0), ink, 7) + arm(sh, e, grip, 11) + held(...grip)
      if (!down) s += oval(...sh, 6, 6, gold, ink)
      const x = 180 + sign * 90
      s += down ? arrow(x, 55, x, 103) : arrow(x, 115, x, 77)
    }
    return s
  }

  function pullover() {
    const hip = [145, 128],
      sh = [137, 76],
      a = -0.92 + 2.28 * t
    const e = ray(sh, a, 34),
      hand = ray(e, a - Math.PI / 2, 30)
    const pad = ray(e, a + Math.PI / 2, 10)
    let s = base(54, 266) + stack(75, 22, 151, 22 * t) + beam([93, 32], [112, 76], 6)
    s += seat(145, 140) + beam([122, 124], [115, 61], 11, shorts) + beam([78, 174], [146, 144], 6)
    s +=
      dbLeg(hip, [188, 129], [180, 173], true) +
      limb([132, 78], [126, 61], 10) +
      path('M132 129 L118 83 Q113 68 128 67 L141 69 Q154 71 154 88 L157 129Z', jersey) +
      path('M121 84 Q131 91 137 87 L132 111 Q126 104 121 84Z', gold, ink, 1.2) +
      line([133, 123], [156, 123], mint, 3) +
      rect(131, 126, 28, 13, 5, shorts) +
      head(124, 55, 0.84, -8) +
      dbLeg(hip, [197, 132], [200, 173])
    s += beam([155, 149], [155, 120], 5, steel) + beam([144, 120], [173, 120], 8, shorts)
    // The elbow, pad and handle rotate together about the shoulder.
    // The forearm remains at a right angle to the upper arm.
    s +=
      beam(sh, pad, 6, steel) +
      beam(pad, hand, 4, steel) +
      dot(...pad, 10, shorts, ink) +
      dot(...pad, 4, mint, ink)
    s += arm(sh, e, hand, 11) + held(...hand) + hub(sh)
    return s + arcArrow([207, 32], [246, 69], [222, 112])
  }

  function triextend() {
    const hip = [128, 116],
      sh = [138, 63],
      e = [168, 89]
    const hand = ray(e, -1.32 + 1.92 * t, 33)
    let s = base(66, 302) + seat(128, 129) + stack(276, 20, 154, 21 * t)
    s += beam([81, 173], [126, 135], 6) + beam([241, 172], [187, 92], 7)
    s += beam([183, 92], [255, 92], 6) + beam([187, 92], e, 6)
    s += dbLeg(hip, [176, 117], [181, 172], true) + dbShirt(hip, sh) + dbLeg(hip, [182, 123], [194, 172])
    s += beam([133, 71], [170, 102], 12, shorts) + beam(e, hand, 7, steel)
    s += arm(sh, e, hand, 12) + rot([151, 77], 0.72, oval(0, 2.6, 10, 3.6, gold)) + held(...hand) + hub(e)
    return s + arcArrow([209, 43], [244, 62], [226, 84])
  }
  function roller() {
    // Two wrists alternate on one rigid spindle. The centre spool turns
    // continuously, shortening the free segment by the wound length.
    const x = 136,
      y = 95,
      center = [196, y],
      theta = 4 * Math.PI * t,
      plateY = 161 - 46 * t
    let s = floor(52, 301) + dbLeg([x, 111], [x + 15, 140], [x + 18, 173], true)
    s += G(
      pos(x, 111),
      limb([1, -58], [1, -43], 10) +
        path('M-14 2 L-20 -41 Q-20 -55 -7 -54 Q1 -47 9 -54 Q20 -51 18 -40 L13 -2Z', jersey) +
        line([-13, -3], [13, -3], mint, 3) +
        rect(-15, 0, 30, 12, 4, shorts) +
        head(3, -73, 0.92, 0),
    )
    s += dbLeg([x, 111], [x - 12, 142], [x - 16, 173])
    const hands = []
    for (const sign of [-1, 1]) {
      const sh = [x - sign * 16, 63 + sign * 3],
        e = [x + 16 - sign * 17, 94 + sign * 5]
      const w = add(center, -sign * 21, sign * 4)
      hands.push(w)
      s +=
        arm(sh, e, w, 10) +
        rot(mixPt(e, w, 0.46), Math.atan2(w[1] - e[1], w[0] - e[0]), oval(0, -1.8, 8, 2.7, gold))
    }
    s += line(center, [196, plateY], ink, 2.1) + beam([196, plateY - 8], [196, plateY + 7], 4)
    s +=
      oval(196, plateY + 3, 20, 7, '#345b55', ink) +
      oval(196, plateY, 20, 6, '#4b6b66', ink) +
      dot(196, plateY, 3, gold, ink)
    s += beam(add(center, -36, 7), add(center, 36, -7), 5, steel)
    s += rot(
      center,
      -0.2,
      rect(-7, -7 - 2 * t, 14, 14 + 4 * t, 3, shorts) +
        line([-5, -4 * Math.sin(theta)], [5, -4 * Math.sin(theta)], gold, 2.5),
    )
    for (const [i, p] of hands.entries()) {
      const twist = (i ? 1 : -1) * 0.74 * Math.sin(theta)
      s += rot(
        p,
        -0.2 + twist,
        rect(-7, -6, 14, 12, 5, skin, ink, 1.6) +
          line([-3, -4], [-3, 0], deep, 1.4) +
          line([1, -4], [1, 0], deep, 1.4),
      )
    }
    s += rot(add(center, 36, -7), theta, dot(0, 0, 6, shorts, ink) + line([0, 0], [4, 0], gold, 2.4))
    return s + arcArrow([179, 76], [194, 45], [217, 66]) + arrow(251, 157, 251, 110)
  }

  // Overhead view: each vertical forearm rests against a tall pad. Elbows
  // travel in a circular path and stay bent as the two pads come together.
  function pecdeck() {
    const y = 67,
      a = 0.18 + 1.48 * t
    let s = oval(180, y, 99, 46, '#223e3412') + beam([180, 25], [180, 95], 9)
    s += rect(120, 10, 120, 28, 7, mint) + rect(134, 16, 92, 14, 4, steel)
    for (const sign of [-1, 1]) {
      const axis = [180 + sign * 26, y]
      s += beam([180 + sign * 42, 25], axis, 6) + dot(...axis, 9, mint, ink)
    }
    s += topAthlete(y, true, false)
    for (const sign of [-1, 1]) {
      const sh = [180 + 26 * sign, y]
      const e = ray(sh, a, 56, sign),
        pad = ray(e, a + Math.PI / 2, 10, sign)
      const hand = ray(e, a + Math.PI / 2, 14, sign)
      const hinge = ray(sh, a - 0.4, 30, sign)
      s += beam(sh, hinge, 6) + beam(hinge, pad, 6, steel) + dot(...hinge, 4, mint, ink)
      s += rot(pad, sign * a, rect(-18, -8, 36, 16, 4, shorts) + line([-14, 0], [14, 0], steel, 2.5))
      s += limb(sh, e, 13) + dot(...e, 7, skin, ink)
      s += arm(e, mixPt(e, hand, 0.5), hand, 11) + held(...hand)
      s += arcArrow([180 + sign * 111, 98], [180 + sign * 91, 161], [180 + sign * 37, 177])
    }
    return s + crown(180, y - 4)
  }

  function shrugger() {
    const a = 0.12 + 0.136 * t,
      y = 68 - 12 * t
    let s = base(41, 319) + standing(180) + limb([180, 44], [180, 64], 11)
    s += path(
      'M163 106 L163 96 Q150 ' +
        (y + 6) +
        ' 157 ' +
        (y - 4) +
        ' L172 54 Q180 62 188 54 L203 ' +
        (y - 4) +
        ' Q210 ' +
        (y + 6) +
        ' 197 96 L197 106Z',
      jersey,
    )
    s += line([164, 105], [196, 105], mint, 2.7)
    for (const sign of [-1, 1]) {
      const pivot = [180 + sign * 128, 138],
        sh = [180 + 23 * sign, y]
      const grip = ray(pivot, Math.PI + a, 93, sign)
      const pin = ray(pivot, Math.PI + a + 0.24, 54, sign)
      s += beam([pivot[0], 174], pivot, 7) + beam(pivot, [180 + sign * 99, 173], 6)
      s += beam(pivot, grip, 7) + beam(pivot, pin, 6) + hub(pivot) + load(pin, 1.13)
      s += front(180, sign, path('M7 54 L22 ' + (y - 6) + ' L21 ' + (y + 4) + ' Q9 64 7 54Z', gold, ink, 1.2))
      s +=
        line(add(grip, -8, 0), add(grip, 8, 0), ink, 7) +
        arm(sh, mixPt(sh, grip, 0.5), grip, 11) +
        held(...grip)
      s += arrow(180 + sign * 61, 82, 180 + sign * 61, 45)
    }
    return s + head(180, 36, 0.88, 0, true)
  }
  return {
    declinepress,
    highrow: row,
    platepull: overhead,
    platerow: row,
    plateshoulder: overhead,
    pullover,
    triextend,
    roller,
    pecdeck,
    shrugger,
  }
})()

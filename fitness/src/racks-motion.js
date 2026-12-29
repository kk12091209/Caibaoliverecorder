// Free weights and stands. The moving bar, plates and wrists share
// one axis, independent of the stationary hooks and safety catches.
const racksDraw = (() => {
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const deg = (a) => (a * 180) / Math.PI
  const turn = (p, a, x, y) => at(p, x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a))
  const rotate = (p, a, d) => G(pos(...p) + ' rotate(' + deg(a) + ')', d)
  const sides = [-1, 1]
  const pin = (p) => dot(...p, 5.4, mint, ink) + dot(...p, 2.5, gold, ink)
  const thigh = (p, q) =>
    rotate(mixPt(p, q, 0.73), Math.atan2(q[1] - p[1], q[0] - p[0]), oval(0, -2, 7.5, 3.2, gold))
  const weight = (p, side, r) =>
    oval(p[0] - 4 * side, p[1], r * 0.58, r, steel, ink) +
    oval(...p, r * 0.58, r, shorts, ink) +
    oval(...p, r * 0.39, r * 0.76, '#234643', steel, 1.3) +
    dot(...p, 3.9, mint, ink)
  function bar(c, half, slope, grip) {
    const point = (x) => at(c, x, slope * x)
    let s = beam(point(-half - 13), point(half + 13), 3.7, '#d9e8df')
    for (const k of sides)
      s +=
        weight(point(k * half), k, 15) +
        beam(point(k * half), point(k * (half + 13)), 4, steel) +
        line(point(k * (half + 7)), point(k * (half + 8)), gold, 5)
    return { near: point(grip), far: point(-grip), s }
  }
  function frontSquat() {
    const shin = 0.16 + 0.5 * t,
      th = 0.16 + 1.37 * t,
      ankle = [159, 173]
    const knee = turn(ankle, shin, 0, -35),
      hip = turn(knee, -th, 0, -39)
    // Keep the front rack over midfoot through the entire squat.
    const a = Math.asin((157 - hip[0]) / 49),
      sh = turn(hip, a, 0, -49)
    const load = bar([165, sh[1] + 1], 56, 0.14, 14)
    let s = floor(37, 316) + beam([50, 175], [279, 175], 7) + beam([82, 13], [253, 13], 7)
    for (const x of [82, 253]) {
      s += beam([x, 13], [x, 174], 8) + beam([x, 142], [x + (x === 82 ? -24 : 24), 175], 6)
      for (let y = 28; y < 146; y += 13) s += dot(x, y, 2, steel, ink)
    }
    s +=
      beam([82, 112], [253, 112], 5, steel) +
      beam([253, 53], [237, 53], 5) +
      line([237, 53], [237, 47], ink, 4)
    for (const x of [82, 253]) s += rect(x - 7, 106, 14, 12, 3, gold)
    s +=
      dbLeg(hip, at(knee, -12, -3), at(ankle, -15, 0), true) +
      arm(at(sh, -9, -1), at(sh, 19, 6), load.far, 10, deep)
    s += dbShirt(hip, sh) + dbLeg(hip, knee, ankle) + thigh(hip, knee)
    s += arm(at(sh, 4, 4), at(sh, 38, 7), load.near, 11) + load.s + held(...load.far) + held(...load.near)
    return s + arrow(307, 50, 307, 107)
  }
  function olympic() {
    const hip = [205, 121],
      sh = [147, 121]
    const load = bar(at(sh, 18 * t, -58 + 39 * t), 68, 0.21, 21)
    let s = floor(25, 320) + beam([41, 175], [244, 175], 7) + dbBench(99, 137, 135)
    for (const x of [48, 212]) {
      const y = x === 48 ? 45 : 78
      s += beam([x, 175], [x, y - 10], 7) + beam([x, 151], [x + 22, 175], 5)
      s += beam([x, y], [x + 9, y], 4, steel) + line([x + 9, y], [x + 9, y - 6], ink, 4)
    }
    s +=
      dbLeg(hip, [239, 117], [232, 173], true) +
      arm(at(sh, -11, -2), at(load.far, 3 - 6 * t, 29), load.far, 10, deep)
    s +=
      torso(hip, sh) +
      dbLeg(hip, [251, 122], [256, 173]) +
      arm(at(sh, 11, 2), at(load.near, -3 + 6 * t, 29), load.near, 11)
    return s + load.s + held(...load.near) + held(...load.far) + arrow(266, 46, 284, 85)
  }
  function flat() {
    const hip = [222, 121],
      sh = [164, 121]
    // The elbows stay slightly bent as one dumbbell sweeps past the head.
    const a = -1.31 - 1.34 * t,
      e = turn(sh, a, 35, 0),
      w = turn(e, a - 0.29, 34, 0)
    let s = floor(31, 327) + dbBench(115, 137, 132)
    s +=
      dbLeg(hip, [259, 119], [253, 173], true) + arm(at(sh, -7, -3), at(e, -7, -3), at(w, -4, -1), 10, deep)
    s += dbShirt(hip, sh, true) + dbLeg(hip, [271, 122], [275, 173]) + arm(sh, e, w, 11)
    return s + dbCradle(w) + arcArrow([139, 25], [83, 30], [59, 79])
  }
  function incline() {
    const hip = [203, 129],
      sh = [151, 99]
    const y = 41 + 40 * t
    const a = [124 - 23 * t, y - 5],
      b = [177 + 16 * t, y + 5]
    let s = floor(33, 324) + beam([97, 175], [247, 175], 7)
    s += beam([139, 175], [139, 114], 6) + beam([211, 173], [211, 145], 7) + beam([141, 172], [183, 131], 5)
    s += beam([100, 91], [194, 145], 10, shorts) + beam([203, 146], [236, 141], 9, shorts) + pin([199, 145])
    for (const h of [125, 137, 149, 161]) s += dot(139, h, 1.8, steel)
    s +=
      dbLeg(hip, [239, 125], [236, 173], true) +
      arm(at(sh, -13, -3), at(a, 6 - 4 * t, 29), a, 10, deep) +
      dbBell(a, -4, 0.94) +
      held(...a)
    s += torso(hip, sh) + dbLeg(hip, [246, 126], [257, 173])
    s += arm(at(sh, 13, 3), at(b, -5 + 2 * t, 29), b, 11) + dbBell(b, 4, 0.97) + held(...b)
    return s + arrow(262, 39, 272, 82)
  }
  function decline() {
    const hip = [193, 102],
      waist = [166, 110],
      a = 0.32 - 0.59 * t
    const sh = turn(waist, -a, -31, 0),
      face = turn(sh, -a, -23, 0)
    const local = (x, y) => turn(sh, -a, x, y)
    let s =
      floor(29, 323) +
      beam([63, 175], [276, 175], 7) +
      beam([79, 156], [79, 175], 7) +
      beam([247, 73], [247, 174], 7)
    s += beam([215, 175], [248, 113], 6) + beam([78, 157], [240, 107], 9, shorts)
    s += beam([247, 81], [219, 81], 7) + beam([248, 110], [276, 110], 6) + dot(222, 81, 11, shorts, ink)
    s +=
      limb(hip, [230, 64], 16) +
      limb([230, 64], [259, 112], 13) +
      dot(230, 64, 6, skin) +
      shoe(259, 112, -42)
    // Lumbar contact with the pad is fixed. Only the upper back curls.
    const spine = 'M' + hip + ' Q' + waist + ' ' + sh
    s +=
      limb(sh, face, 11) +
      path(spine, 'none', ink, 30) +
      path(spine, 'none', jersey, 26) +
      path('M187 94 Q168 99 ' + local(10, -10), 'none', gold, 6) +
      head(...face, 0.91, -90 - deg(a))
    s += limb(hip, [210, 85], 22, shorts) + line([204, 78], [218, 92], gold, 3)
    s += dot(222, 81, 9, shorts, ink) + pin([222, 81]) + dot(265, 103, 10, shorts, ink) + pin([265, 103])
    s += arm(local(1, -4), local(13, -17), local(9, -21), 9, deep) + held(...local(9, -21))
    s += arm(sh, local(22, -11), local(1, -19), 10) + held(...local(1, -19))
    return s + arcArrow([63, 109], [61, 61], [104, 48])
  }
  function preacher() {
    const hip = [130, 119],
      sh = [146, 66],
      e = [173, 88],
      a = 0.57 - 1.87 * t
    const hand = turn(e, a, 34, 0)
    let s = floor(38, 317) + beam([82, 175], [227, 175], 7) + beam([126, 174], [126, 134], 7)
    s +=
      beam([161, 174], [153, 83], 8) + beam([160, 133], [202, 174], 6) + rect(103, 131, 49, 10, 4, shorts)
    s += pin([157, 121]) + dbLeg(hip, [167, 118], [157, 173], true)
    s +=
      arm(at(sh, 7, 0), [149, 95], [174, 110], 10, deep) +
      dbShirt(hip, sh) +
      dbLeg(hip, [178, 122], [191, 173])
    s += path('M138 76 Q140 66 150 73 Q173 85 188 105 L179 116 Q145 98 138 84Z', shorts)
    s += path('M142 80 Q164 91 182 109', 'none', steel, 2) + held(174, 110)
    s += arm(sh, e, hand, 11) + rotate(sh, 0.68, oval(15, -1, 9, 3.5, gold)) + dbCap(hand, deg(a))
    return s + arcArrow([247, 114], [262, 62], [208, 30])
  }
  function dips() {
    const sh = [180 + 16 * t, 55 + 20 * t],
      hip = turn(sh, 0.23 + 0.11 * t, 0, 47)
    const knee = at(hip, 0, 33),
      ankle = at(knee, -34, -8),
      hand = [175, 109],
      e = elbow(sh, hand, 27.5, 1)
    const rear = (p) => at(p, 15, -5)
    let s = floor(44, 317) + beam([66, 175], [266, 175], 7)
    for (const [x, y] of [
      [236, 104],
      [100, 109],
    ]) {
      s += beam([x, y], [x, 174], 6) + beam([x, y + 38], [x + (x === 100 ? -23 : 23), 173], 5)
    }
    s += beam([229, 155], [257, 155], 6, steel) + beam([246, 158], [246, 174], 5)
    s += beam([128, 104], [236, 104], 7) + line([161, 104], [210, 104], shorts, 9)
    s +=
      limb(hip, rear(knee), 14, deep) + limb(rear(knee), rear(ankle), 10, deep) + shoe(...rear(ankle), 143)
    s += arm(rear(sh), rear(e), rear(hand), 10, deep) + held(...rear(hand))
    s +=
      limb(hip, knee, 15) +
      limb(knee, ankle, 12) +
      shoe(...ankle, 143) +
      limb(hip, at(hip, 0, 17), 21, shorts)
    s += torso(hip, sh, 0.85) + line(at(hip, -9, 16), at(hip, 9, 16), gold, 2.8)
    s += beam([100, 109], [207, 109], 7) + line([147, 109], [198, 109], shorts, 9)
    return s + arm(sh, e, hand, 11) + held(...hand) + arrow(282, 64, 282, 106)
  }
  function trap() {
    // The athlete stands inside the hexagon. Its back edge is behind
    // the legs, its front edge and neutral grips are in the foreground.
    const y = 161 - 43 * t,
      hip = [161 + 18 * t, 133 - 25 * t],
      sh = [184 - 4 * t, y - 64 + 2 * t]
    const p = (x, h) => [180 + x, y + h]
    let s = floor(33, 326) + beam(p(-32, -15), p(32, -15), 5, steel)
    for (const k of sides) s += beam(p(57 * k, 0), p(32 * k, -15), 5, steel)
    for (const k of sides) {
      const h = at(hip, k * 11, 1),
        foot = [180 + 17 * k, 173],
        knee = elbow(foot, h, 32.25, 1)
      s += dbLeg(h, knee, foot, k > 0) + thigh(h, knee)
    }
    const face = at(sh, 9 - 7 * t, -19)
    s +=
      limb(sh, face, 11) +
      path(
        'M' +
          at(hip, -16, 0) +
          ' L' +
          at(sh, -23, 5) +
          ' Q' +
          at(sh, -26, -13) +
          ' ' +
          at(sh, -10, -8) +
          ' Q' +
          sh +
          ' ' +
          at(sh, 10, -8) +
          ' Q' +
          at(sh, 26, -13) +
          ' ' +
          at(sh, 23, 5) +
          ' L' +
          at(hip, 16, 0) +
          'Z',
        jersey,
      )
    s +=
      rect(hip[0] - 17, hip[1] - 3, 34, 11, 4, shorts) + line(at(hip, -14, -4), at(hip, 14, -4), mint, 2.5)
    s += head(...face, 0.85, 12 * (1 - t), false)
    s += beam(p(-32, 12), p(32, 12), 5, steel)
    for (const k of sides) {
      const shoulder = at(sh, 22 * k, 0),
        hand = p(36 * k, -10)
      s += beam(p(32 * k, 12), p(57 * k, 0), 5, steel) + beam(p(57 * k, 0), p(91 * k, 0), 5, steel)
      s +=
        weight(p(79 * k, 0), k, 19) +
        beam(p(79 * k, 0), p(96 * k, 0), 5, steel) +
        line(p(90 * k, 0), p(92 * k, 0), gold, 6)
      s += beam(p(36 * k, 11), at(hand, 0, -6), 4, steel) + line(at(hand, 0, 8), at(hand, 0, -7), shorts, 6)
      s += arm(shoulder, mixPt(shoulder, hand, 0.48), hand, 10.5) + held(...hand)
    }
    return s + arrow(307, 155, 307, 101)
  }
  function landmine() {
    const pivot = [300, 175],
      a = 0.5 + 0.285 * t
    const hip = [106, 122],
      sh = [110, 73],
      knee = [104, 167]
    const hand = turn(pivot, a, -195, 0),
      e = elbow(sh, hand, 32, 1)
    let s = floor(21, 328) + rect(72, 176, 63, 5, 2, jersey) + dbLeg(hip, [157, 128], [161, 173], true)
    s += arm(at(sh, 10, 0), [131, 100], [148, 117], 10, deep) + palm(148, 117, 16)
    s +=
      dbShirt(hip, sh) +
      limb(hip, knee, 16) +
      limb(knee, [56, 167], 12) +
      dot(...knee, 6, skin) +
      shoe(56, 167, 173)
    s += limb(hip, at(hip, -1, 22), 23, shorts) + line([95, 143], [115, 144], gold, 2.8)
    s +=
      beam([282, 176], [315, 176], 6, steel) +
      rotate(
        pivot,
        a,
        beam([-200, 0], [0, 0], 4.5, '#c0d2ce') +
          line([-201, 0], [-182, 0], shorts, 8) +
          rect(-168, -19, 10, 38, 3, shorts) +
          rect(-158, -16, 6, 32, 2, steel) +
          line([-172, -4], [-172, 4], gold, 3.5),
      )
    return (
      s +
      pin(pivot) +
      arm(sh, e, hand, 11) +
      dot(...sh, 6.1, gold, ink) +
      held(...hand) +
      arcArrow([214, 65], [233, 49], [239, 18])
    )
  }
  function plateRaise() {
    const hip = [137, 110],
      sh = [141, 61],
      a = 0.15 + 1.35 * t
    const hand = turn(sh, -a, 0, 61),
      center = at(hand, 0, 8)
    const near = at(hand, -14, 0),
      far = at(hand, 14, 0)
    const front = at(sh, -11, 2),
      rear = at(sh, 11, -2)
    let s =
      floor(47, 310) +
      dbLeg(hip, [153, 137], [157, 173], true) +
      arm(rear, at(mixPt(rear, far, 0.5), -4 * Math.cos(a), 4 * Math.sin(a)), far, 10, deep)
    s += dbShirt(hip, sh) + dbLeg(hip, [127, 141], [124, 173])
    s +=
      arm(front, at(mixPt(front, near, 0.5), -4 * Math.cos(a), 4 * Math.sin(a)), near, 11) +
      dot(...front, 6.2, gold, ink)
    s += G(
      pos(...center),
      oval(-3, 0, 17, 20, steel, ink) +
        oval(0, 0, 17, 20, shorts, ink) +
        oval(0, 0, 12, 15, '#2a5652', steel, 1.3) +
        dot(0, 0, 5, mint, ink) +
        dot(0, 0, 2.4, ink) +
        line([-9, 9], [-6, 11], gold, 2.2) +
        line([6, 11], [9, 9], gold, 2.2),
    )
    return s + held(...far) + held(...near) + arcArrow([199, 151], [250, 129], [247, 71])
  }
  function pushBars() {
    const foot = [44, 162],
      a = -0.37 + 0.17 * t,
      sh = turn(foot, a, 204, 0)
    const hand = [225, 158],
      e = elbow(sh, hand, 35.7, 1)
    const hip = mixPt(foot, sh, 0.65),
      knee = mixPt(foot, hip, 0.51)
    const grip = (w) =>
      G(
        pos(...w),
        beam([-14, 18], [14, 18], 5, steel) +
          beam([-11, 17], [-9, 0], 4) +
          beam([11, 17], [9, 0], 4) +
          line([-10, 0], [10, 0], shorts, 7),
      )
    const rear = (p) => at(p, 17, -4)
    let s =
      floor(20, 339) + grip(rear(hand)) + arm(rear(sh), rear(e), rear(hand), 11, deep) + held(...rear(hand))
    s += shoe(...foot, 68) + limb(foot, knee, 13) + limb(knee, hip, 16) + dot(...knee, 6, skin)
    const hem = mixPt(hip, knee, 0.45)
    s +=
      limb(hip, hem, 23, shorts) + rotate(hem, a, line([0, -10], [0, 10], gold, 3)) + torso(hip, sh, 1.02)
    return s + grip(hand) + arm(sh, e, hand, 12) + held(...hand) + arrow(310, 77, 310, 128)
  }
  return {
    rack: frontSquat,
    flatbench: flat,
    adjustable: incline,
    decline,
    preacherbench: preacher,
    dipbars: dips,
    trapbar: trap,
    landmine,
    plateweight: plateRaise,
    pushbars: pushBars,
    olympic,
  }
})()

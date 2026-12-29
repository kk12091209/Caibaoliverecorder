// Dual stations share a frame. Contact pads, pulleys and hand grips are
// calculated from the working joint, including on the negative phase.
const stationsplusDraw = (() => {
  const add = (p, x, y) => [p[0] + x, p[1] + y]
  const ray = (p, a, r, v = 0) => add(p, Math.cos(a) * r - Math.sin(a) * v, Math.sin(a) * r + Math.cos(a) * v)
  const rot = (p, a, s) => G(pos(...p) + ' rotate(' + deg(a) + ')', s)
  const deg = (a) => (a * 180) / Math.PI
  const angle = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0])
  const cap = (p, r = 6) => dot(...p, r, mint, ink) + dot(...p, r * 0.45, gold, ink)
  const load = (p, s = 1) => G(pos(...p) + ' scale(' + s + ')', plate(0, 0))
  const base = (a, b) => floor(Math.max(12, a - 23), Math.min(348, b + 23)) + beam([a, 175], [b, 175], 7)
  const mark = (a, b, d = 0, f = 0.53) => rot(mixPt(a, b, f), angle(a, b), oval(0, d, 7.6, 3.25, gold))
  const seat = (x, y, w = 55) =>
    beam([x, y], [x, 174], 7) + rect(x - 16, y, w, 10, 4, shorts) + cap([x, y + 19], 4)
  const pad = (p, r = 8) => dot(...p, r, shorts, ink) + dot(...p, r * 0.48, steel, ink)
  const note = (s) =>
    arrows
      ? '<text x="180" y="200" fill="' +
        ink +
        '" text-anchor="middle" font-size="13" font-weight="650" font-family="system-ui,sans-serif">' +
        s +
        '</text>'
      : ''
  function legs(h, k, a, far = false, tilt = 0) {
    const c = far ? deep : skin,
      p = mixPt(h, k, 0.44)
    let s =
      limb(h, k, far ? 14 : 16, c) +
      limb(k, a, far ? 10 : 12, c) +
      dot(...k, 5, c) +
      limb(h, p, far ? 18 : 21, shorts) +
      rot(p, angle(h, k), line([0, -9], [0, 9], gold, 2.5))
    return s + (typeof tilt === 'string' ? tilt : shoe(...a, tilt))
  }
  function grasp(sh, w, r = 31, side = 1, armMark = 0) {
    const e = elbow(sh, w, r, side)
    return arm(sh, e, w, 11) + (armMark ? mark(sh, e, armMark) : '') + held(...w)
  }
  function seatedBody(h, sh, chest = false) {
    const k = add(h, 49, 2),
      a = [k[0] + 4, 173]
    return (
      dbLeg(h, add(k, -11, -2), add(a, -12, 0), true) + (chest ? torso(h, sh) : dbShirt(h, sh)) + dbLeg(h, k, a)
    )
  }
  function swap() {
    const curl = kind === 'legswapin',
      h = [143, 106],
      k = [197, 109],
      sh = [134, 55]
    const a = curl ? 0.12 + 1.62 * t : 1.57 - 1.44 * t
    const ankle = ray(k, a, 45),
      roll = ray(k, a, 36, curl ? 15 : -15),
      foot = deg(a) - 90
    const w = [153, 113]
    let s =
      base(58, 243) +
      stack(77, 32, 141, 21 * t) +
      seat(141, 119, 62) +
      beam([100, 175], [125, 117], 5) +
      beam([114, 40], [127, 112], 11, shorts)
    s += beam([187, 174], k, 8) + beam([196, 145], [197, 109], 6) + beam([160, 119], [160, 93], 5, steel)
    s +=
      legs(h, add(k, -9, -4), add(ankle, -9, -4), true, foot) + dbShirt(h, sh) + legs(h, k, ankle, false, foot)
    s +=
      mark(h, k, curl ? 3 : -3, 0.73) +
      beam(k, roll, 5, steel) +
      pad(roll) +
      cap(k) +
      beam([162, 93], [178, 93], 9, shorts)
    s += beam([148, 127], w, 4) + grasp(sh, w, 31)
    return (
      s +
      (curl ? arcArrow([272, 117], [269, 165], [212, 166]) : arcArrow([229, 159], [269, 150], [270, 103])) +
      note(curl ? '弯举档 · 滚垫贴小腿后侧' : '伸膝档 · 滚垫贴小腿前侧')
    )
  }
  function hiLow() {
    const high = kind === 'dualpull'
    const h = high ? [180, 127] : [128, 127],
      sh = add(h, high ? -7 : -2, -47)
    const w = high ? [208 - 13 * t, 29 + 54 * t] : [184 - 38 * t, 93 + 8 * t]
    const anchor = high ? [209, 14] : [259, 116]
    let s = base(64, 308) + stack(285, 15, 160, 21 * t) + beam([259, 14], [259, 173], 6)
    s += beam([285, 14], [209, 14], 6) + beam([234, 14], [258, 36], 5) + cap([259, 116]) + cap([209, 14])
    s += dbBench(65, 140, 145) + beam([235, 174], [244, 139], 6) + beam([244, 132], [253, 159], 7, shorts)
    s += beam([204, 140], [204, high ? 108 : 127], 4, steel) + pad([204, high ? 108 : 127], high ? 8 : 5)
    const a = high ? [232, 173] : [235, 145],
      k = high ? [225, 127] : [178, 111]
    s +=
      legs(h, add(k, -10, -3), add(a, -10, 0), true, high ? 0 : -71) +
      dbShirt(h, sh, true) +
      legs(h, k, a, false, high ? 0 : -71)
    s += line(anchor, w, ink, 2) + beam(add(w, -9, high ? -4 : -9), add(w, 10, high ? 3 : 8), 4, steel)
    if (high) s += beam([195, 112], [213, 112], 8, shorts)
    s += high
      ? arm(sh, [197 + 13 * Math.sin(Math.PI * t) - 30 * t, 53 + 49 * t], w, 11) + held(...w)
      : grasp(sh, w, 30, 1)
    return (
      s +
      (high ? arrow(232, 39, 232, 84) : arrow(212, 68, 160, 68)) +
      note(high ? '高位滑轮 · 压稳大腿' : '低位滑轮 · 脚踩支撑板')
    )
  }
  function multiPress() {
    const up = kind === 'multipush',
      h = [151, 124],
      sh = [146, 76]
    const joint = up ? [105, 65] : [192, 29],
      w = up ? ray(joint, 0.21 - 0.85 * t, 79) : ray(joint, 1.94 - 0.58 * t, 63)
    let s = base(51, 260) + stack(71, 27, 148, 21 * t) + seat(150, 136) + beam([103, 174], [103, 25], 7)
    s += beam([103, 29], [192, 29], 6) + beam([103, 54], [121, 31], 5) + beam([125, 47], [134, 123], 11, shorts)
    s += beam(joint, w, 6, steel) + cap(joint) + cap(up ? [192, 29] : [105, 65], 4) + seatedBody(h, sh, !up)
    s +=
      line(add(w, -6, 0), add(w, 11, 0), ink, 7) +
      (up ? arm(sh, [w[0] - 16 + 11 * t, w[1] + 28], w, 11) + held(...w) : grasp(sh, w, 31, 1))
    if (up) s += dot(...sh, 5.3, gold)
    return (
      s +
      (up ? arrow(225, 85, 225, 27) : arrow(224, 71, 271, 71)) +
      note(up ? '推肩档 · 向上推' : '推胸档 · 向前推')
    )
  }
  function duoArms() {
    const curl = kind === 'bipress',
      h = [139, 123],
      sh = [153, 69],
      e = [179, 88]
    const a = curl ? 0.52 - 1.92 * t : -1.35 + 1.83 * t,
      w = ray(e, a, 33)
    let s = base(95, 288) + stack(264, 27, 148, 20 * t) + seat(137, 136)
    s += beam([213, 174], e, 7) + beam([159, 85], [189, 106], 12, shorts) + beam([188, 108], [192, 171], 6)
    s += seatedBody(h, sh) + beam(e, w, 5, steel) + cap(e)
    s += arm(sh, e, w, 11) + mark(sh, e, curl ? -2 : 2) + held(...w) + dot(...e, 3, steel, ink)
    return (
      s +
      (curl ? arcArrow([226, 104], [242, 68], [211, 42]) : arcArrow([211, 42], [242, 68], [226, 104])) +
      note(curl ? '弯举档 · 手肘弯曲' : '臂屈伸档 · 手肘伸展')
    )
  }
  function duoSpine() {
    const abs = kind === 'dualabs',
      h = [169, 123],
      a = abs ? -0.08 + 0.58 * t : 0.45 - 0.49 * t
    const p = (x, y) => ray(h, a, x, y),
      sh = p(0, -52),
      roll = p(abs ? 22 : -22, -40),
      w = abs ? p(28, -52) : p(12, -34)
    let s =
      base(66, 260) +
      stack(86, 25, 150, 21 * t) +
      seat(169, 135) +
      beam([134, 174], h, 7) +
      beam([126, 171], [131, 116], 5)
    s += beam([131, 117], [149, 117], 9, shorts) + beam([225, 165], [251, 165], 6, steel)
    s += dbLeg(h, [210, 125], [216, 155], true) + dbShirt(h, sh) + dbLeg(h, [222, 125], [233, 155])
    s += rot(h, a, oval(abs ? 8 : -10, -24, 3.7, 10, gold))
    s += beam(h, roll, 5, steel) + pad(roll, 9) + cap(h)
    if (abs) s += beam(roll, w, 4)
    s += arm(sh, p(abs ? 34 : 23, -21), w, 10) + held(...w)
    if (abs) s += pad(roll, 8)
    return (
      s +
      (abs ? arcArrow([233, 50], [266, 68], [258, 105]) : arcArrow([250, 72], [232, 29], [208, 22])) +
      note(abs ? '卷腹档 · 横垫在胸前' : '背伸档 · 横垫抵上背')
    )
  }
  function swing() {
    const flex = kind === 'multiflex',
      h = [170, 99],
      sh = [175, 54],
      w = [217, 63],
      a = flex ? 1.66 - 1.29 * t : 1.39 + 0.69 * t
    const k = ray(h, a, 33),
      ankle = ray(k, flex ? a + 0.06 + 1.01 * t : a + 0.06, 27),
      roller = ray(h, a, 23, flex ? -15 : 15)
    let s =
      base(53, 266) +
      stack(73, 26, 147, 20 * t) +
      beam([171, 175], h, 9) +
      beam([232, 172], [232, 63], 6) +
      beam([232, 63], w, 6)
    s += rect(117, 168, 108, 8, 2, steel) + dot(...h, 25, mint, ink)
    for (let n = 0; n < 12; n++) s += dot(...ray(h, (n * Math.PI) / 6, 19), 2, steel)
    s += dbLeg(h, [181, 131], [177, 159], true) + dbShirt(h, sh) + grasp(sh, w, 24)
    s += legs(h, k, ankle, false, deg(flex ? a + 0.06 + 1.01 * t : a + 0.06) - 90)
    s += flex ? mark(h, k, -3, 0.7) : oval(163, 99, 7, 5, gold)
    s += beam(h, roller, 4, steel) + pad(roller, 8) + cap(h)
    return (
      s +
      (flex ? arcArrow([241, 158], [260, 138], [255, 107]) : arcArrow([146, 149], [119, 143], [109, 125])) +
      note(flex ? '屈髋 · 滚垫贴大腿前侧' : '伸髋 · 滚垫贴大腿后侧')
    )
  }

  // The shoulder carriage and the plate follow one pivot. Solve both
  // legs from the fixed foot contacts on the tilted platform.
  function swingSquat() {
    const pivot = [61, 26],
      a = 0.27 + 0.34 * t,
      sh = ray(pivot, a, 105),
      tilt = -0.36 + 0.06 * t
    const h = ray(sh, tilt, 0, 46),
      ankle = [205, 156],
      k = elbow(h, ankle, 32.9, -1),
      w = ray(sh, tilt, 28, -5)
    const p = (x, y) => ray(sh, tilt, x, y)
    const board = ray(ankle, -0.32, 5, 11)
    let s =
      base(51, 288) +
      beam([61, 174], pivot, 8) +
      beam([61, 101], [113, 175], 7) +
      beam([222, 166], [241, 175], 7)
    s += rot(board, -0.32, rect(-30, -4, 69, 9, 3, steel))
    s += beam(pivot, sh, 9, steel) + beam(sh, p(-13, -4), 5, steel) + cap(pivot) + load(ray(pivot, a, 42))
    s += beam(p(-19, -8), p(-19, 50), 10, shorts) + beam(p(-19, -8), w, 7, steel)
    s +=
      legs(h, add(k, -10, 1), add(ankle, -12, 4), true, -18) +
      dbShirt(h, sh) +
      legs(h, k, ankle, false, -18) +
      mark(h, k, -3, 0.7)
    s += beam(p(-14, -4), p(12, -4), 7, shorts) + arm(sh, p(16, 20), w, 10) + held(...w)
    return s + arcArrow([237, 44], [237, 81], [218, 102])
  }
  function verticalPress() {
    const h = [185, 130],
      sh = [128, 130],
      a = [197, 44 + 31 * t],
      k = elbow(h, a, 44, -1),
      y = a[1] - 12,
      w = [178, 137]
    let s =
      base(75, 286) +
      beam([242, 20], [242, 175], 8) +
      beam([115, 20], [115, 175], 7) +
      beam([242, 109], [274, 175], 6)
    s += dbBench(83, 145, 137) + beam([217, 101], [255, 101], 5) + rect(236, 95, 12, 10, 3, gold)
    s +=
      beam([115, y], [242, y], 7) +
      rect(158, y - 4, 78, 9, 2, shorts) +
      rect(234, y - 10, 16, 20, 3, steel) +
      load([252, y])
    s +=
      legs(h, add(k, -12, 0), add(a, -12, 0), true, -180) +
      dbShirt(h, sh) +
      legs(h, k, a, false, -180) +
      mark(h, k, -3, 0.7)
    return s + beam([169, 159], w, 5) + grasp(sh, w, 26) + arrow(293, 26, 293, 68)
  }
  function kneel() {
    const h = [163, 93],
      sh = [206, 73],
      w = [242, 98],
      k = [147, 122],
      a = 1.71 + 1.44 * t
    const foot = ray(k, a, 35),
      roller = ray(k, a, 27, 15)
    let s =
      base(46, 311) +
      stack(290, 25, 150, 19 * t) +
      beam([122, 173], [139, 129], 6) +
      beam([239, 175], [239, 95], 6)
    s +=
      beam([184, 103], [228, 103], 10, shorts) +
      beam([216, 103], w, 6) +
      beam([131, 136], [187, 136], 10, shorts)
    s += legs(h, [177, 125], [142, 119], true, 87) + dbShirt(h, sh) + arm(sh, [212, 99], w, 10) + held(...w)
    s +=
      legs(h, k, foot, false, deg(a) - 81) +
      mark(h, k, 3, 0.7) +
      beam(k, roller, 5, steel) +
      cap(k) +
      pad(roller)
    return s + arcArrow([95, 164], [77, 148], [94, 106]) + note('支撑膝跪垫 · 工作腿脚踝后抵滚垫')
  }
  function toes() {
    const tib = kind === 'tibbar',
      h = [128, 117],
      sh = [115, 65],
      ankle = [229, 117]
    const a = tib ? -0.79 - 1.14 * t : -1.73 + 0.94 * t
    function foot(far) {
      const p = add(ankle, far ? -9 : 0, far ? -4 : 0),
        toe = ray(p, a, 13, 10)
      let s = legs(h, far ? [169, 110] : [181, 114], p, far, deg(a))
      if (!tib) s += rot(toe, a, rect(-6, -3, 21, 8, 2, shorts))
      return s
    }
    const w = [126, 126],
      toe = ray(ankle, a, 13, 10)
    let s = base(64, tib ? 209 : 296)
    if (tib) {
      s += dbBench(92, 130, 134)
    } else {
      s += stack(76, 26, 149, 16 * t) + seat(127, 130) + beam([108, 28], [113, 122], 11, shorts)
      s += beam([227, 174], [294, 174], 5, steel) + beam([283, 174], add(toe, 9, 0), 6, steel)
    }
    s += foot(true) + dbShirt(h, sh) + foot(false) + mark([181, 114], ankle, tib ? -3 : 3, 0.43)
    if (tib) {
      const stem = ray(ankle, a, 1, 40)
      s += beam(ray(ankle, a, -9, 9), ray(ankle, a, 19, 9), 5) + beam(ray(ankle, a, 1, 9), stem, 4)
      s +=
        rot(ankle, a, rect(1, -6, 7, 16, 3, steel)) +
        load(stem, 0.85) +
        arcArrow([275, 75], [249, 48], [201, 53])
    } else s += beam([123, 158], w, 5) + arrow(232, 79, 270, 79)
    return s + grasp(sh, w, 31) + note(tib ? '脚跟有支撑 · 用脚尖带起负重' : '膝角度保持稳定 · 前脚掌推踏板')
  }
  function spread() {
    const d = 23 + 21 * t
    const hY = 99 + 12 * t
    let s =
      base(48, 315) +
      stack(69, 22, 150, 18 * t) +
      beam([180, 175], [180, 42], 7) +
      beam([154, 168], [206, 168], 5)
    s += G(
      pos(180, hY),
      limb([0, -51], [0, -37], 11) +
        path('M-16 0 L-22 -34 Q-24 -51 -10 -47 Q0 -38 10 -47 Q24 -51 22 -34 L16 0Z', jersey) +
        line([-16, -4], [16, -4], mint, 2) +
        rect(-18, -1, 36, 11, 3, shorts) +
        head(0, -62, 0.83, 0, true),
    )
    for (const sign of [-1, 1]) {
      const p = (x, y) => [180 + x * sign, y]
      const h = p(10, hY + 2),
        k = p(d - 2, 132),
        ankle = p(d, 160),
        padAt = p(d + 8 - 6 * t, 121)
      const sh = p(18, hY - 40),
        w = p(33, 83)
      s += beam(p(0, 167), p(d, 169), 6, steel) + beam(p(d + 13, 168), padAt, 6, steel)
      s +=
        rect(ankle[0] - 17, 167, 34, 7, 2, shorts) +
        rot(padAt, sign * (-0.25 - 0.4 * t), rect(-5, -17, 10, 33, 4, shorts))
      s += limb(h, k, 16) + limb(k, ankle, 12) + dot(...k, 5, skin) + limb(h, mixPt(h, k, 0.5), 21, shorts)
      s += oval(...p(15, hY + 2), 5, 7, gold, ink, 1) + G(pos(...ankle) + ' scale(' + sign + ' 1)', shoe(0, 0))
      s += beam(p(0, 77), w, 5) + grasp(sh, w, 21, sign * -1)
      s += arrow(...p(62, 119), ...p(87, 119))
    }
    return s
  }
  function hyper() {
    const h = [167, 80],
      sh = [222, 80],
      a = 2.2 + 0.9 * t,
      k = ray(h, a, 39),
      ankle = ray(k, a - 0.11, 37)
    const w = [256, 113],
      strap = ray(k, a - 0.11, 30),
      pivot = [167, 98],
      pin = ray(pivot, a - 0.59, 51)
    let s = base(59, 287) + beam([182, 174], [182, 103], 8) + beam([255, 174], [216, 103], 7)
    s +=
      rect(156, 95, 86, 11, 4, shorts) +
      beam([232, 100], w, 6) +
      beam(pivot, strap, 5, steel) +
      beam(pivot, pin, 6, steel) +
      cap(pivot) +
      load(pin, 0.82)
    s += legs(h, add(k, -8, -5), add(ankle, -8, -4), true, deg(a) - 86) + dbShirt(h, sh)
    s += legs(h, k, ankle, false, deg(a) - 86) + oval(...h, 8, 6, gold, ink, 1)
    s += rot(strap, a - 0.11, rect(-5, -9, 10, 18, 3, steel)) + grasp(sh, w, 27)
    return s + arcArrow([100, 157], [62, 142], [53, 96]) + note('骨盆贴垫 · 双腿抬至接近躯干高度')
  }
  function gluteHam() {
    const k = [184, 133],
      a = 0.04 + 1.45 * t,
      h = ray(k, a, 0, -31),
      sh = ray(h, a, 0, -44)
    const p = (x, y) => ray(sh, a, x, y),
      heel = [143, 133]
    let s =
      base(86, 275) +
      beam([107, 175], [117, 133], 6) +
      beam([187, 173], [187, 136], 8) +
      beam([116, 158], [179, 158], 6)
    s += beam([117, 111], [117, 158], 7, shorts) + beam([113, 134], [144, 134], 6, steel)
    s += oval(201, 155, 26, 18, shorts, ink) + oval(180, 154, 21, 16, shorts, ink)
    s += legs(h, add(k, -6, -4), add(heel, -6, -4), true, 90) + dbShirt(h, sh)
    s += legs(h, k, heel, false, 92) + mark(h, k, 3, 0.65) + pad([144, 118]) + pad([144, 147])
    s += arm(sh, p(9, 23), p(13, 4), 10) + held(...p(13, 4))
    return s + arcArrow([269, 33], [300, 49], [312, 87]) + note('脚踝固定 · 屈膝回到直立')
  }

  function proneRow() {
    const h = [133, 85],
      sh = [190, 84],
      w = [189 - 9 * t, 153 - 45 * t]
    const bar = (x) => add(w, x, 0.16 * x)
    let s =
      base(36, 318) +
      beam([67, 174], [67, 102], 7) +
      beam([201, 174], [201, 102], 7) +
      rect(68, 99, 139, 10, 4, shorts)
    s += legs(h, [94, 84], [48, 83], true, 93) + dbShirt(h, sh, true) + legs(h, [93, 86], [51, 87], false, 93)
    s += arm(sh, elbow(sh, bar(-13), 34, 1), bar(-13), 10, deep) + held(...bar(-13))
    s += beam(bar(-68), bar(68), 4, steel)
    for (const side of [-1, 1]) s += load(bar(55 * side), 0.87)
    return s + grasp(sh, bar(14), 36, 1) + arrow(281, 157, 281, 105) + note('胸腹贴凳 · 将杠铃拉向凳底')
  }
  function pressFlat() {
    const h = [209, 122],
      sh = [151, 122],
      pivot = [68, 66],
      a = 0.41 - 0.46 * t
    const w = ray(pivot, a, 96),
      end = ray(pivot, a - 0.28, 146)
    let s = base(51, 286) + dbBench(102, 137, 131) + beam([68, 174], pivot, 7) + beam([99, 174], pivot, 5)
    s += beam(pivot, w, 7, steel) + beam(w, end, 6, steel) + load(end) + cap(pivot)
    s += dbLeg(h, [243, 122], [239, 173], true) + torso(h, sh) + dbLeg(h, [260, 121], [267, 173])
    s += line(add(w, 0, -8), add(w, 0, 8), shorts, 7) + grasp(sh, w, 32, 1)
    return s + arrow(254, 94, 255, 40) + note('仰卧 · 把手向上推')
  }
  function leverRow() {
    const h = [134, 124],
      sh = [144, 69],
      pivot = [196, 170],
      a = -1.39 - 0.47 * t
    const w = ray(pivot, a, 76),
      pin = ray(pivot, a + 0.83, 96)
    let s =
      base(79, 304) + seat(127, 136) + beam([175, 175], [165, 77], 6) + beam([166, 65], [160, 105], 11, shorts)
    s += beam(pivot, pin, 7, steel) + load(pin) + beam(pivot, w, 6) + cap(pivot)
    s +=
      legs(h, [185, 115], [219, 148], true, -25) +
      legs(h, [195, 117], [228, 154], false, -25) +
      dbShirt(h, sh, true)
    s += beam([215, 171], [259, 151], 6, steel) + line(add(w, 0, -11), add(w, 0, 9), shorts, 7)
    return s + grasp(sh, w, 33, 1) + arrow(226, 59, 184, 52) + note('胸贴支撑垫 · 向腰侧拉')
  }
  function column() {
    const h = [128, 106],
      sh = [128, 58],
      e = [137, 89],
      w = ray(e, 1.08 - 2.29 * t, 31)
    const anchor = [249, 158],
      join = mixPt(w, anchor, 0.17)
    let s = base(218, 309) + pulley(...anchor)
    s += dbLeg(h, [126, 138], [111, 173], true) + dbShirt(h, sh) + dbLeg(h, [141, 138], [144, 173])
    s += arm(sh, [110, 82], [126, 101], 10, deep) + held(126, 101)
    s += line(anchor, join, ink, 2) + beam(join, add(w, 3, -6), 3) + beam(join, add(w, -3, 6), 3)
    return (
      s +
      arm(sh, e, w, 11) +
      mark(sh, e, -2) +
      held(...w) +
      arcArrow([191, 119], [217, 80], [183, 49]) +
      note('低位滑轮 · 上臂贴近体侧')
    )
  }
  function dips() {
    const sh = [163 + 6 * t, 49 + 22 * t],
      h = add(sh, -4 - 5 * t, 44),
      w = [171, 104]
    const k = add(h, -2, 31),
      a = add(k, -26, 17),
      plateAt = add(h, 19, 45)
    let s = base(79, 260) + beam([213, 174], [213, 95], 7) + beam([120, 95], [229, 95], 6, shorts)
    s += arm(add(sh, 6, -2), elbow(add(sh, 6, -2), [186, 97], 26, 1), [186, 97], 10, deep)
    s += legs(h, add(k, -5, -4), add(a, -7, -5), true, 61) + dbShirt(h, sh) + legs(h, k, a, false, 60)
    s += rect(h[0] - 14, h[1] - 6, 29, 10, 3, steel) + line(add(h, 13, 0), plateAt, ink, 3.6)
    s += line(add(h, 13, 0), plateAt, mint, 1.9, 'stroke-dasharray="3 3"') + load(plateAt, 0.83)
    s += beam([230, 175], [230, 104], 7) + beam([160, 104], [250, 104], 7, shorts)
    return s + grasp(sh, w, 28.2, 1, 2.4) + arrow(268, 59, 268, 101) + note('腰带扣牢 · 避免挂片摆动')
  }
  return {
    legswapout: swap,
    legswapin: swap,
    dualpull: hiLow,
    dualrow: hiLow,
    multipress: multiPress,
    multipush: multiPress,
    bipress: duoArms,
    tristretch: duoArms,
    dualabs: duoSpine,
    dualback: duoSpine,
    multiflex: swing,
    multiext: swing,
    pendulum: swingSquat,
    legvertical: verticalPress,
    kneelingcurl: kneel,
    calfpress: toes,
    abstand: spread,
    glutehyper: hyper,
    ghd: gluteHam,
    tibbar: toes,
    sealrow: proneRow,
    chestlever: pressFlat,
    lowlever: leverRow,
    cablecolumn: column,
    dipbelt: dips,
  }
})()

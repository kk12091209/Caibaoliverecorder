// The cable is always attached to the grip, never to the athlete's
// silhouette. Small captions distinguish setups that share a tower.
const pulleyDraw = (() => {
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const deg = (a) => (a * 180) / Math.PI
  const turn = (p, a, x, y) => at(p, x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a))
  const rotate = (p, a, d) => G(pos(...p) + ' rotate(' + deg(a) + ')', d)
  const sides = [-1, 1]
  const mark = (p, q, k = 0.47, h = 0) =>
    rotate(mixPt(p, q, k), Math.atan2(q[1] - p[1], q[0] - p[0]), oval(0, h, 8, 3.1, gold))
  const cable = (p, q) => line(p, q, '#fff8e9', 4.6) + line(p, q, ink, 2.2)
  const pin = (p) => dot(...p, 3.5, gold, ink)
  const grip = (hand, anchor) => line(hand, anchor, '#fff8e9', 4.5) + dGrip(hand, anchor)
  const setup = (pose, caption) => () =>
    pose() +
    (arrows
      ? '<text x="180" y="200" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="700" font-size="13" fill="' +
        ink +
        '">' +
        caption +
        '</text>'
      : '')
  function tower(anchor, lower = false, k = anchor[0] < 180 ? -1 : 1) {
    const [x, y] = anchor
    if (!lower) return pulley(x, y, k)
    // Movements that bring the grip closer to the pulley first lower
    // the selected part of the stack, then lift it on the way back.
    const cx = x + 31 * k
    return (
      stack(cx, 15, 159, 22 * (1 - t)) +
      beam([x, 19], [cx, 19], 5) +
      beam([x, 19], [x, 172], 5) +
      beam([x - 16 * k, 175], [cx + 23 * k, 175], 7) +
      rect(x - 6, y - 10, 12, 20, 3, steel) +
      dot(x, y, 7, mint, ink) +
      pin(anchor)
    )
  }
  function straightBar(center) {
    const p = (x) => at(center, x, -0.21 * x)
    return beam(p(-17), p(17), 4.3, steel) + pin(center) + held(...p(-9)) + held(...p(9))
  }
  function standing(hip, sh, spread = 12, behind = '', back = false) {
    const x = hip[0]
    return (
      dbLeg(hip, [x + spread, 140], [x + spread, 173], true) +
      behind +
      dbShirt(hip, sh, back) +
      dbLeg(hip, [x - 4, 141], [x - spread, 173])
    )
  }
  function frontLegs(x, y, wide = false) {
    let s = ''
    for (const k of sides) {
      const stagger = kind === 'clowfly' || kind === 'chighfly'
      const rear = stagger && k === 1
      const hip = [x + 10 * k, y],
        knee = [x + (wide ? 20 : 14) * k, rear ? 138 : 141],
        foot = [x + (wide ? 30 : 19) * k, rear ? 162 : 173]
      if (stagger) s += oval(foot[0] + 6 * k, foot[1] + 7, 21, 3, '#193e3027')
      const pivot = kind === 'cwood' && k === -1 ? t : 0
      const ankle = at(foot, 1.8 * pivot, -6.9 * pivot)
      s += limb(hip, knee, 15) + limb(knee, ankle, 12) + dot(...knee, 5, skin)
      s += G(pos(...ankle) + ' scale(' + (kind === 'cwood' ? 1 : k) + ' 1)', shoe(0, 0, pivot * 23))
      s +=
        limb(hip, mixPt(hip, knee, 0.51), 20, shorts) +
        line(at(hip, 8 * k, 1), at(knee, 6 * k, -14), gold, 2)
    }
    return s + rect(x - 18, y - 4, 36, 11, 4, shorts)
  }
  function front(hip, a, active, look = 0) {
    let s =
      limb([0, -62], [0, -42], 11) +
      path('M-16 0 L-16 -13 L-23 -40 Q-25 -54 -10 -53 Q0 -43 10 -53 Q25 -54 23 -40 L16 -13 L16 0Z', jersey)
    if (active === 'chest')
      s += path(
        'M-18 -40 Q-11 -46 -1 -41 V-31 Q-14 -28 -18 -40Z M18 -40 Q11 -46 1 -41 V-31 Q14 -28 18 -40Z',
        gold,
        ink,
        1.3,
      )
    if (active === 'waist') s += path('M10 -27 L17 -30 L14 -8 L8 -11Z', gold, 'none')
    return rotate(hip, a, s + line([-15, -3], [15, -3], mint, 2.6) + head(0, -70, 0.88, look, true))
  }
  function flyPair() {
    const low = kind === 'clowfly',
      y = low ? 161 : 27
    let s =
      floor(9, 351) + beam([28, 9], [332, 9], 5) + beam([28, 9], [28, 17], 5) + beam([332, 9], [332, 17], 5)
    for (const side of sides) s += tower([180 + 121 * side, y])
    s += frontLegs(180, 110) + front([180, 110], 0, 'chest')
    for (const k of sides) {
      const sh = [180 + k * 22, 65],
        hand = [180 + k * (72 - 63 * t), low ? 104 - 33 * t : 53 + 50 * t]
      // Foreshortening as the arms move forward out of the picture plane.
      const e = at(mixPt(sh, hand, 0.5), k * (6 + 12 * t), low ? 7 : -4)
      s += grip(hand, [180 + 121 * k, y]) + arm(sh, e, hand, 11) + held(...hand)
      if (low) s += arcArrow([180 + 68 * k, 76], [180 + 58 * k, 59], [180 + 38 * k, 49])
      else s += arcArrow([180 + 79 * k, 86], [180 + 63 * k, 110], [180 + 39 * k, 121])
    }
    return s
  }
  function wood() {
    const anchor = [88, 25],
      hip = [202, 112],
      a = -0.22 + 0.44 * t
    const hand = [144 + 104 * t, 43 + 73 * t],
      far = at(hand, 8, -6)
    const L = turn(hip, a, -19, -45),
      R = turn(hip, a, 19, -45)
    let s = floor(19, 320) + tower(anchor) + frontLegs(202, 112, true) + front(hip, a, 'waist', -8 + 16 * t)
    s += arm(R, at(mixPt(R, far, 0.5), 11 * Math.sin(Math.PI * t), 6), far, 10, deep)
    s += arm(L, at(mixPt(L, hand, 0.5), -10 * Math.sin(Math.PI * t), 7), hand, 11)
    s += grip(hand, anchor) + held(...far) + held(...hand)
    return s + arcArrow([252, 43], [284, 72], [291, 118])
  }
  function sideBend() {
    const anchor = [91, 161],
      hip = [193, 110],
      a = -0.38 * t
    const sh = turn(hip, a, -22, -45),
      other = turn(hip, a, 22, -45)
    const hand = at(sh, -7, 57),
      rest = [212, 104]
    return (
      floor(23, 326) +
      tower(anchor, true) +
      frontLegs(193, 110) +
      front(hip, a, 'waist') +
      arm(other, elbow(other, rest, 25, -1), rest, 10, deep) +
      held(...rest) +
      grip(hand, anchor) +
      arm(sh, mixPt(sh, hand, 0.5), hand, 11) +
      held(...hand) +
      arcArrow([133, 24], [110, 42], [113, 78])
    )
  }
  function plan(x, y) {
    let s = oval(x, y + 9, 72, 40, '#193e3010')
    for (const k of sides)
      s += rotate(
        [x + k * 19, y + 20],
        -0.13 * k,
        rect(-8, -17, 16, 37, 7, shorts) + line([-5, 7], [5, 7], gold, 2),
      )
    return s + rect(x - 30, y - 13, 60, 35, 16, jersey)
  }
  function facePull() {
    const y = 44,
      anchor = [180, 163],
      d = 17 + 20 * t
    const mid = [180, 114 - 58 * t],
      fork = at(mid, 0, Math.sqrt(43 * 43 - d * d))
    let s =
      rect(137, 160, 86, 22, 8, mint) +
      rect(145, 166, 70, 10, 4, steel) +
      dot(...anchor, 7, mint, ink) +
      pin(anchor)
    s += plan(180, y) + cable(anchor, fork)
    for (const k of sides) {
      const sh = [180 + 27 * k, y],
        hand = at(mid, d * k, 0),
        e = [180 + k * (31 + 40 * t + 11 * Math.sin(Math.PI * t)), 80 - 34 * t]
      s += arm(sh, e, hand, 12) + dot(...sh, 6.4, gold, ink)
      const tip = mixPt(fork, hand, 1.23)
      s += line(fork, tip, ink, 4.6) + dot(...tip, 4, steel, ink) + held(...hand)
      s += arcArrow([180 + 88 * k, 132], [180 + 111 * k, 106], [180 + 104 * k, 69])
    }
    return s + pin(fork) + crown(180, y - 4)
  }
  function rearFly() {
    const y = 53,
      a = 1.53 - 1.43 * t
    let s = G('translate(0 -14)', topRack(true)) + plan(180, y),
      limbs = ''
    for (const k of sides) {
      const sh = [180 + 26 * k, y],
        e = at(sh, k * 42 * Math.cos(a), 42 * Math.sin(a)),
        hand = at(e, k * 41 * Math.cos(a + 0.42), 41 * Math.sin(a + 0.42))
      s += grip(hand, [180 - k * 142, 142])
      limbs += arm(sh, e, hand, 13) + dot(...sh, 6.3, gold, ink) + held(...hand)
      s += arcArrow([180 + 57 * k, 41], [180 + 99 * k, 38], [180 + 123 * k, 15])
    }
    return s + limbs + crown(180, y - 4)
  }
  function internal() {
    const pinPt = [81, 131],
      e = [147, 102],
      a = -0.84 + 1.78 * t
    const hand = at(e, 53 * Math.sin(a), 53 * Math.cos(a))
    let s = rect(30, 53, 45, 95, 8, mint) + rect(37, 61, 31, 77, 6, steel)
    for (const y of [76, 118]) s += dot(52, y, 8, '#e6efe6', ink) + dot(52, y, 3, steel)
    s += beam([65, 131], pinPt, 8) + dot(...pinPt, 8, steel, ink) + pin(pinPt) + plan(184, 76)
    s += arm([214, 77], [222, 95], [218, 113], 12, deep) + held(218, 113)
    s += arm([154, 77], e, hand, 13) + dot(154, 77, 6.5, gold, ink) + crown(184, 76)
    return s + grip(hand, pinPt) + held(...hand) + arcArrow([96, 157], [145, 198], [199, 155])
  }
  function frontRaise() {
    const anchor = [82, 161],
      hip = [171, 110],
      sh = [173, 61],
      a = 0.3 + 1.19 * t
    const center = turn(sh, -a, 0, 63),
      w = at(center, -9, 2),
      far = at(center, 9, -2)
    let s = floor(19, 317) + tower(anchor)
    s +=
      dbLeg(hip, [185, 141], [190, 173], true) +
      arm(at(sh, 9, -2), at(mixPt(sh, far, 0.5), 7, 3), far, 10, deep)
    s += cable(anchor, center) + dbShirt(hip, sh) + dbLeg(hip, [171, 141], [158, 173])
    s += arm(sh, at(mixPt(sh, w, 0.5), -3, 4), w, 11) + dot(...sh, 6.2, gold, ink)
    return s + straightBar(center) + arcArrow([233, 144], [282, 126], [274, 71])
  }
  function bayes() {
    const anchor = [84, 162],
      hip = [190, 111],
      sh = [194, 62],
      e = [181, 90]
    const hand = turn(e, 1.45 - 2.47 * t, 31, 0)
    let s =
      floor(21, 323) +
      tower(anchor) +
      standing(hip, sh, 17, arm([202, 62], [215, 85], [208, 108], 10, deep) + held(208, 108))
    return (
      s +
      grip(hand, anchor) +
      arm(sh, e, hand, 11) +
      mark(sh, e, 0.47, -1.4) +
      held(...hand) +
      arcArrow([238, 123], [260, 83], [229, 48])
    )
  }
  function overhead() {
    const anchor = [84, 33],
      hip = [165, 116],
      sh = [191, 79],
      e = [207, 50]
    const w = turn(e, -3.37 + 2.31 * t, 30, 0),
      far = at(w, 12, -4)
    let s = floor(18, 325) + tower(anchor)
    s += dbLeg(hip, [197, 137], [199, 173], true) + arm(at(sh, 10, -2), at(e, 12, -4), far, 10, deep)
    s += dbShirt(hip, sh) + dbLeg(hip, [145, 142], [125, 173])
    return (
      s +
      arm(sh, e, w, 11) +
      mark(sh, e, 0.4, -1) +
      rope(w, far, anchor) +
      arcArrow([248, 65], [276, 42], [269, 16])
    )
  }
  function kick() {
    const anchor = [258, 160],
      hip = [127, 104],
      sh = [166, 71],
      e = [136, 78]
    const hand = turn(e, 1.4 + 1.48 * t, 31, 0)
    let s = floor(38, 321) + tower(anchor) + dbLeg(hip, [158, 133], [148, 173], true)
    s += arm(at(sh, 9, -2), [177, 101], [155, 124], 10, deep) + palm(155, 124, -7)
    s += dbShirt(hip, sh) + dbLeg(hip, [138, 137], [112, 173])
    return (
      s +
      grip(hand, anchor) +
      arm(sh, e, hand, 11) +
      mark(sh, e, 0.46, 1.3) +
      held(...hand) +
      arcArrow([104, 125], [70, 118], [64, 77])
    )
  }
  function wrist() {
    const anchor = [173, 163],
      hip = [54, 119],
      sh = [80, 74],
      e = [83, 105],
      w = [115, 105]
    const a = 0.32 - 0.86 * t,
      hand = turn(w, a, 12, 0),
      far = at(hand, 14, -4),
      mid = mixPt(hand, far, 0.5)
    let s = floor(8, 229) + tower(anchor, false, 1) + dbBench(16, 131, 65)
    s +=
      dbLeg(hip, [117, 116], [126, 173], true) +
      arm(at(sh, 10, 0), at(e, 14, -4), at(w, 14, -4), 10, deep) +
      limb(at(w, 14, -4), far, 8, deep)
    s +=
      dbShirt(hip, sh) +
      dbLeg(hip, [104, 120], [107, 173]) +
      arm(sh, e, w, 11) +
      limb(w, hand, 8) +
      mark(e, w, 0.46, -1)
    s +=
      cable(mid, anchor) +
      beam(mixPt(hand, far, -0.6), mixPt(hand, far, 1.6), 4, steel) +
      pin(mid) +
      held(...far) +
      held(...hand)
    const grip =
      path('M-5 -9 L22 -12 Q36 -12 34 6 L26 14 L-5 9Z', skin) +
      rotate([21, 0], -0.28 - a, beam([-21, 0], [22, 0], 6, steel)) +
      path('M7 0 Q9 -6 16 -5 L29 -1 Q36 1 33 8 L29 12 Q21 16 8 9', skin) +
      path('M15 0 L13 8 M22 3 L20 11 M28 5 L26 12', 'none', deep, 1.7) +
      path('M-2 0 Q6 -10 14 -10 L22 -8 Q28 -3 22 -1 L13 -2 L9 3', skin)
    s += dot(285, 96, 56, '#fffdf6', mint) + path('M237 84 L268 87 L268 105 L237 108', skin)
    s += rotate([268, 96], a, grip) + rect(253, 85, 9, 22, 3, shorts) + line([257, 87], [257, 105], gold, 2)
    return s + arcArrow([318, 120], [342, 94], [312, 65])
  }
  function squat() {
    const anchor = [248, 164],
      ankle = [151, 173]
    const knee = turn(ankle, 0.15 + 0.48 * t, 0, -35),
      hip = turn(knee, -0.17 - 1.27 * t, 0, -38)
    const sh = turn(hip, 0.13 + 0.49 * t, 0, -50)
    const w = at(sh, 24, 10),
      far = at(w, 12, -5),
      e = elbow(sh, w, 28, 1)
    let s = floor(39, 320) + tower(anchor, true)
    s +=
      dbLeg(hip, at(knee, -10, -3), at(ankle, -14, 0), true) +
      arm(at(sh, 11, -2), at(e, 12, -5), far, 10, deep)
    s += dbShirt(hip, sh) + dbLeg(hip, knee, ankle) + mark(hip, knee, 0.74, -2)
    return s + arm(sh, e, w, 11) + rope(w, far, anchor) + arrow(85, 60, 85, 118)
  }
  function pullDown() {
    const anchor = [250, 25],
      hip = [122, 122],
      sh = [122, 71],
      knee = [121, 167]
    const hand = [173 - 30 * t, 32 + 50 * t],
      e = elbow(sh, hand, 32.5, 1)
    let s = floor(28, 320) + tower(anchor) + rect(82, 176, 68, 5, 2, jersey)
    s +=
      dbLeg(hip, [170, 128], [176, 173], true) +
      arm(at(sh, 9, 0), [150, 98], [165, 119], 10, deep) +
      palm(165, 119, 15)
    s +=
      dbShirt(hip, sh, true) +
      limb(hip, knee, 16) +
      limb(knee, [73, 167], 12) +
      dot(...knee, 6, skin) +
      shoe(73, 167, 171)
    s += limb(hip, [122, 143], 23, shorts) + line([112, 143], [132, 143], gold, 3)
    return s + grip(hand, anchor) + arm(sh, e, hand, 11) + held(...hand) + arrow(219, 58, 191, 101)
  }
  function straightDown() {
    const anchor = [252, 27],
      hip = [126, 111],
      sh = [145, 65],
      a = -0.48 + 1.87 * t
    const e = turn(sh, a + 0.1, 31, 0),
      hand = turn(e, a - 0.1, 30, 0),
      far = at(hand, 18, -4),
      mid = mixPt(hand, far, 0.5)
    let s = floor(37, 321) + tower(anchor)
    s += dbLeg(hip, [150, 140], [140, 173], true) + arm(at(sh, 12, -3), at(e, 16, -4), far, 10, deep)
    s += dbShirt(hip, sh, true) + dbLeg(hip, [135, 141], [117, 173])
    return (
      s +
      arm(sh, e, hand, 11) +
      cable(mid, anchor) +
      straightBar(mid) +
      arcArrow([239, 89], [232, 126], [201, 148])
    )
  }
  function pullThrough() {
    const anchor = [80, 160],
      ankle = [189, 173],
      hip = [185 - 27 * t, 109 + 11 * t]
    const knee = elbow(ankle, hip, 32.8, 1),
      sh = turn(hip, 0.11 + 0.81 * t, 0, -50)
    const hand = turn(sh, -0.22 + 0.67 * t, 0, 61),
      far = at(hand, 14, -3)
    const e = mixPt(sh, hand, 0.5)
    let s = floor(16, 310) + tower(anchor, true)
    s +=
      dbLeg(hip, at(knee, 14, -3), at(ankle, 17, 0), true) +
      arm(at(sh, 11, -2), at(e, 14, -3), far, 10, deep) +
      dbShirt(hip, sh)
    s +=
      rope(hand, far, anchor) + dbLeg(hip, knee, ankle) + oval(hip[0] - 7, hip[1] + 5, 8.3, 5.4, gold, ink)
    return s + held(...far) + arm(sh, e, hand, 11) + held(...hand) + arrow(153, 89, 115, 103)
  }
  function legCurl() {
    const anchor = [236, 161],
      hip = [165, 110],
      sh = [178, 62],
      knee = [162, 141]
    const a = 1.58 * t,
      ankle = turn(knee, a, 0, 31),
      clip = turn(ankle, a, 7, -7)
    const hand = [236, 82]
    let s = floor(46, 317) + tower(anchor) + dbLeg(hip, [185, 140], [183, 173], true)
    s += dbShirt(hip, sh) + arm(sh, elbow(sh, hand, 31.1, 1), hand, 11) + held(...hand)
    s +=
      cable(anchor, clip) +
      limb(hip, knee, 15) +
      limb(knee, ankle, 12) +
      dot(...knee, 5, skin) +
      limb(hip, [163, 124], 21, shorts)
    s += line([154, 124], [173, 126], gold, 2.6) + mark(hip, knee, 0.76, 2)
    s +=
      rotate(
        ankle,
        a,
        shoe(0, 0, -deg(0.48 * Math.sin(2 * a))) +
          rect(-7, -12, 15, 10, 3, shorts) +
          line([-4, -7], [5, -7], gold, 2),
      ) + pin(clip)
    return s + arcArrow([118, 169], [75, 150], [99, 113])
  }
  return {
    clowfly: setup(flyPair, '双低位 · 背对滑轮'),
    chighfly: setup(flyPair, '双高位 · 背对滑轮'),
    cwood: setup(wood, '高位 · 侧对滑轮'),
    cside: setup(sideBend, '低位 · 侧对滑轮'),
    cface: setup(facePull, '与脸同高 · 面向滑轮'),
    crear: setup(rearFly, '与肩同高 · 面向双滑轮'),
    cfront: setup(frontRaise, '低位 · 背对滑轮'),
    cbayes: setup(bayes, '低位 · 背对滑轮'),
    coverhead: setup(overhead, '高位 · 背对滑轮'),
    ckick: setup(kick, '低位 · 面向滑轮'),
    cwrist: setup(wrist, '低位 · 面向滑轮 · 掌心向上'),
    csquat: setup(squat, '低位 · 面向滑轮'),
    cpulldown: setup(pullDown, '高位 · 面向滑轮'),
    cstraight: setup(straightDown, '高位 · 面向滑轮'),
    cpullthrough: setup(pullThrough, '低位 · 背对滑轮'),
    clegcurl: setup(legCurl, '低位 · 面向滑轮'),
    cinternal: setup(internal, '与肘同高 · 侧对滑轮'),
  }
})()

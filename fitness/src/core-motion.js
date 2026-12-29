// Shared plan, lateral and frontal projections. All rotations originate
// at a joint and the supporting contact points remain fixed throughout.
const coreDraw = (() => {
  const rad = Math.PI / 180
  const along = (p, a, n, v = 0) => [
    p[0] + n * Math.cos(a) - v * Math.sin(a),
    p[1] + n * Math.sin(a) + v * Math.cos(a),
  ]
  const offset = (p, x, y) => [p[0] + x, p[1] + y]
  const at = (p, a, children) => G(pos(...p) + ' rotate(' + a / rad + ')', children)
  const direction = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0])
  const mat = () => floor(18, 342) + rect(26, 175, 308, 5, 2.5, jersey, ink, 1.4)
  const stripe = (hip, p, width = 18) =>
    at(mixPt(hip, p, 0.42), direction(hip, p), line([0, -width / 2], [0, width / 2], gold, 2.5))
  const leg = (hip, knee, ankle, r = 15, c = skin) =>
    limb(hip, knee, r, c) +
    limb(knee, ankle, r - 3, c) +
    dot(...knee, r / 2 - 1, c) +
    limb(hip, mixPt(hip, knee, 0.48), r + 6, shorts) +
    stripe(hip, knee, r + 2)
  const shirt = (hip, sh, active = false) => {
    const length = Math.hypot(sh[0] - hip[0], sh[1] - hip[1])
    return at(
      hip,
      direction(hip, sh),
      limb([length - 2, 0], [length + 12, 0], 10) +
        G(
          'scale(' + length / 64 + ' 1)',
          path('M0 -12 Q26 -12 49 -16 Q70 -19 69 -4 L69 5 Q65 19 51 16 L23 13 L0 13Z', jersey) +
            (active ? path('M11 -10 Q24 -10 50 -14 L44 -7 Q26 -3 12 -3Z', gold, ink, 1.3) : '') +
            line([5, -11], [5, 11], mint, 3) +
            rect(-10, -14, 12, 29, 5, shorts),
        ),
    )
  }

  function pallof() {
    // View from above. The hands move along the centreline while the
    // pulley pulls from one side; the pelvis and shoulder line stay square.
    const a = [64, 87],
      y = 110 + 48 * t
    let s = oval(203, 84, 96, 49, '#173d3510')
    s += rect(29, 32, 34, 111, 10, mint) + rect(34, 43, 24, 89, 7, steel)
    for (const end of [42, 133]) s += beam([38, end], [80, end], 5)
    s += rect(46, 74, 21, 26, 6, shorts) + dot(...a, 8, ink) + dot(...a, 3, gold)
    for (const sign of [-1, 1]) {
      const x = 204 + sign * 35
      s += G(
        pos(x, 91) + ' rotate(' + -sign * 9 + ')',
        rect(-8, -22, 16, 40, 7, shorts) + line([-6, 5], [6, 5], gold, 2.6),
      )
      s += limb([204 + sign * 10, 85], [x, 91], 17, shorts)
    }
    s += rect(172, 65, 64, 35, 15, jersey) + rect(183, 89, 42, 17, 7, jersey)
    for (const sign of [-1, 1]) {
      s += oval(204 + sign * 17, 98, 4, 7, gold)
      const sh = [204 + sign * 27, 80],
        hand = [204 + sign * 4, y]
      s += arm(sh, elbow(sh, hand, 41, -sign), hand, 12)
    }
    // A single side-mounted cable and one D-grip shared by both palms.
    const middle = [204, y]
    s += dGrip(middle, a) + held(202, y - 4) + held(207, y + 4) + crown(204, 75)
    return s + arrow(279, 108, 279, 158)
  }

  function sideplank() {
    const ankle = [69, 165],
      lean = -0.077 - 0.219 * t
    const hip = along(ankle, lean, 101)
    const low = [241, 132],
      e = [241, 169],
      wrist = [218, 170]
    const a = direction(hip, low) - Math.atan2(18, 74)
    const sh = along(hip, a, 74),
      upper = along(sh, a, 0, -18)
    const knee = mixPt(hip, ankle, 0.5)
    let s = mat() + arm(low, e, wrist, 11, deep) + palm(...wrist, 180)
    for (const side of [1, -1]) {
      const heel = offset(ankle, 0, side === 1 ? 1 : -12)
      const shift = side === 1 ? 1 : -10
      s += leg(offset(hip, 0, shift * 0.44), offset(knee, 0, shift), heel, 13, side === 1 ? deep : skin)
      s += at(heel, lean, rect(-8, -6, 16, 13, 5, shorts) + line([-5, -4], [-5, 4], mint, 2.6))
    }
    s += at(
      hip,
      a,
      limb([73, 0], [89, 0], 10) +
        path('M0 -15 L25 -14 L64 -22 Q80 -25 79 -12 L78 13 Q78 22 66 21 L27 14 L0 16Z', jersey) +
        path('M9 12 L10 4 Q24 5 47 10 L53 16 Q31 12 9 12Z', gold, ink, 1.3) +
        rect(-11, -15, 15, 31, 6, shorts) +
        line([5, -13], [5, 13], mint, 2.7) +
        head(98, 0, 1, 90, true),
    )
    const hand = along(hip, a, 12, -13)
    s += arm(upper, along(hip, a, 46, -39), hand, 11) + held(...hand)
    return s + arrow(131, 113, 131, 69)
  }

  function heeltap() {
    // Anatomical right is the near (lower) edge of this overhead view.
    // During the third step pass through centre and reach the opposite heel.
    const reach = returning ? 2 * t - 1 : t
    const pivot = [163, 103],
      turn = -reach * 0.44
    const sh = along(pivot, turn, -51)
    let s = rect(30, 9, 300, 188, 17, '#e3eee7', '#bed5c9', 1.5)
    for (const side of [-1, 1]) {
      const y = 103 + side * 34
      s += G(
        pos(213, y) + ' rotate(' + side * 6 + ')',
        rect(0, -8, 41, 16, 7, shorts) + line([29, -6], [29, 6], gold, 2.5),
      )
      const hip = [175, 103 + side * 10],
        k = [226, 103 + side * 20]
      s += limb([219, y], k, 15, deep) + limb(hip, k, 19) + limb(hip, [201, 103 + side * 16], 22, shorts)
      s += line([200, 103 + side * 7], [196, 103 + side * 26], gold, 2.3) + dot(...k, 8.5, skin, ink)
    }
    s += rect(156, 81, 28, 44, 7, shorts) + line([165, 85], [165, 121], mint, 2.5)
    s += at(
      pivot,
      turn,
      limb([-44, 0], [-65, 0], 12) +
        path('M5 -16 Q-20 -16 -43 -25 Q-59 -28 -59 -12 L-59 12 Q-59 28 -43 25 Q-20 16 5 16Z', jersey) +
        head(-73, 0, 1, -90, true),
    )
    for (const side of [-1, 1]) {
      const shoulder = along(sh, turn, 0, side * 24)
      const wristY = 103 + side * (40 - 6 * Math.max(0, side * reach))
      const dy = wristY - shoulder[1]
      const wrist = [shoulder[0] + Math.sqrt(76 ** 2 - dy ** 2), wristY]
      s += at(pivot, turn, oval(-18, side * 13, 14, 4, gold, ink, 1.2))
      s +=
        arm(shoulder, offset(mixPt(shoulder, wrist, 0.5), 0, side * 3), wrist, 11) + palm(...wrist, -side * 8)
    }
    if (returning) return s + arrow(202, 29, 151, 29)
    return s + arrow(151, 177, 202, 177)
  }

  function floorcrunch() {
    const hip = [164, 161],
      waist = [125, 163],
      a = 0.63 * t
    const sh = along(waist, a, -37, -2),
      face = along(sh, a, -25, -1)
    const knee = [212, 110],
      foot = [241, 168]
    const wrist = [145 + 27 * t, 136 - 13 * t]
    let s = mat()
    s += leg(hip, [207, 106], [251, 165], 14, deep) + shoe(251, 165)
    s += arm(offset(sh, 4, -7), offset(mixPt(sh, wrist, 0.5), 4, -8), offset(wrist, 3, -9), 10, deep)
    const spine = 'M' + hip + ' Q' + waist + ' ' + sh
    s += limb(sh, face, 10) + path(spine, 'none', ink, 28) + path(spine, 'none', jersey, 24)
    s += path('M151 154 Q125 154 ' + along(sh, a, 11, -8), 'none', gold, 6)
    s += head(...face, 0.94, -90 + a / rad) + rect(151, 148, 22, 26, 6, shorts)
    s += leg(hip, knee, foot) + shoe(...foot)
    s += arm(sh, offset(mixPt(sh, wrist, 0.5), 0, -3), wrist, 11) + palm(...wrist, -25)
    return s + arcArrow([44, 115], [54, 84], [86, 77])
  }
  function backextend() {
    const ankle = [75, 156],
      hip = [137, 94],
      a = -Math.PI / 4 + 1.18 * t
    const sh = along(hip, a, 63),
      face = along(sh, a, 23)
    let s = floor(28, 321)
    // Fixed heel stop and thigh cushion. Keep the pelvis just beyond the
    // upper edge of the pad so the hinge is clear and the back stays neutral.
    s += beam([53, 175], [198, 175], 8, steel) + beam([71, 173], [142, 110], 9)
    s += beam([181, 173], [129, 127], 7) + beam([60, 142], [94, 176], 7, steel)
    s += at([122, 124], -0.785, rect(-25, -8, 50, 16, 5, shorts))
    s += beam([80, 155], [65, 126], 5) + leg(hip, mixPt(hip, ankle, 0.54), ankle, 16) + shoe(...ankle, 44)
    s += dot(75, 138, 11, shorts, ink) + dot(75, 138, 4, mint, ink)
    s += shirt(hip, sh, true) + head(...face, 0.92, 90 + a / rad)
    const elbowPt = along(hip, a, 48, 26)
    const hand = along(hip, a, 48, 5)
    s += arm(sh, elbowPt, hand, 11) + held(...hand)
    return s + arcArrow([245, 39], [277, 73], [262, 116])
  }

  function birddog() {
    const hip = [140, 104],
      sh = [208, 104],
      face = [232, 99]
    const anchor = [202, 170],
      fixedKnee = [146, 160],
      fixedAnkle = [91, 162]
    // The near leg unfolds as the far arm reaches. Draw the reaching arm
    // behind the head; the remaining palm and shin stay planted on the mat.
    const knee = along(hip, Math.PI * (0.522 + 0.478 * t), 60)
    const ankle = along(knee, Math.PI - 0.022 * (1 - t), 54)
    const reach = 1.47 - 1.46 * t
    const shoulder = [215, 104],
      e = along(shoulder, reach, 34),
      hand = along(e, reach - 0.02, 32)
    let s = mat() + arm(shoulder, e, hand, 11, deep) + palm(...hand, 8 * Math.sin(Math.PI * t))
    s += leg(hip, fixedKnee, fixedAnkle, 14, deep) + shoe(...fixedAnkle, 180)
    s += leg(hip, knee, ankle, 16) + shoe(...ankle, 180)
    s += shirt(hip, sh, true) + head(...face, 0.96, 84)
    s += arm([202, 104], [201, 137], anchor, 11) + palm(...anchor)
    return s + arcArrow([34, 168], [10, 153], [10, 124]) + arcArrow([278, 156], [311, 147], [323, 113])
  }

  // Solve thigh and shin independently. This keeps the same foot planted
  // throughout the bridge, while the hip travels around the shoulder.
  function kneeFrom(hip, foot, thigh, shin) {
    const d = Math.hypot(foot[0] - hip[0], foot[1] - hip[1])
    const x = (d * d + thigh * thigh - shin * shin) / (2 * d)
    return along(hip, direction(hip, foot), x, -Math.sqrt(Math.max(0, thigh * thigh - x * x)))
  }
  function lifting(thrust) {
    const sh = thrust ? [103, 111] : [94, 160]
    const foot = thrust ? [247, 173] : [228, 168]
    const a = thrust ? 0.58 * (1 - t) : -0.42 * t
    const hip = along(sh, a, thrust ? 84 : 85)
    const knee = kneeFrom(hip, foot, thrust ? 60 : 61, thrust ? 62 : 68)
    const face = thrust ? along(sh, 0.71 - 0.35 * t, -26) : [68, 158]
    let s = thrust ? floor(23, 326) : mat()
    if (thrust) {
      s += beam([51, 173], [51, 135], 6) + beam([99, 173], [99, 135], 6)
      s += beam([42, 176], [108, 176], 6, steel) + rect(37, 125, 76, 11, 4, shorts)
    }
    s += G('translate(12 -4)', leg(hip, knee, foot, 14, deep) + shoe(...foot))
    s += at(
      sh,
      a,
      path('M-3 -15 Q18 -16 45 -11 L83 -11 L83 12 L38 12 Q-8 18 -9 6 Q-11 -9 -3 -15Z', jersey) +
        line([72, -11], [72, 11], mint, 3) +
        rect(75, -13, 21, 26, 7, shorts),
    )
    s += limb(sh, face, 10) + head(...face, 0.92, thrust ? -50 - 18 * t : -90)
    s += leg(hip, knee, foot, 16) + shoe(...foot)
    s += at(hip, direction(hip, knee), oval(2, 3, 10, 6, gold, ink, 1.3))
    if (thrust) {
      const bar = offset(hip, 13, -18)
      const grip = offset(bar, -29, -1)
      s += at(bar, 0, rect(-32, -6, 37, 13, 5, '#465d58') + line([-38, 0], [18, 0], ink, 5))
      s += arm(sh, elbow(sh, grip, 38, 1), grip, 11) + held(...grip)
      s += G(pos(...bar) + ' scale(1.25)', plate(0, 0))
      s += arrow(144, 88, 144, 44)
    } else {
      s += arm(sh, [126, 168], [155, 170], 10) + palm(155, 170)
      s += arrow(152, 109, 152, 64)
    }
    return s
  }
  return {
    pallof,
    sideplank,
    heeltap,
    floorcrunch,
    backextend,
    birddog,
    bridge: () => lifting(false),
    hipthrust: () => lifting(true),
  }
})()

// The bar is a rigid segment in every view. Plate centres, collars and
// grips all project from the same axis, including at the ends of the lift.
const barbellDraw = (() => {
  const at = (p, dx, dy) => [p[0] + dx, p[1] + dy]
  const angle = (a, b) => (180 / Math.PI) * Math.atan2(b[1] - a[1], b[0] - a[0])
  function bar(p, half, slope, grip, radius = 16, facing = 1) {
    const point = (x) => at(p, facing * x, slope * x)
    const plateFace = (side) =>
      G(
        pos(...point(side * half)) + ' rotate(' + (180 / Math.PI) * Math.atan(facing * slope) + ')',
        oval(-5 * facing, 0, radius * 0.63, radius, '#496665', ink) +
          oval(0, 0, radius * 0.63, radius, '#304c4a', ink) +
          oval(0, 0, radius * 0.43, radius * 0.75, '#1d3b39', steel, 1.3) +
          dot(0, 0, 4.7, mint, ink) +
          dot(0, 0, 2, steel),
      )
    const shaft = (a, b) => beam(point(a), point(b), 3.6, '#dce8df')
    const clip = (side) =>
      line(point(side * (half - 12)), point(side * (half - 10)), ink, 9) +
      line(point(side * (half - 12)), point(side * (half - 10)), gold, 5.8)
    return {
      near: point(grip),
      far: point(-grip),
      behind: plateFace(-1) + shaft(-half, 0) + clip(-1),
      front: shaft(0, half) + clip(1) + plateFace(1) + beam(point(half), point(half + 7), 4.5, steel),
    }
  }
  function shirt(hip, sh) {
    const len = Math.hypot(sh[0] - hip[0], sh[1] - hip[1])
    const marker =
      kind === 'bbrow'
        ? path('M-13 -47 Q-3 -45 -3 -34 L-9 -18 Q-13 -33 -13 -47Z', gold, 'none')
        : kind === 'bench' || kind === 'bbincline' || kind === 'bbdecline'
          ? path('M6 -56 Q20 -55 17 -43 L14 -38 Q6 -39 1 -43Z', gold, ink, 1.3)
          : ''
    return G(
      pos(...hip) + ' rotate(' + (angle(hip, sh) + 90) + ')',
      limb([0, -len + 3], [0, -len - 11], 9) +
        G(
          'scale(1 ' + len / 55 + ')',
          path('M-10 2 Q-10 -18 -14 -40 Q-19 -59 -4 -59 L7 -57 Q19 -55 17 -43 Q12 -29 11 2Z', jersey) +
            marker +
            line([-11, -5], [10, -5], mint, 2.8) +
            rect(-13, -2, 28, 14, 5, shorts),
        ) +
        head(1, -len - 17, 0.85),
    )
  }
  function legs(hip, knee, ankle, far = false) {
    const color = far ? deep : skin
    const hem = mixPt(hip, knee, 0.44)
    let s =
      limb(hip, knee, far ? 13 : 15, color) +
      limb(knee, ankle, far ? 10 : 12, color) +
      dot(...knee, 5.4, color) +
      shoe(...ankle) +
      limb(hip, hem, far ? 19 : 22, shorts)
    if (far) return s
    s += G(pos(...hem) + ' rotate(' + angle(hip, knee) + ')', line([0, -10], [0, 10], gold, 2.8))
    if (kind === 'rdl' || kind === 'squat' || kind === 'smithsquat') {
      const thigh = mixPt(hip, knee, 0.7)
      s += G(
        pos(...thigh) + ' rotate(' + angle(hip, knee) + ')',
        oval(0, kind === 'rdl' ? 3.3 : -3.3, 7.5, 3.1, gold),
      )
    }
    return s
  }
  function benchPress() {
    const incline = kind === 'bbincline',
      decline = kind === 'bbdecline'
    const hip = [205, decline ? 102 : incline ? 132 : 121]
    const sh = decline ? [150, 121] : incline ? [155, 103] : [147, 121]
    const knee = decline ? [247, 88] : [251, 122]
    const barPos = at(sh, (incline ? 11 : 17) * t, -58 + 39 * t)
    const load = bar(barPos, 65, 0.17, 21)
    const padEnd = decline ? [103, 155] : incline ? [110, 96] : [98, 139]
    const padBottom = decline ? [204, 120] : incline ? [199, 147] : [199, 139]
    let s =
      floor(47, 315) +
      beam([46, 175], [247, 175], 7) +
      beam([128, 175], mixPt(padEnd, padBottom, 0.22), 6) +
      beam([220, 175], [220, padBottom[1]], 7) +
      beam([128, 170], [207, padBottom[1]], 6) +
      beam(padEnd, padBottom, 9, shorts) +
      (decline
        ? beam([204, 120], [242, 107], 9, shorts) +
          beam([242, 107], [267, 143], 6) +
          dot(244, 103, 10, shorts, ink)
        : beam([203, padBottom[1]], [233, padBottom[1] - (incline ? 5 : 0)], 9, shorts)) +
      dot(198, padBottom[1], 4.6, gold, ink)
    // A short upright and catch behind the head. The bar moves
    // freely, unlike the vertical rails of the Smith machine.
    const hook = incline ? 40 : 58
    s +=
      beam([50, 175], [50, hook - 7], 6) +
      beam([50, 147], [84, 175], 6) +
      beam([50, hook], [59, hook], 5, steel) +
      line([59, hook], [59, hook - 5], ink, 4)
    const near = at(sh, 10, 2),
      far = at(sh, -10, -2)
    const frontElbow = at(load.near, -5 + 8 * t, 29)
    const rearElbow = at(load.far, 5 - 6 * t, 29)
    s +=
      legs(hip, decline ? [236, 85] : [239, 117], decline ? [244, 132] : [232, 173], true) +
      arm(far, rearElbow, load.far, 10, deep) +
      load.behind +
      held(...load.far) +
      shirt(hip, sh) +
      legs(hip, knee, decline ? [255, 135] : [256, 173]) +
      (decline ? dot(264, 127, 10, shorts, ink) + dot(264, 127, 4, steel, ink) : '') +
      arm(near, frontElbow, load.near, 11) +
      load.front +
      held(...load.near)
    return s + arrow(266, 50, 266 + (incline ? 11 : 17), 89)
  }
  function curlBar() {
    const hip = [161, 109],
      sh = [163, 61]
    const e = [172, 90],
      a = 1.27 - 2.41 * t
    const center = [166 + 31 * Math.cos(a), 90 + 31 * Math.sin(a)]
    const load = bar(center, 60, 0.15, 14, 14)
    let s = floor(64, 296) + legs(hip, [150, 141], [143, 173], true)
    s += arm(at(sh, -6, -2), [154, 87], load.far, 10, deep)
    s += shirt(hip, sh) + legs(hip, [174, 141], [170, 173])
    s += load.behind + held(...load.far) + arm(at(sh, 6, 1), e, load.near, 11) + oval(173, 76, 3.2, 8, gold)
    s += load.front + held(...load.near)
    return s + arcArrow([280, 127], [318, 92], [280, 52])
  }
  // Keep the spine straight while the hip hinges. The row uses a fixed
  // torso and bends the elbows. The deadlift keeps both arms long.
  function hinge() {
    const row = kind === 'bbrow'
    const hip = row ? [136, 117] : [158 - 26 * t, 109 + 9 * t * t]
    const ankle = [155, 173]
    const knee = elbow(ankle, hip, 32.4, 1)
    const a = row ? 1.0 : 0.04 + 0.98 * t
    const sh = at(hip, 50 * Math.sin(a), -50 * Math.cos(a))
    const dx = 177 - sh[0]
    const center = row ? mixPt(at(sh, 2, 56), at(hip, 25, -13), t) : at(sh, dx, Math.sqrt(57 * 57 - dx * dx))
    const load = bar(center, 48, 0.18, 10)
    const shoulder = at(sh, 7, 1.3)
    const e = row ? elbow(shoulder, load.near, 28.7, 1) : mixPt(shoulder, load.near, 0.5)
    let s = floor(57, 299) + legs(hip, at(knee, -10, -3), at(ankle, -14, 0), true)
    s += arm(at(sh, -7, -1.3), at(e, -17, -3), load.far, 10, deep)
    s += shirt(hip, sh) + legs(hip, knee, ankle)
    s += load.behind + held(...load.far) + arm(shoulder, e, load.near, 11)
    s += load.front + held(...load.near)
    if (row) return s + arrow(267, 147, 246, 109)
    return s + arrow(259, 109, 259, 153) + arrow(95, 104, 61, 104)
  }
  function squatBar() {
    const guided = kind === 'smithsquat'
    // Two fixed-length leg segments pivot about the planted ankle. Solve
    // trunk inclination for the same bar line over the midfoot at all depths.
    const shin = 0.19 + 0.385 * t,
      thigh = 0.05 + 1.44 * t
    const ankle = [157, 173]
    const knee = at(ankle, 35 * Math.sin(shin), -35 * Math.cos(shin))
    const hip = at(knee, -39 * Math.sin(thigh), -39 * Math.cos(thigh))
    const tilt = Math.asin((162 - hip[0]) / Math.hypot(51, 10)) + Math.atan2(10, 51)
    const sh = at(hip, 51 * Math.sin(tilt), -51 * Math.cos(tilt))
    const center = [162, sh[1] - 10 * Math.sin(tilt)]
    const load = bar(center, 52, 0.16, 17, 16, -1)
    let s = floor(50, 309)
    if (guided) {
      s += beam([81, 175], [246, 175], 7) + beam([93, 17], [232, 17], 7)
      for (const x of [110, 214]) {
        s += beam([x, 18], [x, 175], 5) + beam([x - 14, 17], [x - 14, 172], 7, steel)
        for (let y = 31; y <= 158; y += 14) s += dot(x - 14, y, 2, ink)
        s += rect(x - 13, 123, 18, 8, 2, gold, ink, 1.6)
        const y = center[1] - (x - center[0]) * 0.16
        s += rect(x - 7, y - 9, 14, 18, 3, steel)
      }
    }
    s += legs(hip, at(knee, -10, -3), at(ankle, -13, 0), true)
    s += load.behind + held(...load.far) + shirt(hip, sh) + legs(hip, knee, ankle)
    const e = at(sh, -24 - 4 * t, 22 - 4 * t)
    s += arm(at(sh, -5, 1), e, load.near, 10.5)
    s += load.front + held(...load.near)
    return s + arrow(269, 49, 269, 104)
  }
  function overhead() {
    const y = 81 - 56 * t
    let s = floor(50, 310)
    for (const side of [-1, 1]) {
      const hip = [180 + side * 9, 119],
        knee = [180 + side * 13, 145],
        ankle = [180 + side * 17, 173]
      s +=
        limb(hip, knee, 14) +
        limb(knee, ankle, 11) +
        dot(...knee, 5, skin) +
        G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0)) +
        limb(hip, [180 + side * 11, 132], 19, shorts) +
        line([180 + side * 16, 119], [180 + side * 18, 133], gold, 2)
    }
    s +=
      limb([180, 67], [180, 87], 10) +
      path(
        'M164 76 Q153 78 158 91 L164 106 L164 118 L196 118 L196 106 L202 91 Q207 78 196 76 L188 74 Q180 83 172 74Z',
        jersey,
      ) +
      rect(162, 115, 36, 10, 3, shorts) +
      line([163, 114], [197, 114], mint, 2.5) +
      head(180, 59, 0.83, 0, true)
    for (const side of [-1, 1]) {
      const sh = [180 + side * 20, 81]
      const hand = [180 + side * 34, y]
      const e = [180 + side * (32 - 5 * t + 12 * Math.sin(Math.PI * t)), y + 26 + 2 * t]
      s += arm(sh, e, hand, 10) + dot(...sh, 5.4, gold, ink)
    }
    s += beam([76, y], [284, y], 3.8, '#dce8df')
    for (const side of [-1, 1]) {
      s +=
        rect(180 + side * 79 - 6, y - 17, 12, 34, 3, shorts) +
        rect(180 + side * 88 - 3, y - 14, 6, 28, 2, steel) +
        rect(180 + side * 69 - 3, y - 6, 6, 12, 2, gold, ink, 1.5) +
        held(180 + side * 34, y) +
        arrow(180 + side * 120, 79, 180 + side * 120, 31)
    }
    return s
  }
  return {
    bench: benchPress,
    bbincline: benchPress,
    bbdecline: benchPress,
    bbrow: hinge,
    ohp: overhead,
    bbcurl: curlBar,
    squat: squatBar,
    rdl: hinge,
    smithsquat: squatBar,
  }
})()

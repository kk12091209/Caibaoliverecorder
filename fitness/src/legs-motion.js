// Side-view knees and machine cams share an axis. For the supported lifts,
// the moving point is the roller, footboard or heel rather than the seat.
const legsDraw = (() => {
  const add = (p, x, y) => [p[0] + x, p[1] + y]
  const deg = (a) => (a * 180) / Math.PI
  const theta = (p, q) => deg(Math.atan2(q[1] - p[1], q[0] - p[0]))
  const local = (p, a, s) => G(pos(...p) + ' rotate(' + a + ')', s)
  function shirt(hip, sh, neckAngle = 0) {
    const len = Math.hypot(sh[0] - hip[0], sh[1] - hip[1])
    return local(
      hip,
      theta(hip, sh) + 90,
      limb([0, -len + 3], [0, -len - 10], 9) +
        G(
          'scale(1 ' + len / 55 + ')',
          path('M-10 2 Q-10 -18 -14 -40 Q-19 -59 -4 -59 L7 -57 Q19 -55 17 -43 Q12 -29 11 2Z', jersey) +
            line([-11, -5], [10, -5], mint, 2.8) +
            rect(-13, -2, 28, 13, 5, shorts),
        ) +
        head(1, -len - 17, 0.85, neckAngle),
    )
  }
  // Upper and lower legs are independent links. Keep the muscle emphasis
  // attached to its segment even when the shin rotates past a right angle.
  function leg(hip, knee, ankle, far = false, foot = 0) {
    const hem = mixPt(hip, knee, 0.43)
    const c = far ? deep : skin
    let s =
      limb(hip, knee, far ? 13 : 16, c) +
      limb(knee, ankle, far ? 10 : 12, c) +
      dot(...knee, 5.35, c) +
      limb(hip, hem, far ? 18 : 21, shorts)
    if (!far) {
      const a = theta(hip, knee)
      s += local(hem, a, line([0, -9.5], [0, 9.5], gold, 2.8))
      if (kind === 'smithcalf' || kind === 'calfraise') {
        s += local(mixPt(knee, ankle, 0.4), theta(knee, ankle), oval(0, 2, 9, 3.3, gold))
      } else {
        s += local(mixPt(hip, knee, 0.7), a, oval(0, kind === 'legcurl' ? 3.2 : -3.2, 8, 3.4, gold))
      }
    }
    return s + (typeof foot === 'string' ? foot : shoe(...ankle, foot))
  }
  function sled() {
    const hip = [145, 136],
      sh = [102, 93]
    // Travel along the same 45° incline as the rails. The soles and
    // the board have matching slopes. The knee is the two-link IK solution.
    const ankle = [212 - 23 * t, 79 + 23 * t]
    const knee = elbow(hip, ankle, 44.2, -1)
    const hub = add(ankle, 39, 10)
    const board = add(ankle, 3, -13)
    const end = add(board, 23, 23)
    const hand = [130, 143]
    let s =
      floor(23, 336) +
      beam([57, 175], [309, 175], 7) +
      beam([271, 73], [306, 175], 7) +
      beam([166, 174], [310, 30], 8) +
      beam([154, 171], [297, 28], 4, steel) +
      beam([74, 175], [86, 102], 7) +
      beam([117, 175], [152, 146], 6) +
      beam([75, 92], [140, 157], 10, shorts) +
      beam([141, 157], [169, 138], 10, shorts) +
      dot(141, 157, 4, gold, ink) +
      beam(end, hub, 8, steel) +
      beam(add(board, -22, -22), end, 8, shorts) +
      local(hub, -45, rect(-15, -8, 30, 16, 3, mint)) +
      plate(...hub)
    s +=
      leg(hip, add(knee, -8, -7), add(ankle, -8, -8), true, -135) +
      shirt(hip, sh, 18) +
      leg(hip, knee, ankle, false, -135)
    s += beam([137, 165], hand, 4) + arm(sh, elbow(sh, hand, 30, 1), hand, 11) + held(...hand)
    return s + arrow(261, 19, 226, 54)
  }
  function seated() {
    const curl = kind === 'legcurl'
    const hip = [142, 110],
      sh = [133, 61],
      knee = [197, 113],
      hand = [150, 115]
    const a = curl ? 0.13 + 1.65 * t : 1.56 - 1.43 * t
    const offset = curl ? -14 : 14
    const point = (r, d) => add(knee, r * Math.cos(a) + d * Math.sin(a), r * Math.sin(a) - d * Math.cos(a))
    const ankle = point(45, 0),
      roller = point(35, offset),
      foot = deg(a) - 90
    let s =
      floor(37, 319) +
      beam([51, 175], [225, 175], 7) +
      stack(73, 34, 141, 20 * t) +
      beam([105, 172], [130, 126], 6) +
      beam([157, 175], [157, 124], 8) +
      beam([155, 161], [194, 116], 6) +
      beam([112, 43], [125, 117], 11, shorts) +
      beam([128, 124], [182, 124], 10, shorts)
    if (curl) s += beam([166, 125], [166, 99], 6, steel)
    s +=
      leg(hip, add(knee, -11, -4), add(ankle, -11, -4), true, foot) +
      shirt(hip, sh) +
      leg(hip, knee, ankle, false, foot)
    // The extension roller rests against the shin. For curls it moves
    // behind the ankle and a second pad secures the thigh from above.
    if (curl) s += rect(157, 93, 28, 12, 5, shorts) + dot(164, 99, 3.4, steel, ink)
    s += beam([137, 124], hand, 5) + arm(sh, elbow(sh, hand, 29, 1), hand, 10.5) + held(...hand)
    s +=
      beam(knee, roller, 4, steel) +
      dot(...knee, 7.5, mint, ink) +
      dot(...knee, 3.5, gold, ink) +
      dot(...roller, 9.4, shorts, ink) +
      dot(...roller, 4.25, mint, ink)
    return (
      s + (curl ? arcArrow([273, 94], [275, 151], [240, 166]) : arcArrow([240, 166], [275, 151], [273, 94]))
    )
  }
  function adductor() {
    const a = 1.03 - 0.83 * t
    let s =
      floor(34, 326) +
      beam([63, 175], [297, 175], 7) +
      stack(63, 42, 133, 17 * t) +
      beam([181, 102], [181, 174], 8) +
      rect(155, 35, 50, 77, 9, shorts) +
      rect(139, 103, 82, 13, 6, shorts) +
      limb([180, 44], [180, 61], 10) +
      path(
        'M165 54 Q153 55 158 71 L164 91 L164 104 L196 104 L196 91 L202 71 Q207 55 195 54 L188 52 Q180 61 172 52Z',
        jersey,
      ) +
      rect(162, 96, 36, 12, 4, shorts) +
      line([163, 95], [197, 95], mint, 2.5) +
      head(180, 36, 0.86, 0, true)
    // The two padded levers and the foot rests travel with the thighs.
    for (const sign of [-1, 1]) {
      const P = (dx, y) => [180 + sign * dx, y]
      const hip = P(11, 102),
        knee = P(11 + 54 * Math.sin(a), 102 + 29 * Math.cos(a))
      const ankle = add(knee, sign * 3, 31),
        pad = add(knee, -sign * 16, -5)
      const grip = P(31, 94)
      s +=
        beam([180, 144], add(ankle, 0, 10), 6) +
        beam(pad, add(ankle, 0, 10), 6) +
        beam(add(ankle, -10 * sign, 11), add(ankle, 23 * sign, 11), 5, steel)
      s += beam(P(32, 110), grip, 5) + arm(P(21, 61), P(39, 76), grip, 10) + held(...grip)
      s +=
        limb(knee, ankle, 12) +
        G(pos(...ankle) + ' scale(' + sign + ' 1)', shoe(0, 0)) +
        limb(hip, knee, 17) +
        limb(hip, mixPt(hip, knee, 0.45), 21, shorts) +
        local(mixPt(hip, knee, 0.46), theta(hip, knee), line([0, -9], [0, 9], gold, 2.5)) +
        local(mixPt(hip, knee, 0.76), theta(hip, knee), oval(0, 3.5 * sign, 7, 3.4, gold))
      s += rect(pad[0] - 5.5, pad[1] - 12, 11, 26, 4, shorts) + dot(pad[0], pad[1] + 5, 3.4, steel, ink)
      s += arrow(180 + sign * 91, 83, 180 + sign * 53, 92)
    }
    return s + dot(180, 144, 6, mint, ink) + dot(180, 144, 3, gold)
  }
  function bodySquat() {
    const ankle = [157, 173],
      shin = 0.05 + 0.53 * t,
      thigh = 0.07 + 1.43 * t,
      lean = 0.035 + 0.52 * t
    const knee = add(ankle, 36 * Math.sin(shin), -36 * Math.cos(shin))
    const hip = add(knee, -39 * Math.sin(thigh), -39 * Math.cos(thigh))
    const sh = add(hip, 51 * Math.sin(lean), -51 * Math.cos(lean))
    const hand = add(sh, 55, 2)
    let s = floor(60, 303) + leg(hip, add(knee, -12, -2), add(ankle, -15, 0), true)
    s +=
      arm(add(sh, 8, -4), add(sh, 36, 0), add(hand, 8, -4), 10, deep) +
      palm(...add(hand, 8, -4)) +
      shirt(hip, sh, -deg(lean) * 0.64) +
      leg(hip, knee, ankle)
    s += arm(sh, add(sh, 28, 8), hand, 10.5) + palm(...hand)
    return s + arrow(89, 60, 89, 108)
  }
  function sideRaise() {
    const hip = [184, 160],
      a = 0.073 - 0.43 * t
    const ankle = add(hip, 99 * Math.cos(a), 99 * Math.sin(a))
    const knee = mixPt(hip, ankle, 0.51)
    let s = floor(29, 331) + rect(40, 173, 272, 7, 3, mint, steel, 1.5)
    // The head stays on the outstretched lower arm; the planted top foot
    // crosses the active leg, which moves in one piece from the hip.
    s += arm([128, 156], [93, 166], [61, 166], 10) + G(pos(61, 166) + ' scale(-1 1)', palm(0, 0))
    s +=
      limb([105, 145], [127, 145], 10) +
      path(
        'M124 135 Q127 121 141 127 L169 135 L187 135 L187 170 L169 169 L137 169 Q121 166 122 155 L122 151 Q132 145 124 135Z',
        jersey,
      ) +
      rect(176, 134, 22, 36, 6, shorts) +
      line([175, 136], [175, 167], mint, 2.4) +
      head(102, 145, 0.94, -83, true)
    s += arm([133, 133], [155, 143], [147, 168], 10.5) + G(pos(147, 168) + ' scale(-1 1)', palm(0, 0))
    s += leg(hip, knee, ankle, false, deg(a) - 90)
    const upper = [185, 143],
      k = [205, 115],
      foot = [201, 165],
      hem = mixPt(upper, k, 0.47)
    s +=
      limb(upper, k, 15) +
      limb(k, foot, 12) +
      dot(...k, 5.5, skin) +
      limb(upper, hem, 21, shorts) +
      local(hem, theta(upper, k), line([0, -9], [0, 9], gold, 2.6)) +
      G(pos(...foot) + ' scale(-1 1)', shoe(0, 0))
    return G(pos(0, -36), s + arcArrow([316, 161], [320, 136], [305, 108]))
  }
  // The toe stays on the floor while the heel and ankle rise about the
  // metatarsal joint. A short flexible toe section keeps the sole flat.
  function calfFoot(x) {
    const a = 0.71 * t
    const localPt = (u, v) => [u * Math.cos(a) - v * Math.sin(a), u * Math.sin(a) + v * Math.cos(a)]
    const anchor = localPt(-14, -7)
    const drawing = G(
      pos(x, 180),
      path(
        'M7 0 L0 0 L' +
          localPt(-20, 0) +
          ' Q' +
          localPt(-22, -8) +
          ' ' +
          localPt(-20, -13) +
          ' Q' +
          localPt(-14, -9) +
          ' ' +
          localPt(-8, -13) +
          ' Q' +
          localPt(-4, -7) +
          ' 4 -6 Q9 -5 7 0Z',
        shorts,
      ) +
        line(localPt(-18, -2), [0, -2], '#fcf9ec', 2.6) +
        line([0, -2], [6, -2], '#fcf9ec', 2.6) +
        line(localPt(-8, -9), localPt(-4, -7), gold, 2),
    )
    return { ankle: add(anchor, x, 180), drawing }
  }
  function calfLift() {
    const smith = kind === 'smithcalf'
    const front = calfFoot(178),
      back = calfFoot(161)
    const ankle = front.ankle
    const hip = [166, ankle[1] - 65]
    const sh = add(hip, smith ? 8 : 13, -47)
    const center = [164, sh[1] - 2],
      hand = [232, 62]
    let s = floor(57, 304)
    if (smith) {
      s += beam([82, 175], [250, 175], 7) + beam([94, 10], [234, 10], 6)
      for (const x of [112, 216]) {
        s += beam([x, 11], [x, 175], 5) + beam([x - 14, 11], [x - 14, 172], 7, steel)
        for (let y = 27; y <= 162; y += 14) s += dot(x - 14, y, 2, ink)
        s += rect(x - 13, 84, 18, 8, 2, gold, ink, 1.6)
      }
      const far = add(center, 52, -8)
      s += beam(center, far, 4) + plate(...far) + held(...add(center, 17, -2.6))
    } else {
      s += rect(237, 12, 17, 169, 3, '#c8d8d0', steel, 1.6)
      const rearHand = add(hand, 0, -10),
        rearSh = add(sh, 5, -3)
      s += arm(rearSh, elbow(rearSh, rearHand, 28, 1), rearHand, 10, deep) + palm(...rearHand, -90)
    }
    s += leg(hip, add(mixPt(hip, back.ankle, 0.5), -5, 0), back.ankle, true, back.drawing)
    s +=
      shirt(hip, sh, smith ? -5 : -12) +
      leg(hip, add(mixPt(hip, ankle, 0.5), 3, 0), ankle, false, front.drawing)
    if (smith) {
      const grip = add(center, -17, 2.6),
        near = add(center, -52, 8)
      s +=
        arm(add(sh, -5, 1), add(sh, -24, 22), grip, 10.5) +
        beam(center, near, 4) +
        plate(...near) +
        held(...grip)
    } else {
      s += arm(sh, elbow(sh, hand, 28, 1), hand, 10.5) + palm(...hand, -90)
    }
    return s + arrow(smith ? 78 : 105, 170, smith ? 78 : 105, 131)
  }
  return {
    legpress: sled,
    legextend: seated,
    legcurl: seated,
    hipadduct: adductor,
    airsquat: bodySquat,
    sideadduct: sideRaise,
    smithcalf: calfLift,
    calfraise: calfLift,
  }
})()

// The two hip machine directions intentionally share the seat dimensions
// and camera. The outside pads follow the lateral thighs during abduction.
const hipsDraw = (() => {
  const pt = (p, x, y) => [p[0] + x, p[1] + y]
  const polar = (p, a, r, v = 0) => pt(p, r * Math.cos(a) - v * Math.sin(a), r * Math.sin(a) + v * Math.cos(a))
  const angle = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0])
  const deg = (a) => (a * 180) / Math.PI
  const local = (p, a, body) => G(pos(...p) + ' rotate(' + deg(a) + ')', body)
  function shirt(hip, sh, neck = 0) {
    const length = Math.hypot(sh[0] - hip[0], sh[1] - hip[1])
    return local(
      hip,
      angle(hip, sh) + Math.PI / 2,
      limb([0, -length + 4], [0, -length - 11], 9) +
        G(
          'scale(1 ' + length / 55 + ')',
          path('M-10 2 Q-10 -18 -14 -40 Q-19 -59 -4 -59 L7 -57 Q19 -55 17 -43 Q12 -29 11 2Z', jersey) +
            line([-11, -5], [10, -5], mint, 2.8) +
            rect(-13, -2, 28, 13, 5, shorts),
        ) +
        head(1, -length - 17, 0.85, neck),
    )
  }
  function front(x, y) {
    return G(
      pos(x, y),
      limb([0, -60], [0, -46], 10) +
        path(
          'M-15 -50 Q-27 -49 -22 -34 L-16 -13 L-16 0 H16 V-13 L22 -34 Q27 -49 15 -50 L8 -52 Q0 -43 -8 -52Z',
          jersey,
        ) +
        rect(-18, -8, 36, 14, 4, shorts) +
        line([-17, -9], [17, -9], mint, 2.5) +
        head(0, -68, 0.86, 0, true),
    )
  }
  function leg(hip, knee, ankle, far = false, foot = 0) {
    const c = far ? deep : skin
    const hem = mixPt(hip, knee, 0.44)
    let s =
      limb(hip, knee, far ? 13 : 16, c) +
      limb(knee, ankle, far ? 10 : 12, c) +
      dot(...knee, 5.35, c) +
      limb(hip, hem, far ? 18 : 21, shorts) +
      local(hem, angle(hip, knee), line([0, -9], [0, 9], gold, 2.6))
    if (!far && ['horizontalpress', 'kbsquat', 'revlunge'].includes(kind))
      s += local(mixPt(hip, knee, 0.71), angle(hip, knee), oval(0, -3, 8, 3.2, gold))
    if (!far && ['glutedrive', 'kbswing'].includes(kind))
      s += local(hip, angle(hip, knee), oval(kind === 'glutedrive' ? -5 : 1, 3.1, 7.2, 5.3, gold, ink, 1.2))
    return s + (typeof foot === 'string' ? foot : shoe(...ankle, foot))
  }
  const hipMark = (x, y, sign) => local([x, y], sign * 0.32, oval(0, 0, 4.9, 7.7, gold, ink, 1.15))
  function machineAbduct() {
    const a = 0.2 + 0.83 * t
    let s =
      floor(34, 326) +
      beam([63, 175], [297, 175], 7) +
      stack(63, 42, 133, 17 * t) +
      beam([181, 102], [181, 174], 8) +
      rect(155, 35, 50, 77, 9, shorts) +
      rect(139, 103, 82, 13, 6, shorts) +
      front(180, 104)
    for (const side of [-1, 1]) {
      const P = (dx, y) => [180 + side * dx, y]
      const hip = P(11, 102),
        knee = P(11 + 54 * Math.sin(a), 102 + 29 * Math.cos(a))
      const ankle = pt(knee, side * 3, 31),
        pad = pt(knee, side * 15, -4),
        grip = P(31, 94)
      s +=
        beam([180, 144], pt(ankle, 0, 10), 6) +
        beam(pad, pt(ankle, 0, 10), 6) +
        beam(pt(ankle, -10 * side, 11), pt(ankle, 23 * side, 11), 5, steel)
      s += beam(P(32, 110), grip, 5) + arm(P(21, 61), P(39, 76), grip, 10) + held(...grip)
      s +=
        limb(knee, ankle, 12) +
        G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0)) +
        limb(hip, knee, 17) +
        limb(hip, mixPt(hip, knee, 0.45), 21, shorts) +
        local(mixPt(hip, knee, 0.46), angle(hip, knee), line([0, -9], [0, 9], gold, 2.5)) +
        hipMark(180 + 17 * side, 103, side)
      s += rect(pad[0] - 5.5, pad[1] - 12, 11, 26, 4, shorts) + dot(pad[0], pad[1] + 5, 3.4, steel, ink)
      s += arrow(180 + side * 51, 88, 180 + side * 91, 78)
    }
    return s + dot(180, 144, 6, mint, ink) + dot(180, 144, 3, gold)
  }
  function cableAbduct() {
    const anchor = [116, 159],
      hip = [222, 106],
      a = 1.66 - 0.82 * t
    const knee = polar(hip, a, 32),
      ankle = polar(knee, a + 0.03, 30)
    const grip = [135, 73],
      cuff = mixPt(ankle, knee, 0.24),
      clip = pt(cuff, -8, 0)
    let s = floor(44, 316) + pulley(...anchor, -1) + beam([116, 73], grip, 5)
    s +=
      leg([203, 106], [201, 140], [202, 173], true, G(pos(202, 173) + ' scale(-1 1)', shoe(0, 0))) +
      front(213, 106) +
      arm([192, 63], [164, 73], grip, 10) +
      held(...grip) +
      arm([234, 63], [253, 82], [235, 95], 10) +
      held(235, 95)
    s +=
      leg(hip, knee, ankle) +
      hipMark(229, 107, 1) +
      line(anchor, clip, '#fff8e9', 5) +
      line(anchor, clip, ink, 2.3) +
      local(cuff, angle(knee, ankle), rect(-4.5, -8, 9, 16, 2, shorts) + line([0, -6], [0, 6], gold, 2.4)) +
      dot(...clip, 3.5, mint, ink)
    return s + arcArrow([233, 186], [286, 180], [303, 132])
  }
  function lateralSteps() {
    // Step out with the lead foot, then draw the trailing foot in without
    // letting the loop go slack. Both planted feet remain fixed.
    const lead = returning ? 1 : t,
      trail = returning ? 1 - t : 0
    const x = 157 + 23 * (lead + trail),
      y = 114 + 2 * Math.sin(Math.PI * t)
    const left = [130 + 46 * trail, 173 - 5 * Math.sin(Math.PI * trail)]
    const right = [184 + 46 * lead, 173 - 5 * Math.sin(Math.PI * lead)]
    const ties = []
    let s = floor(53, 305) + front(x, y)
    for (const side of [-1, 1]) {
      const ankle = side === 1 ? right : left
      const hip = [x + side * 10, y],
        knee = [0.88 * ankle[0] + 0.12 * hip[0], ankle[1] - 29]
      ties.push(mixPt(hip, knee, 0.7))
      s +=
        leg(hip, knee, ankle, false, G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0))) +
        hipMark(x + side * 17, y, side)
      const hand = [x + side * 4, y - 36]
      s += arm([x + side * 21, y - 43], [x + side * 32, y - 20], hand, 10) + held(...hand)
    }
    s +=
      rect(ties[0][0] - 10, ties[0][1] - 5, ties[1][0] - ties[0][0] + 20, 10, 3, '#e99348', ink, 1.6) +
      line(pt(ties[0], -6, -1), pt(ties[1], 6, -1), '#ffe1a7', 2.4)
    // Unlike most return phases the second foot also travels right.
    return s + (returning ? arrow(154, 191, 111, 191) : arrow(204, 191, 247, 191))
  }
  function sideBody() {
    return (
      arm([128, 156], [93, 166], [61, 166], 10) +
      G(pos(61, 166) + ' scale(-1 1)', palm(0, 0)) +
      limb([105, 145], [127, 145], 10) +
      path(
        'M124 135 Q127 121 141 127 L169 135 L187 135 L187 170 L169 169 L137 169 Q121 166 122 155 L122 151 Q132 145 124 135Z',
        jersey,
      ) +
      rect(176, 134, 22, 36, 6, shorts) +
      line([175, 136], [175, 167], mint, 2.4) +
      head(102, 145, 0.94, -83, true) +
      arm([133, 133], [155, 143], [147, 168], 10.5) +
      G(pos(147, 168) + ' scale(-1 1)', palm(0, 0))
    )
  }
  function sideLeg() {
    const hip = [185, 139],
      a = 0.032 - 0.51 * t
    const knee = polar(hip, a, 51),
      ankle = polar(hip, a, 100)
    let s = floor(29, 331) + rect(40, 173, 272, 7, 3, mint, steel, 1.5) + sideBody()
    s += leg([185, 160], [224, 164], [255, 164], true, -53) + leg(hip, knee, ankle, false, deg(a) - 90)
    s += oval(187, 136, 8, 4.7, gold, ink, 1.2) + arcArrow([313, 143], [315, 107], [292, 77])
    return G(pos(0, -27), s)
  }
  function shell() {
    // A slightly elevated projection reveals the bend of both knees.
    // The top knee sweeps around the hip-to-heel axis, feet together.
    const hip = [183, 109],
      heel = [262, 119]
    const swing = 36 * Math.cos(0.31 + 2.32 * t)
    const knee = polar(mixPt(hip, heel, 0.5), angle(hip, heel), 0, swing)
    let s =
      oval(173, 167, 145, 10, '#193e3011') +
      path('M48 135 H292 L321 170 H22Z', '#e4eee6', steel, 1.4) +
      G(pos(0, -31), sideBody())
    s +=
      leg([183, 127], [216, 155], [262, 125], true, 32) +
      leg(hip, knee, heel, false, 32) +
      oval(186, 105, 8, 4.8, gold, ink, 1.2)
    return s + arcArrow([276, 101], [282, 66], [237, 49])
  }
  function horizontal() {
    const hip = [121, 117],
      sh = [111, 64],
      hand = [137, 121]
    const ankle = [178 + 44 * t, 140],
      knee = elbow(hip, ankle, 52.4, -1)
    const top = pt(ankle, 12, -33),
      base = pt(ankle, 12, 22)
    let s =
      floor(24, 340) +
      beam([45, 175], [313, 175], 7) +
      stack(57, 31, 144, 20 * t) +
      beam([99, 175], [124, 131], 7) +
      beam([123, 175], [161, 132], 7) +
      beam([90, 48], [104, 122], 12, shorts) +
      beam([109, 131], [153, 131], 10, shorts) +
      beam([160, 163], [315, 163], 6, steel) +
      beam([305, 163], [305, 174], 8) +
      beam(top, base, 8, shorts) +
      beam(pt(base, 0, -26), pt(base, 27, 1), 6) +
      rect(base[0] - 8, base[1] - 4, 43, 10, 3, mint) +
      dot(base[0], base[1] + 1, 3, gold, ink)
    s +=
      leg(hip, pt(knee, -7, -5), pt(ankle, 0, -9), true, -90) +
      shirt(hip, sh) +
      leg(hip, knee, ankle, false, -90)
    s += beam([132, 132], hand, 5) + arm(sh, elbow(sh, hand, 31, 1), hand, 10) + held(...hand)
    return s + arrow(206, 72, 254, 72)
  }
  function drive() {
    // Both the moving seat and the hips are attached to the machine
    // pivot. The belt turns with the seat while the footboard stays put.
    const hinge = [121, 125],
      a = 0.61 * (1 - t)
    const P = (r, v = 0) => polar(hinge, a, r, v)
    const hip = P(61, -19),
      sh = P(0, -19)
    const ankle = [236, 160],
      knee = elbow(hip, ankle, 54.5, -1)
    const grip = P(47, -27),
      hub = P(33, 8)
    let s =
      floor(27, 329) +
      beam([47, 175], [294, 175], 7) +
      beam([67, 175], hinge, 7) +
      beam(hinge, [129, 175], 8) +
      beam(P(-20), P(71), 12, shorts) +
      beam(hinge, hub, 7) +
      dot(...hinge, 8, mint, ink) +
      dot(...hinge, 3.5, gold, ink) +
      rect(210, 168, 64, 9, 3, steel)
    s += leg(hip, pt(knee, -11, -2), pt(ankle, -14, 0), true) + shirt(hip, sh, 25) + leg(hip, knee, ankle)
    s +=
      local(
        P(64, -16),
        a,
        rect(1, -15, 11, 34, 3, steel) + rect(0, -14, 14, 8, 2, shorts) + line([4, 12], [10, 12], mint, 2),
      ) +
      plate(...hub) +
      beam(P(54, -27), grip, 4) +
      arm(sh, elbow(sh, grip, 27, -1), grip, 10) +
      held(...grip)
    return s + arrow(288, 147, 288, 102)
  }
  function kettlebell(handle, a) {
    // The handle is the local pivot. The bell follows the tangent of
    // the hands, so it never floats away from the grip during the swing.
    return local(
      handle,
      a - Math.PI / 2,
      path('M-10 13 L-12 5 Q-13 -2 -6 -2 H6 Q13 -2 12 5 L10 13', 'none', ink, 6) +
        path('M-10 13 L-12 5 Q-13 -2 -6 -2 H6 Q13 -2 12 5 L10 13', 'none', steel, 2.4) +
        path('M-8 10 Q-17 16 -10 29 Q-8 32 -5 32 H5 Q8 32 10 29 Q17 16 8 10 Q0 6 -8 10Z', '#315852') +
        path('M-9 18 Q-8 13 -3 12', 'none', steel, 2.4) +
        dot(0, 21, 4.4, gold, ink),
    )
  }
  function goblet() {
    const ankle = [157, 173],
      shin = 0.07 + 0.52 * t,
      thigh = 0.08 + 1.43 * t,
      lean = 0.04 + 0.46 * t
    const knee = polar(ankle, -Math.PI / 2 + shin, 36)
    const hip = polar(knee, -Math.PI / 2 - thigh, 39)
    const sh = polar(hip, -Math.PI / 2 + lean, 51)
    const handle = pt(sh, 37, -6),
      near = pt(handle, -11, 5),
      far = pt(handle, 11, 5)
    let s = floor(51, 312) + leg(hip, pt(knee, -12, -2), pt(ankle, -15, 0), true)
    s +=
      arm(pt(sh, 8, -1), pt(sh, 27, 19), far, 10, deep) +
      shirt(hip, sh, -deg(lean) * 0.6) +
      leg(hip, knee, ankle)
    s += kettlebell(handle, Math.PI / 2) + arm(sh, pt(sh, 9, 23), near, 11) + held(...near) + held(...far)
    return s + arrow(88, 59, 88, 110)
  }
  function swing() {
    // Extend the hips before the bell floats to chest level. The
    // shoulders stay relaxed and the arms form a long pendulum.
    const hinge = 1 - Math.sin(Math.PI * 0.5 * t)
    const hip = [154 - 30 * hinge, 106 + 11 * hinge],
      ankle = [152, 173]
    const knee = elbow(ankle, hip, 34.1, 1)
    const sh = polar(hip, -Math.PI / 2 + 0.035 + 1.1 * hinge, 50)
    const a = 2.39 - 2.23 * t
    const hand = polar(sh, a, 54),
      e = polar(sh, a + 0.07, 27)
    const rear = polar(hand, a, 0, -5)
    let s = floor(48, 307) + leg(hip, pt(knee, -13, -2), pt(ankle, -16, 0), true)
    s += arm(pt(sh, 7, -3), pt(e, 5, -4), rear, 10, deep) + shirt(hip, sh, -4) + leg(hip, knee, ankle)
    s +=
      kettlebell(hand, a) + held(...rear) + arm(sh, e, polar(hand, a, 0, 4), 11) + held(...polar(hand, a, 0, 4))
    return s + arcArrow([223, 160], [269, 142], [273, 78])
  }
  function lunge() {
    // Retreat on the forefoot while the front shoe stays planted.
    // Fold the rear leg as the pelvis lowers; retrace it to stand up.
    const reach = Math.sin((t * Math.PI) / 2),
      bend = t * t * (3 - 2 * t)
    const hip = [179 - 34 * bend, 101 + 33 * bend],
      front = [183, 173]
    const knee = elbow(hip, front, 36.6, -1)
    const toe = [185 - 92 * reach, 180 - 13 * Math.sin(Math.PI * t)]
    const a = 1.04 * reach,
      ankle = polar(toe, a, -20, -7)
    const backKnee = elbow(hip, ankle, 36.8, -1)
    const sh = polar(hip, -Math.PI / 2 + 0.035 + 0.17 * bend, 51)
    const hand = pt(sh, 25, -3)
    let s = floor(41, 322) + leg(hip, backKnee, ankle, true, deg(a))
    s += shirt(hip, sh, -8) + leg(hip, knee, front) + arm(sh, pt(sh, 4, 24), hand, 11) + held(...hand)
    return s + arrow(117, 125, 68, 125) + arrow(253, 76, 253, 122)
  }
  return {
    hipabduct: machineAbduct,
    cableabduct: cableAbduct,
    bandwalk: lateralSteps,
    sideleg: sideLeg,
    clamshell: shell,
    horizontalpress: horizontal,
    glutedrive: drive,
    kbsquat: goblet,
    kbswing: swing,
    revlunge: lunge,
  }
})()

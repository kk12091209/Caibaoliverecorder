// Common presentation for supported lower-body machines. The load, pad
// contacts and limbs share one set of points, including on the return.
const leggearDraw = (() => {
  const pt = (p, x, y) => [p[0] + x, p[1] + y]
  const polar = (p, a, r, v = 0) => pt(p, r * Math.cos(a) - v * Math.sin(a), r * Math.sin(a) + v * Math.cos(a))
  const angle = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0])
  const deg = (a) => (180 * a) / Math.PI
  const local = (p, a, b) => G(pos(...p) + ' rotate(' + deg(a) + ')', b)
  const ease = (v) => {
    const n = Math.max(0, Math.min(1, v))
    return n * n * (3 - 2 * n)
  }
  const cap = (p) => dot(...p, 7, mint, ink) + dot(...p, 3.2, gold, ink)
  const base = (a, b) => floor(Math.max(14, a - 18), Math.min(346, b + 18)) + beam([a, 175], [b, 175], 7)
  function shirt(hip, sh, neck = 0) {
    const length = Math.hypot(sh[0] - hip[0], sh[1] - hip[1])
    return local(
      hip,
      angle(hip, sh) + Math.PI / 2,
      limb([0, -length + 3], [0, -length - 9], 9) +
        G(
          'scale(1 ' + length / 55 + ')',
          path('M-10 2 Q-10 -18 -14 -40 Q-19 -59 -4 -59 L7 -57 Q19 -55 17 -43 Q12 -29 11 2Z', jersey) +
            line([-11, -5], [10, -5], mint, 2.8) +
            rect(-13, -2, 28, 14, 5, shorts),
        ) +
        head(1, -length - 17, 0.84, neck),
    )
  }
  function leg(hip, knee, ankle, far = false, foot = 0) {
    const c = far ? deep : skin,
      hem = mixPt(hip, knee, 0.43),
      a = angle(hip, knee)
    let s =
      limb(hip, knee, far ? 13 : 16, c) +
      limb(knee, ankle, far ? 10 : 12, c) +
      dot(...knee, 5.35, c) +
      limb(hip, hem, far ? 18 : 21, shorts) +
      local(hem, a, line([0, -9], [0, 9], gold, 2.6))
    if (!far) {
      if (kind === 'standingcalf')
        s += local(mixPt(knee, ankle, 0.4), angle(knee, ankle), oval(0, 2, 9, 3.25, gold))
      else if (kind === 'kickmachine') s += local(hip, a, oval(1, 4, 8, 5, gold, ink, 1))
      else if (kind === 'multiout') s += oval(hip[0] + 6, hip[1], 5, 7, gold, ink, 1.2)
      else {
        const back = kind === 'standingcurl' || kind === 'slide' || kind === 'nordic' || kind === 'multiin'
        s += local(mixPt(hip, knee, 0.7), a, oval(0, back ? 3.2 : -3.2, 7, 3.2, gold))
      }
    }
    return s + (typeof foot === 'string' ? foot : shoe(...ankle, foot))
  }
  function raise() {
    // Keep the ball of the foot on the block while the heel moves above
    // and below it. The carriage and shoulder pads rise with the athlete.
    const a = -0.28 + 0.98 * t
    function foot(x) {
      const R = (u, v) => polar([0, 0], a, u, v)
      const drawing = G(
        pos(x, 163),
        path(
          'M7 0 L0 0 L' +
            R(-20, 0) +
            ' Q' +
            R(-22, -8) +
            ' ' +
            R(-20, -13) +
            ' Q' +
            R(-14, -9) +
            ' ' +
            R(-8, -13) +
            ' Q' +
            R(-4, -7) +
            ' 4 -6 Q9 -5 7 0Z',
          shorts,
        ) +
          line(R(-18, -2), [0, -2], '#fcf9ec', 2.6) +
          line([0, -2], [6, -2], '#fcf9ec', 2.6) +
          line(R(-8, -9), R(-4, -7), gold, 2),
      )
      return { drawing, ankle: polar([x, 163], a, -14, -7) }
    }
    const front = foot(193),
      far = foot(181),
      hip = [181, front.ankle[1] - 57],
      sh = pt(hip, 4, -44)
    const y = sh[1] - 3,
      hand = [216, y + 2]
    let s =
      base(57, 254) +
      stack(80, 29, 146, 16 * t) +
      beam([124, 175], [124, 21], 7) +
      beam([80, 27], [124, 27], 6) +
      rect(176, 164, 34, 11, 2, steel) +
      rect(116, y - 13, 16, 26, 4, steel) +
      beam([124, y], hand, 6) +
      cap([124, y])
    s +=
      leg(hip, pt(mixPt(hip, far.ankle, 0.5), -4, 0), far.ankle, true, far.drawing) +
      shirt(hip, sh, -4) +
      leg(hip, pt(mixPt(hip, front.ankle, 0.5), 3, 0), front.ankle, false, front.drawing)
    s += beam([165, y], [202, y], 7, shorts) + arm(sh, pt(sh, 15, 21), hand, 10) + held(...hand)
    return s + arrow(145, 160, 145, 126)
  }
  function singleLeg() {
    const curl = kind === 'standingcurl'
    const hip = [184, 106],
      sh = [206, 62],
      hand = [248, 69]
    let s =
      base(48, 309) +
      stack(289, 26, 149, 19 * t) +
      beam([246, 174], [246, 45], 7) +
      beam([245, 72], [217, 83], 6) +
      beam([222, 58], [204, 94], 10, shorts) +
      beam([237, 69], [256, 69], 4, steel)
    let knee, ankle, rot, roller
    if (curl) {
      knee = [164, 137]
      const a = 1.73 + 1.68 * t
      ankle = polar(knee, a, 31.5)
      roller = polar(knee, a, 24, 14)
      rot = deg(a) - 100
      s += beam([131, 175], knee, 6) + beam([176, 128], [182, 105], 8, shorts)
    } else {
      const pivot = [161, 78],
        a = 1.81 + 0.53 * t
      const contact = polar(pivot, a, 78)
      rot = 65 + 11 * t
      ankle = polar(contact, (rot * Math.PI) / 180, -5, -11)
      knee = elbow(hip, ankle, 36.7, -1)
      s +=
        beam([93, 175], pivot, 7) +
        beam(pivot, contact, 6, steel) +
        cap(pivot) +
        local(contact, (rot * Math.PI) / 180, rect(-19, -4, 38, 8, 3, shorts))
    }
    s +=
      leg(hip, [201, 139], [195, 173], true) +
      shirt(hip, sh, -13) +
      arm(sh, [224, 85], hand, 10) +
      held(...hand)
    s += leg(hip, knee, ankle, false, rot)
    if (curl) {
      s +=
        beam(knee, roller, 4, steel) +
        cap(knee) +
        dot(...roller, 9, shorts, ink) +
        dot(...roller, 3.7, mint, ink)
      return s + arcArrow([119, 158], [85, 131], [123, 98])
    }
    return s + arrow(103, 153, 65, 130)
  }
  function squat() {
    const belt = kind === 'belt',
      ankle = [169, 166]
    let hip, sh, knee, hand, s
    if (belt) {
      const shin = 0.11 + 0.44 * t,
        thigh = 0.13 + 1.4 * t
      knee = polar(ankle, -Math.PI / 2 + shin, 34)
      hip = polar(knee, -Math.PI / 2 - thigh, 36)
      sh = polar(hip, -Math.PI / 2 + 0.03 + 0.43 * t, 46)
      hand = [220, 76]
      s =
        base(45, 280) +
        stack(69, 24, 151, 15 * (1 - t)) +
        beam([238, 175], [238, 76], 7) +
        beam(hand, [256, 76], 6) +
        rect(114, 174, 98, 6, 2, steel) +
        cap([150, 173])
    } else {
      // A rigid shoulder carriage follows the V machine's arc around
      // the axle. Keep the padded backrest on that same swinging arm.
      const pivot = [64, 108],
        a = -0.57 + 0.48 * t,
        tilt = 0.14 + 0.48 * t
      sh = polar(pivot, a, 112)
      hip = polar(sh, Math.PI / 2 + tilt, 50)
      knee = elbow(hip, ankle, 36.3, -1)
      hand = polar(sh, tilt, 28, -6)
      s =
        base(35, 263) +
        beam([65, 175], pivot, 9) +
        beam([105, 174], pivot, 6) +
        rect(131, 174, 87, 6, 3, steel) +
        beam(pivot, sh, 9) +
        cap(pivot) +
        beam(polar(hip, tilt, -17, 4), polar(sh, tilt, -17, -7), 11, shorts) +
        beam(polar(sh, tilt, -17, -7), hand, 6) +
        plate(...polar(pivot, a, 45))
    }
    s += leg(hip, pt(knee, -11, -2), pt(ankle, -12, 0), true) + shirt(hip, sh, -10) + leg(hip, knee, ankle)
    if (belt) {
      const buckle = pt(hip, 11, -2)
      s +=
        line(buckle, [150, 173], ink, 4) +
        line(buckle, [150, 173], mint, 1.7, 'stroke-dasharray="3 4"') +
        local(hip, 0.05 + 0.42 * t, rect(-15, -9, 30, 12, 3, '#41635e') + rect(7, -8, 8, 10, 2, gold)) +
        arm(sh, elbow(sh, hand, 30, 1), hand, 10) +
        held(...hand)
    } else {
      const tilt = 0.14 + 0.48 * t
      s +=
        beam(polar(sh, tilt, -14, -3), polar(sh, tilt, 12, -3), 7, shorts) +
        arm(sh, polar(sh, tilt, 17, 19), hand, 10) +
        held(...hand)
    }
    return s + (belt ? arrow(271, 72, 271, 119) : arcArrow([222, 36], [245, 58], [239, 97]))
  }
  function fourWay() {
    const out = kind === 'multiout',
      anchor = [213, 101]
    const a = 1.47 - 0.71 * (out ? t : 1 - t)
    const knee = polar(anchor, a, 34),
      ankle = polar(anchor, a + 0.02, 63)
    // Mount the roller on the opposite face of the working thigh when
    // switching between pushing out and sweeping in toward the midline.
    const pad = polar(anchor, a, 24, out ? -16 : 16)
    const hand = [135, 67]
    let s =
      base(60, 289) +
      stack(85, 31, 144, 17 * t) +
      beam([116, 174], [116, 43], 7) +
      beam([116, 67], hand, 6) +
      beam([116, 103], anchor, 7) +
      rect(151, 172, 106, 8, 3, steel) +
      dot(...anchor, 21, mint, ink) +
      dot(...anchor, 15, steel, ink)
    s +=
      leg([190, 102], [185, 133], [183, 164], true, G(pos(183, 164) + ' scale(-1 1)', shoe(0, 0))) +
      limb([202, 42], [202, 58], 10) +
      path(
        'M187 52 Q174 54 181 69 L185 92 L185 104 H219 V92 L223 69 Q229 54 217 52 L210 50 Q202 59 194 50Z',
        jersey,
      ) +
      rect(184, 96, 36, 12, 4, shorts) +
      line([185, 95], [219, 95], mint, 2.5) +
      head(202, 33, 0.83, 0, true)
    s +=
      arm([182, 59], [160, 69], hand, 10) +
      held(...hand) +
      arm([223, 59], [242, 77], [225, 91], 10) +
      held(225, 91)
    s +=
      beam(anchor, pad, 5, steel) +
      leg(anchor, knee, ankle) +
      dot(...pad, 9.5, shorts, ink) +
      dot(...pad, 4, mint, ink)
    return (
      s + (out ? arcArrow([249, 182], [290, 174], [298, 123]) : arcArrow([298, 123], [290, 174], [249, 182]))
    )
  }
  function rotary() {
    const axis = [188, 93]
    // Overhead projection: the seat, thighs, knee pads and pelvis stay
    // still. The handle frame and shoulders rotate as a single unit.
    let s =
      oval(183, 112, 128, 71, '#193e3011') +
      rect(44, 62, 38, 104, 9, mint) +
      rect(50, 70, 26, 87, 5, steel) +
      beam([82, 99], axis, 10) +
      dot(...axis, 53, mint, ink) +
      dot(...axis, 45, '#e3eee7', steel) +
      rect(148, 76, 80, 67, 9, shorts)
    for (const side of [-1, 1]) {
      const x = 188 + side * 27
      s +=
        rect(x - 9, 148, 18, 44, 7, shorts) +
        line([x - 7, 166], [x + 7, 166], gold, 3) +
        limb([188 + side * 13, 112], [x, 148], 20, shorts) +
        dot(x, 150, 10, skin, ink) +
        rect(x - 12, 127, 24, 11, 4, steel) +
        rect(188 + side * 44 - 6, 117, 12, 32, 5, shorts)
    }
    let upper = rect(-33, -13, 66, 39, 16, jersey) + beam([-19, 30], [19, 30], 11, shorts)
    for (const side of [-1, 1]) {
      const grip = [side * 52, 34]
      upper +=
        oval(side * 23, 18, 6, 10, gold, ink) +
        beam([side * 18, 31], grip, 5) +
        arm([side * 29, 1], [side * 56, 5], grip, 12) +
        held(...grip)
    }
    s += local(axis, -0.54 + 1.08 * t, upper + crown(0, -4))
    return s + arcArrow([119, 46], [188, -7], [257, 46])
  }
  function stepUp() {
    // On descent the trailing shoe clears the edge before landing. Only
    // then does the stepping foot come off the box to finish the rep.
    const u = returning ? Math.max(0, (t - 0.32) / 0.68) : t
    const down = returning ? 1 - ease(t / 0.32) : 0
    const hip = [145 + 64 * u, 101 - 45 * u],
      sh = polar(hip, -Math.PI / 2 + 0.04 + 0.18 * (1 - u), 49)
    const toe = [
      204 - 52 * ease(down / 0.75),
      132 - 13 * Math.sin(Math.PI * down) + 41 * ease((down - 0.57) / 0.43),
    ]
    const trailing = [133 + 88 * ease((u - 0.1) / 0.84), 173 - 41 * ease(u / 0.4) - 17 * Math.sin(Math.PI * u)]
    const knee = elbow(hip, toe, 38.2, -1),
      other = elbow(hip, trailing, 38.2, -1)
    const hand = pt(sh, 25, -3)
    let s =
      floor(27, 335) +
      rect(174, 141, 106, 39, 3, '#b7d0c7') +
      rect(171, 140, 112, 7, 3, shorts) +
      rect(215, 155, 25, 8, 4, steel) +
      line([182, 147], [182, 173], mint, 3)
    s +=
      leg(hip, other, trailing, true) +
      shirt(hip, sh, -9) +
      leg(hip, knee, toe) +
      arm(sh, pt(sh, 4, 23), hand, 11) +
      held(...hand)
    return G('translate(180 181) scale(.79) translate(-180 -181)', s + arrow(274, 105, 274, 46))
  }
  function slider() {
    const sh = [87, 149],
      hip = [154 + 6 * t, 117 + 24 * t]
    const front = [208 + 50 * t, 164],
      back = pt(front, -12, -2)
    const knee = elbow(hip, front, 50.7, -1)
    let s = floor(17, 341) + rect(24, 172, 302, 7, 3, mint, steel, 1.5)
    for (const p of [back, front])
      s +=
        oval(p[0], p[1] + 7, 16, 3.5, shorts, ink) + line([p[0] - 9, p[1] + 7], [p[0] + 9, p[1] + 7], gold, 1.8)
    s +=
      leg(hip, pt(knee, -11, -3), back, true, -70) +
      shirt(hip, sh, 26 - 17 * t) +
      leg(hip, knee, front, false, -70) +
      arm(sh, [111, 165], [142, 167], 10) +
      palm(142, 167)
    return G(pos(0, -34), s + arrow(222, 94, 274, 94))
  }
  function nordic() {
    // From the strapped ankle the shank stays fixed. Shoulder and hip
    // rotate together around the knees. Both palms finish on the mat.
    const knee = [140, 154],
      ankle = [88, 154],
      a = -Math.PI / 2 + 1.28 * t
    const hip = polar(knee, a, 44),
      sh = polar(knee, a, 99)
    const reach = ease((t - 0.4) / 0.6)
    const hand = pt(sh, 30, 13 + 24.5 * reach)
    const far = pt(hand, 11, 0)
    let s =
      base(43, 173) +
      rect(169, 168, 153, 12, 4, mint) +
      rect(53, 163, 113, 10, 4, shorts) +
      beam([70, 173], [70, 135], 6) +
      beam([70, 138], [96, 138], 5)
    s +=
      leg(hip, pt(knee, -10, 0), pt(ankle, -13, 0), true, 134) +
      arm(pt(sh, 7, -3), elbow(pt(sh, 7, -3), far, 30, 1), far, 10, deep) +
      palm(...far)
    s +=
      shirt(hip, sh, -5) +
      leg(hip, knee, ankle, false, 134) +
      dot(96, 138, 10, shorts, ink) +
      dot(96, 138, 4, mint, ink)
    s += arm(sh, elbow(sh, hand, 29, 1), hand, 11) + palm(...hand)
    return s + arcArrow([201, 18], [283, 35], [304, 104])
  }
  return {
    standingcalf: raise,
    kickmachine: singleLeg,
    standingcurl: singleLeg,
    vsquat: squat,
    belt: squat,
    multiout: fourWay,
    multiin: fourWay,
    rotary,
    box: stepUp,
    slide: slider,
    nordic,
  }
})()

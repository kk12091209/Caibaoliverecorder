// Side views. The four cyclical drills share an optional clock in revolutions.
// The rower uses the usual catch / finish / recovery stroke t instead.
const cardioDraw = (() => {
  const turn = 2 * Math.PI
  const running = typeof cardioPhase === 'number' && Number.isFinite(cardioPhase)
  const rev = running ? cardioPhase : returning ? 1 - t / 2 : t / 2
  const unit = (x) => x - Math.floor(x)
  const ease = (x) => {
    x = Math.min(1, Math.max(0, x))
    return x * x * (3 - 2 * x)
  }
  const plus = (p, x, y) => [p[0] + x, p[1] + y]
  const polar = (p, a, n) => plus(p, Math.cos(a) * n, Math.sin(a) * n)
  const bearing = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0])
  const local = (p, r, s, k = 1) => G(pos(...p) + ' rotate(' + (r * 360) / turn + ') scale(' + k + ')', s)
  const charcoal = '#345855',
    face = '#e3ede7'
  function display(p, angle = -0.24, k = 1) {
    return local(
      p,
      angle,
      rect(-12, -13, 24, 26, 4, charcoal) +
        rect(-9, -10, 18, 13, 2, face, ink, 1.2) +
        path('M-6 -3H-3L-1 -7L2 0L4 -4H6', 'none', jersey, 1.6) +
        dot(-5, 8, 1.8, mint) +
        dot(1, 8, 1.8, gold) +
        dot(6, 8, 1.8, mint),
      k,
    )
  }
  // Forward pedalling never reverses on the third teaching card.
  function cue(p, mid, end) {
    if (!arrows) return ''
    return (
      path('M' + p + ' Q' + mid + ' ' + end, 'none', orange, 3.1) +
      local(end, bearing(mid, end), path('M-8 -5 L1 0 L-8 5', 'none', orange, 3.1))
    )
  }
  function flywheel(p, r, a, spokes = 6) {
    let s = dot(...p, r, mint, ink) + dot(...p, r - 4, charcoal, ink)
    for (let i = 0; i < spokes; i++) {
      const b = (i * turn) / spokes + a
      s += line(polar(p, b, 6), polar(p, b + 0.15, r - 7), steel, 2.5)
    }
    return s + dot(...p, 6, steel, ink) + dot(...p, 2.8, gold)
  }
  function athlete(hip, sh, k = 1, angle = 0) {
    const lean = bearing(hip, sh) + turn / 4
    const length = Math.hypot(sh[0] - hip[0], sh[1] - hip[1]) / k
    return local(
      hip,
      lean,
      limb([0, -length + 2], [0, -length - 11], 9) +
        G(
          'scale(1 ' + length / 55 + ')',
          path('M-11 3 Q-9 -18 -14 -40 Q-18 -57 -5 -59 L7 -57 Q21 -52 16 -40 L11 -3 L12 3Z', jersey) +
            path('M-11 -42 Q-8 -25 -7 -11', 'none', '#5d9f88', 2) +
            line([-11, -5], [10, -5], mint, 2.7) +
            rect(-13, -2, 27, 13, 5, shorts),
        ) +
        head(1, -length - 18, 0.85, ((angle - lean) * 360) / turn),
      k,
    )
  }
  function stride(hip, ankle, length, far, k, angle = 0) {
    const knee = elbow(hip, ankle, length, -1)
    const c = far ? deep : skin
    const hem = mixPt(hip, knee, 0.41)
    return (
      limb(hip, knee, k * (far ? 13 : 15), c) +
      limb(knee, ankle, k * (far ? 10 : 12), c) +
      dot(...knee, 4.9 * k, c) +
      limb(hip, hem, (far ? 18 : 20) * k, shorts) +
      local(hem, bearing(hip, knee), line([0, -9], [0, 9], gold, 2.6), k) +
      local(ankle, angle, shoe(0, 0), k)
    )
  }
  function grasp(sh, wrist, length, far, k) {
    return (
      arm(sh, elbow(sh, wrist, length, 1), wrist, (far ? 9 : 10.4) * k, far ? deep : skin) +
      local(wrist, 0, held(0, 0), k)
    )
  }
  function treadmill() {
    const effort = running ? ease(cardioPhase / 0.26) * ease((3 - cardioPhase) / 0.26) : t
    const beginning = running ? cardioPhase < 1.5 : !returning
    const hip = [158, 90 + 1.5 * Math.cos(2 * turn * rev) * effort]
    const sh = plus(hip, 5 + effort, -43)
    let s =
      floor(26, 333) +
      beam([59, 176], [277, 176], 5, steel) +
      beam([246, 163], [264, 68], 8) +
      beam([272, 162], [260, 87], 6, steel) +
      beam([263, 84], [228, 75], 7) +
      beam([228, 75], [203, 72], 6, charcoal) +
      display([256, 54], -0.29, 1.13) +
      rect(45, 155, 242, 19, 8, steel) +
      rect(51, 157, 217, 11, 4, charcoal) +
      line([55, 155], [244, 155], mint, 3.2)
    // The rearward belt travel exactly matches the planted shoe velocity.
    for (let i = 0; i < 9; i++) {
      const x = 57 + 20.8 * (i + 1 - unit(4 * rev))
      s += line([x, 162], [x + 6, 162], steel, 1.8)
    }
    s +=
      line([54, 167], [261, 167], mint, 3.2) +
      path('M235 160L249 146Q256 141 279 145Q292 148 294 163L287 171H235Z', mint) +
      dot(54, 164, 5, ink) +
      dot(54, 164, 2.5, gold) +
      line([255, 153], [274, 153], steel, 2.2)
    function gait(far) {
      const shift = far ? 0.5 : 0
      const q = unit(rev + 0.5 + shift)
      const swing = ease((q - 0.6) / 0.4)
      const x = 182.5 - q * 83.2 + 83.2 * swing
      const pitch =
        -0.15 * (1 - ease(q / 0.1)) + 0.56 * ease((q - 0.46) / 0.18) - 0.71 * ease((q - 0.67) / 0.31)
      const clearance = q < 0.6 ? 0 : 8 * Math.sin((Math.PI * (q - 0.6)) / 0.4)
      const bottom = (7 * Math.cos(pitch) + (pitch > 0 ? 20 : -6) * Math.sin(pitch)) * 0.85
      const atRest = [far ? 150 : 165, 155 + (beginning ? (far ? -6 : 6) : 0)]
      const ankle = mixPt(atRest, [x, 161 - clearance - bottom], effort)
      const anchor = plus(hip, far ? -2 : 0, far ? -2 : 0)
      const armAngle = turn / 4 + 0.1 + 0.69 * Math.cos(turn * (q - 0.03))
      const shoulder = far ? plus(sh, 6, -2) : sh
      const elbowPt = polar(shoulder, armAngle, 22)
      const fist = polar(elbowPt, armAngle - 1.11, 21)
      const support = far ? [206, 73] : [203, 82]
      const wrist = mixPt(support, fist, effort)
      const e = mixPt(elbow(shoulder, support, 28, 1), elbowPt, effort)
      return {
        legs: stride(anchor, ankle, 35.7, far, 0.85, pitch * effort),
        arms: arm(shoulder, e, wrist, far ? 7.8 : 9, far ? deep : skin) + local(wrist, 0, held(0, 0), 0.85),
      }
    }
    const far = gait(true),
      near = gait(false)
    s +=
      far.legs +
      far.arms +
      athlete(hip, sh, 0.88) +
      near.legs +
      beam([264, 84], [201, 82], 5) +
      line([222, 83], [200, 82], charcoal, 7) +
      path('M253 84Q224 105 ' + plus(hip, 8, -4), 'none', '#b85a32', 1.8) +
      dot(...plus(hip, 8, -4), 3.5, '#e5663c', ink) +
      dot(253, 84, 4, '#e5663c', ink) +
      near.arms
    if (effort > 0.35) s += cue([101, 128], [121, 123], [140, 126])
    else if (beginning) s += cue([205, 111], [192, 120], [178, 144])
    else s += cue([297, 77], [284, 82], [267, 82])
    return s
  }
  function bike() {
    const hip = [145, 93],
      sh = [164, 51],
      hub = [171, 146]
    const a = -0.29 * turn + rev * turn
    const pedal = (far) => polar(hub, a + (far ? Math.PI : 0), 16)
    function feet(far) {
      const p = pedal(far)
      const ankle = plus(p, -7, -9)
      return (
        beam(hub, p, 3.4, steel) +
        rect(p[0] - 10, p[1] - 3, 21, 6, 2, charcoal) +
        stride(hip, ankle, 32.45, far, 0.85) +
        line(plus(p, 2, -3), plus(p, 0, -10), mint, 2.8)
      )
    }
    const bar = [206, 69]
    const frame =
      beam([111, 175], [239, 175], 7) +
      rect(99, 173, 30, 8, 3, charcoal) +
      rect(223, 173, 28, 8, 3, charcoal) +
      beam([123, 173], [176, 143], 7) +
      beam([145, 102], [167, 156], 7) +
      beam([164, 147], [222, 146], 8) +
      beam([222, 171], [224, 63], 7) +
      beam([224, 82], [196, 73], 4) +
      beam([197, 73], [215, 56], 5, charcoal) +
      display([231, 47], -0.22, 0.92) +
      dot(150, 114, 3.6, gold, ink) +
      path('M128 101 Q132 96 151 99L166 102 Q170 108 158 109H133Q125 109 128 101Z', charcoal)
    return (
      floor(73, 284) +
      frame +
      grasp(plus(sh, 5, -3), [211, 63], 23.8, true, 0.86) +
      path('M148 142Q148 128 171 126L212 121L224 166H167Q146 164 148 142Z', mint) +
      flywheel([215, 143], 26, a * 1.5) +
      feet(true) +
      dot(...hub, 14, steel, ink) +
      dot(...hub, 7, mint, ink) +
      athlete(hip, sh, 0.89, 0.09) +
      feet(false) +
      dot(...hub, 3.2, gold, ink) +
      grasp(sh, bar, 24.6, false, 0.86) +
      (running || !returning
        ? cue([245, 123], [258, 141], [247, 161])
        : cue([119, 163], [112, 145], [119, 130]))
    )
  }
  function elliptical() {
    const axle = [83, 142],
      pivot = [207, 96]
    const hip = [156, 85 + 1.1 * Math.sin(2 * turn * rev)],
      sh = plus(hip, 10, -39)
    const a = turn * (0.395 + rev)
    // Solve the crank, pedal link and arm pivot as a four-bar mechanism.
    // The shoe rests on that link. The hand swings against the same-side leg.
    function side(far) {
      const pin = polar(axle, a + (far ? Math.PI : 0), 18)
      const d = Math.hypot(pin[0] - pivot[0], pin[1] - pivot[1])
      const r = 124,
        lever = 61
      const bend = Math.acos((d * d + r * r - lever * lever) / (2 * d * r))
      const joint = polar(pin, bearing(pin, pivot) + bend, r)
      const rod = bearing(pin, joint)
      const pedal = mixPt(pin, joint, 0.62)
      const ankle = polar(polar(pedal, rod, -7), rod - turn / 4, 11.2)
      const grip = mixPt(pivot, joint, -0.74),
        hand = plus(grip, -5, -1)
      const top = mixPt(pivot, joint, -0.96)
      const shoulder = far ? plus(sh, 4, -2) : sh
      const pole =
        beam(joint, top, 4.2, far ? steel : mint) +
        beam(mixPt(pivot, joint, -0.54), plus(top, -5, 0), 5.4, charcoal) +
        dot(...pivot, 4.5, gold, ink)
      return (
        beam(axle, pin, 4, steel) +
        dot(...pin, 3.6, gold, ink) +
        beam(pin, joint, 4.5, far ? steel : mint) +
        local(pedal, rod, rect(-18, -6, 36, 5, 2, charcoal)) +
        dot(...joint, 3.2, steel, ink) +
        stride(hip, ankle, 32.2, far, 0.8, rod) +
        pole +
        grasp(shoulder, hand, 27.5, far, 0.82)
      )
    }
    let s =
      floor(26, 327) +
      beam([57, 175], [271, 175], 6) +
      rect(47, 173, 25, 8, 3, charcoal) +
      rect(260, 173, 24, 8, 3, charcoal) +
      beam([105, 171], axle, 8) +
      beam([247, 173], [237, 53], 7) +
      beam([264, 174], [240, 124], 6, steel) +
      beam([241, 92], pivot, 6) +
      display([241, 39], -0.27, 0.94) +
      flywheel(axle, 29, a)
    s += side(true) + athlete(hip, sh, 0.8) + side(false)
    return (
      s +
      (running || !returning
        ? cue([112, 127], [123, 114], [140, 111])
        : cue([141, 111], [119, 111], [112, 126]))
    )
  }
  function stairs() {
    const width = 30,
      rise = 13.5
    const stage = 0.5 + (running ? rev : returning ? 0.9 - 0.49 * t : 0.41 * t)
    const left = 82,
      right = 233
    const hip = [166, 85 + 1.5 * Math.cos(2 * turn * stage)],
      sh = plus(hip, 9, -38)
    // An endless staircase. Each tread translates one pitch per half-turn.
    // Both feet follow a tread precisely until lift-off, then clear its riser.
    let s =
      floor(43, 317) +
      beam([76, 175], [275, 175], 7) +
      path('M72 174L79 167L230 99L250 99L272 174Z', mint) +
      path('M181 167L244 136L252 166Z', steel) +
      line([207, 165], [236, 151], mint, 2) +
      beam([243, 173], [244, 47], 7) +
      beam([244, 125], [270, 174], 6, steel) +
      beam([244, 68], [207, 65], 5) +
      beam([207, 65], [120, 111], 4, steel) +
      beam([120, 111], [112, 162], 4, steel) +
      display([245, 33], -0.26, 0.95) +
      path('M70 174L237 102L248 110L91 179H70Z', mint, ink, 1.8)
    for (let idx = -5; idx < 4; idx++) {
      const level = idx - unit(2 * stage)
      const x0 = 172 + width * level,
        y = 129 - rise * level
      const x1 = Math.max(left, x0),
        x2 = Math.min(right, x0 + width)
      if (x2 - x1 < 0.5 || y > 174) continue
      const bottom = Math.min(175, y + rise)
      s += path(
        'M' + x1 + ' ' + y + ' H' + x2 + ' V' + bottom + ' L' + x1 + ' ' + bottom + 'Z',
        steel,
        ink,
        1.4,
      )
      s += line([x1, y], [x2, y], charcoal, 3.3)
      if (x2 - x1 > 7) s += line([x1 + 2, y], [x1 + 4.5, y], gold, 2.6)
    }
    s +=
      path('M76 177L237 114L243 120L106 178H76Z', mint, ink, 1.8) +
      line([95, 174], [236, 118], steel, 2.6) +
      dot(92, 174, 3.3, gold, ink)
    const step = (far) => {
      const q = unit(stage + (far ? 0.5 : 0))
      const travel = ease((q - 0.64) / 0.35),
        lift = ease((q - 0.54) / 0.29)
      const toe = 2 * (travel - q)
      const height =
        129 + rise * 2 * (q - lift) - (q > 0.55 ? 4 * Math.sin(((q - 0.55) * Math.PI) / 0.45) : 0)
      const ankle = [182 + width * toe, height - 6]
      return stride(hip, ankle, 30.6, far, 0.76)
    }
    s +=
      step(true) +
      grasp(plus(sh, 3, -3), [209, 65], 20.9, true, 0.78) +
      athlete(hip, sh, 0.78, 0.09) +
      step(false) +
      beam([245, 75], [211, 73], 5) +
      beam([210, 73], [190, 83], 5, charcoal) +
      grasp(sh, [204, 76], 22, false, 0.78)
    return s + cue([123, 133], [138, 119], [151, 115])
  }
  function erg() {
    // Legs first, then hip swing and arm draw. Running t backwards sends
    // the handle ahead of the knees before the seat starts travelling in.
    const drive = ease(t / 0.73),
      swing = ease((t - 0.41) / 0.47),
      pull = ease((t - 0.67) / 0.33)
    const hip = [174 - 52 * drive, 122],
      sh = polar(hip, -turn / 4 + 0.3 - 0.52 * swing, 54)
    const ankle = [210, 135]
    const wrist = plus(sh, 56 - 33 * pull, 12 + 16 * pull)
    const seat = hip[0]
    let s =
      floor(12, 346) +
      beam([44, 174], [44, 148], 7) +
      beam([277, 151], [277, 175], 8) +
      rect(24, 173, 40, 8, 3, charcoal) +
      rect(257, 173, 46, 8, 3, charcoal) +
      beam([31, 147], [248, 147], 6) +
      beam([247, 147], [287, 118], 9) +
      beam([251, 149], [279, 173], 6) +
      beam([289, 126], [271, 55], 5) +
      display([269, 43], -0.21, 0.9) +
      flywheel([287, 123], 34, turn * t * 1.4, 12) +
      beam([282, 93], [257, 91], 8, steel) +
      dot(258, 91, 4, ink) +
      dot(seat - 10, 140, 4.3, steel, ink) +
      dot(seat + 10, 140, 4.3, steel, ink) +
      rect(seat - 17, 132, 35, 7, 3, charcoal) +
      beam([213, 145], [230, 110], 6, charcoal) +
      stride(plus(hip, -4, -3), plus(ankle, -4, -3), 45, true, 0.92, -1.11) +
      athlete(hip, sh, 0.97, 0.015) +
      stride(hip, ankle, 45, false, 0.95, -1.11) +
      line([209, 123], [223, 129], mint, 3.7) +
      line([258, 91], wrist, charcoal, 2.6) +
      beam(plus(wrist, -6, 4), plus(wrist, 6, -4), 4, charcoal) +
      grasp(sh, wrist, 28.7, false, 0.99)
    return s + arrow(168, 162, 119, 162) + arrow(247, 19, 210, 19)
  }
  return { treadwalk: treadmill, cycle: bike, elliptical, stairs, erg }
})()

// Free apparatus, moving loads and cyclic training. The figure is built from
// joint positions, so straps, pedals, grips and contact points follow the movement.
const functionalDraw = (() => {
  const pi = Math.PI,
    turn = 2 * pi,
    { cos, sin } = Math
  const cyclic = Number.isFinite(cardioPhase)
  const rev = cyclic ? cardioPhase : returning ? 1 - t / 2 : t / 2
  const frac = (x) => x - Math.floor(x)
  function smooth(x) {
    const s = Math.max(0, Math.min(1, x))
    return s * s * (3 - 2 * s)
  }
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const ray = (p, a, r) => at(p, cos(a) * r, sin(a) * r)
  const angle = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0])
  const local = (p, a, s, k = 1) => G(pos(...p) + ' rotate(' + (a * 180) / pi + ') scale(' + k + ')', s)
  const foam = '#e6efe8',
    graphite = '#335756'
  const joint = (p) => dot(...p, 4.3, gold, ink)
  function cue(p, c, q) {
    if (!arrows) return ''
    return (
      path('M' + p + ' Q' + c + ' ' + q, 'none', orange, 3.05) +
      local(q, angle(c, q), path('M-8 -5L1 0L-8 5', 'none', orange, 3.05))
    )
  }
  function body(hip, sh, k = 1, look = 0) {
    const a = angle(hip, sh) + pi / 2,
      height = Math.hypot(sh[0] - hip[0], sh[1] - hip[1]) / k
    let highlight = ''
    if (kind === 'bosu') highlight = path('M7 -35Q13 -35 14 -30L11 -9L5 -9Z', gold, ink, 1.3)
    if (kind === 'rings') highlight = path('M-13 -43L1 -40Q-1 -22 -9 -13Z', gold, ink, 1.3)
    return local(
      hip,
      a,
      limb([0, -height + 4], [0, -height - 11], 9) +
        G(
          'scale(1 ' + height / 55 + ')',
          path('M-11 3 Q-9 -17 -14 -41Q-19 -57 -5 -59L7 -57Q21 -53 16 -40L11 -3L12 4Z', jersey) +
            path('M-11 -41Q-8 -29 -8 -13', 'none', '#609f8a', 2) +
            highlight +
            line([-11, -5], [10, -5], mint, 2.7) +
            rect(-13, -2, 27, 13, 5, shorts),
        ) +
        head(1, -height - 18, 0.85, ((look - a) * 180) / pi),
      k,
    )
  }
  function thigh(p, q, far, k) {
    const end = mixPt(p, q, 0.43)
    let s =
      limb(p, q, (far ? 13 : 15) * k, far ? deep : skin) +
      limb(p, end, (far ? 18 : 20) * k, shorts) +
      local(end, angle(p, q), line([0, -9], [0, 9], gold, 2.7), k)
    if (!far && (kind === 'sled' || kind === 'sandbag'))
      s += local(mixPt(p, q, 0.72), angle(p, q), oval(0, -3.4, 7.2, 3.2, gold), k)
    return s
  }
  function leg(p, q, r, far = false, k = 1, pitch = 0) {
    const hue = far ? deep : skin
    return (
      limb(q, r, (far ? 10 : 12) * k, hue) +
      thigh(p, q, far, k) +
      dot(...q, 5 * k, hue) +
      local(r, pitch, shoe(0, 0), k)
    )
  }
  function hand(p, q, r, far = false, k = 1) {
    return arm(p, q, r, (far ? 9 : 10.4) * k, far ? deep : skin) + local(r, 0, held(0, 0), k)
  }
  const grip = (p, r, l, far, k, sign = 1) => hand(p, elbow(p, r, l, sign), r, far, k)
  function rotor(p, r, a, n = 6) {
    let s = dot(...p, r, mint, ink) + dot(...p, r - 4, graphite, ink)
    for (let i = 0; i < n; i++) {
      const b = (turn * i) / n + a
      s += line(ray(p, b, 6), ray(p, b + 0.15, r - 7), steel, n > 8 ? 3 : 2.6)
    }
    return s + dot(...p, 7, steel, ink) + joint(p)
  }
  function screen(p, k = 1) {
    return local(
      p,
      -0.22,
      rect(-13, -14, 26, 28, 4, graphite) +
        rect(-10, -10, 20, 13, 2, foam, ink, 1.2) +
        path('M-7 -4H-3L-1 -8L2 0L4 -5H7', 'none', jersey, 1.6) +
        dot(-5, 8, 2, gold) +
        dot(3, 8, 2, mint),
      k,
    )
  }
  function ropes() {
    const hip = [81, 108],
      sh = [99, 59]
    function wave(far) {
      const side = far ? -1 : 1,
        base = far ? 81 : 86
      const armSh = far ? at(sh, 5, -2) : sh
      const y = base - 15 * side * cos(turn * rev)
      const reach = Math.sqrt(57.1 ** 2 - (y - armSh[1]) ** 2)
      const x = armSh[0] + Math.min(45 + 3 * sin(turn * rev) * side, reach)
      const wrist = [x, y]
      // The two waves travel away from the grips. At the fixed eye the
      // amplitude vanishes, independent of the current phase.
      let d = 'M' + wrist
      for (let i = 1; i <= 36; i++) {
        const u = i / 36
        const y =
          base + (159 - base) * (1 - (1 - u) ** 3) - 15 * side * (1 - u * u) * cos(turn * (rev - 2.23 * u))
        d += ' L' + (x + (306 - x) * u).toFixed(1) + ' ' + y.toFixed(1)
      }
      return (
        path(d, 'none', ink, 6.8) +
        path(d, 'none', far ? steel : graphite, 3.6) +
        line(at(wrist, -5, -2), at(wrist, 11, 4), ink, 8) +
        line(at(wrist, 6, 2), at(wrist, 11, 4), gold, 3.6) +
        grip(armSh, wrist, 28.8, far, 0.93)
      )
    }
    const foot = [76, 173],
      rear = [95, 170]
    const up = cos(turn * rev) > 0
    return (
      floor(29, 334) +
      rect(301, 166, 24, 14, 3, graphite) +
      beam([312, 168], [312, 147], 6) +
      dot(306, 159, 7, steel, ink) +
      leg(hip, elbow(hip, rear, 34, -1), rear, true, 0.93) +
      wave(true) +
      body(hip, sh, 0.94, 0.12) +
      leg(hip, elbow(hip, foot, 34, -1), foot, false, 0.93) +
      wave(false) +
      dot(...sh, 5.5, gold, ink) +
      joint([306, 159]) +
      cue([182, up ? 39 : 81], [189, 61], [182, up ? 81 : 39]) +
      cue([200, up ? 81 : 39], [207, 61], [200, up ? 39 : 81])
    )
  }
  function medicine() {
    const rot = cyclic ? sin(cardioPhase * pi * 0.5) : returning ? 2 * t - 1 : t
    const yaw = rot * 0.94,
      x = 180 + sin(yaw) * 6,
      ball = [180 + 64 * sin(yaw), 103 + 8 * Math.abs(rot)]
    const sh = (side) => [x + 23 * side * cos(yaw), 82 + 6 * side * sin(yaw)]
    const L = sh(-1),
      R = sh(1)
    let s = floor(62, 298) + rect(82, 173, 196, 7, 3, mint, steel, 1.5)
    s +=
      limb([x, 68], [180, 106], 11) +
      path('M159 150 Q164 123 ' + L + ' Q' + x + ' 68 ' + R + ' Q196 117 201 150Z', jersey) +
      path('M163 115L174 124L172 141L161 142Z', gold, ink, 1.4) +
      path('M197 115L186 124L188 141L199 142Z', gold, ink, 1.4) +
      rect(154, 140, 52, 26, 9, shorts) +
      line([159, 138], [201, 138], mint, 3) +
      G(pos(x, 58) + ' scale(' + (yaw < 0 ? -1 : 1) + ' 1)', head(0, 0, 1.04, 0, Math.abs(yaw) < 0.52))
    for (const side of [-1, 1]) {
      const hip = [180 + side * 15, 154],
        knee = [180 + side * 37, 128],
        ankle = [180 + side * 40, 166]
      s +=
        thigh(hip, knee, false, 1) +
        limb(knee, ankle, 13) +
        dot(...knee, 5.8, skin) +
        G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0))
    }
    for (const side of [-1, 1]) {
      const wrist = at(ball, side * 17, 2)
      const shoulder = sh(side)
      const e = at(mixPt(shoulder, wrist, 0.55), 12 * side, 14)
      s += arm(shoulder, e, wrist, 11)
    }
    s += local(
      ball,
      yaw,
      dot(0, 0, 18.8, graphite, ink) +
        path('M-12 -14Q3 -4 12 14M-12 14Q5 8 12 -14', 'none', mint, 2.8) +
        path('M-17 -7Q-13 -2 -16 8M15 -9Q13 -3 17 3', 'none', gold, 3.3),
    )
    for (const side of [-1, 1]) s += held(...at(ball, side * 17, 3))
    const sign = returning ? -1 : 1
    return s + cue([180 - sign * 43, 32], [180, 1], [180 + sign * 43, 32])
  }
  function sandbag() {
    const foot = [168, 173],
      knee = ray(foot, -pi / 2 + 0.08 + 0.47 * t, 36)
    const hip = ray(knee, -pi / 2 - 0.13 - 1.26 * t, 38),
      sh = ray(hip, -pi / 2 + 0.08 + 0.41 * t, 51)
    const bag = at(sh, 28, 19),
      near = at(bag, 7, 10),
      far = at(bag, 24, 3)
    const pack =
      rect(-27, -16, 54, 32, 11, graphite) +
      oval(18, 0, 9, 15, steel, ink) +
      rect(-17, -16, 6, 32, 2, shorts, ink, 1.4) +
      rect(5, -16, 6, 32, 2, shorts, ink, 1.4) +
      path('M-14 -1V-9Q-14 -12 -10 -12H4Q8 -12 8 -8V-1', 'none', mint, 3.2) +
      line([18, -6], [18, 6], gold, 3)
    return (
      floor(68, 287) +
      leg(hip, at(knee, -12, -2), at(foot, -13, -2), true, 0.91) +
      grip(at(sh, 6, -3), far, 26.2, true, 0.88) +
      body(hip, sh, 0.93, 0.09) +
      leg(hip, knee, foot, false, 0.95) +
      local(bag, -0.08 + 0.18 * t, pack) +
      grip(sh, near, 24.2, false, 0.93) +
      arrow(94, 64, 94, 118)
    )
  }
  function sled() {
    const dx = cyclic ? rev * 18 : rev * 54,
      hip = [91 + dx, 118],
      sh = at(hip, 36, -39)
    let s = floor(10, 348)
    for (let j = 0; j < 9; j++) {
      const x = 17 + 36 * (j + 1 - frac(rev))
      s += line([x, 187], [x + 13, 187], steel, 1.8)
    }
    const post = [176 + dx, 90],
      far = at(post, 12, -7)
    s += G(
      pos(dx, 0),
      beam([188, 169], [188, 72], 5) +
        beam([190, 168], [276, 168], 6) +
        beam([188, 75], [188, 105], 6, graphite) +
        beam([179, 177], [193, 166], 5) +
        beam([257, 177], [276, 166], 5) +
        path('M165 171H254L266 161Q276 158 274 169L263 180H165Z', steel) +
        beam([176, 170], [176, 71], 6) +
        beam([176, 75], [176, 102], 7, graphite) +
        beam([223, 166], [223, 109], 5) +
        rect(194, 157, 59, 12, 5, shorts) +
        rect(194, 145, 59, 12, 5, graphite) +
        rect(194, 133, 59, 12, 5, shorts) +
        line([209, 139], [236, 139], gold, 2.7) +
        dot(176, 164, 3.4, gold, ink),
    )
    function pushLeg(rear) {
      const q = frac(rev + 0.06 + (rear ? 0.5 : 0))
      const pitch = 0.24 + 0.66 * smooth((q - 0.25) / 0.41) - 0.66 * smooth((q - 0.71) / 0.28)
      const lift = q > 0.56 ? 8 * sin((Math.PI * (q - 0.56)) / 0.44) : 0
      const foot = [
        hip[0] - 11 - 54 * q + 54 * smooth((q - 0.56) / 0.44),
        180 - (7 * cos(pitch) + 20 * sin(pitch)) * 0.89 - lift,
      ]
      return leg(hip, elbow(hip, foot, 33.25, -1), foot, rear, 0.89, pitch)
    }
    return (
      s +
      pushLeg(true) +
      grip(at(sh, 8, -4), far, 27.25, true, 0.85) +
      body(hip, sh, 0.89, 0.48) +
      pushLeg(false) +
      grip(sh, post, 25.5, false, 0.9) +
      cue([215 + dx, 90], [239 + dx, 90], [265 + dx, 90])
    )
  }
  function bosu() {
    const sh = [225, 103],
      hip = ray(sh, pi - 0.64 + 0.3 * t, 65)
    const y = 173 - 31 * t
    const knee = [hip[0] - Math.sqrt(47 ** 2 - (y - hip[1]) ** 2), y]
    const toes = [knee[0] - Math.sqrt(47 ** 2 - (158.5 - y) ** 2), 158.5]
    const forearm = (far) => {
      const e = far ? [231, 134] : [219, 136],
        w = at(e, 34, 1)
      return hand(far ? at(sh, 7, -3) : sh, e, w, far, 1)
    }
    return (
      floor(29, 321) +
      rect(47, 176, 134, 5, 2, mint, steel, 1.3) +
      path('M186 174C186 124 296 124 296 174Z', '#7fbfb5') +
      path('M207 174C207 129 275 129 275 174M227 174C227 128 255 128 255 174', 'none', foam, 1.7) +
      rect(181, 173, 120, 7, 3, graphite) +
      rect(232, 174, 18, 4, 2, gold, ink, 1.2) +
      leg(hip, at(knee, -8, -2), at(toes, -9, -2), true, 1, 1.2) +
      forearm(true) +
      body(hip, sh, 1.02, 0.96) +
      leg(hip, knee, toes, false, 1, 1.2) +
      forearm(false) +
      arrow(126, 124, 82, 124)
    )
  }
  function step() {
    const q = frac(rev)
    // Right foot up, left foot up, right foot down, left foot down.
    function onBoard(start) {
      const u = Math.min(1, Math.max(0, (q - start) / 0.24))
      const v = Math.min(1, Math.max(0, (q - start - 0.5) / 0.24))
      const p = u - v
      const depth = smooth((p - 0.34) / 0.65)
      const lift = 28 * smooth(p / 0.58) + 11 * sin(pi * p)
      return [141 + 47 * depth, 174 - lift]
    }
    const right = onBoard(0.02),
      left = onBoard(0.26)
    const rise = smooth((q - 0.21) / 0.29) - smooth((q - 0.5) / 0.29)
    const hip = [138 + 47 * rise, 106 - 26 * rise]
    const sh = at(hip, 7, -38)
    const arms = (far) => {
      const theta = pi / 2 + (far ? -1 : 1) * 0.54 * sin(q * turn)
      const a = far ? at(sh, 4, -2) : sh,
        e = ray(a, theta, 21),
        w = ray(e, theta - 0.86, 19)
      return hand(a, e, w, far, 0.77)
    }
    const shoePt = at(left, 4.5, -1.5)
    return (
      floor(66, 300) +
      rect(172, 157, 100, 17, 4, mint) +
      rect(168, 152, 108, 8, 3, graphite) +
      rect(173, 172, 20, 8, 2, shorts) +
      rect(250, 172, 20, 8, 2, shorts) +
      line([196, 155], [239, 155], gold, 2.4) +
      leg(hip, elbow(hip, shoePt, 34.5, -1), shoePt, true, 0.79) +
      arms(true) +
      body(hip, sh, 0.8, 0.06) +
      leg(hip, elbow(hip, right, 34.5, -1), right, false, 0.79) +
      arms(false) +
      (returning ? cue([259, 135], [269, 144], [292, 166]) : cue([245, 137], [238, 116], [253, 106]))
    )
  }
  function rings() {
    const ankle = [247, 173],
      sh = ray(ankle, pi + 0.45 + 0.43 * t, 134),
      hip = mixPt(sh, ankle, 0.446)
    const knee = mixPt(hip, ankle, 0.5),
      bar = [190, 12]
    function support(far) {
      const p = far ? at(bar, 13, -2) : bar
      const ring = ray(p, pi / 2 + 0.11 + 0.24 * t, 76),
        w = at(ring, 0, 10)
      return (
        line(p, at(ring, 0, -9), ink, 5) +
        line(p, at(ring, 0, -9), steel, 2) +
        rect(p[0] - 5, 19, 9, 7, 1, mint) +
        dot(...ring, 11, gold, ink) +
        dot(...ring, 7, '#fcf6ee', ink) +
        grip(far ? at(sh, 8, -4) : sh, w, far ? 31.4 : 29.1, far, 0.93)
      )
    }
    return (
      floor(62, 307) +
      beam([138, 11], [240, 11], 6) +
      joint(bar) +
      leg(at(hip, 5, -2), at(knee, 9, -1), at(ankle, 11, -1), true, 0.94) +
      support(true) +
      body(hip, sh, 1, -0.52) +
      leg(hip, knee, ankle, false, 0.94) +
      support(false) +
      arrow(49, 107, 83, 67)
    )
  }
  function ropejump() {
    // The rope rotates at the wrists. The jump peaks when the rope is under
    // the shoes; both feet stay together through take-off and landing.
    const f = cyclic ? cardioPhase * 0.96 : returning ? 0.88 - 0.2 * t : 0.68 * t
    const a = 2.32 + turn * f,
      lift = 11 * Math.max(0, cos(a - pi / 2)) ** 5
    const foot = [174, 173.7 - lift],
      hip = [173, 105 - lift - 2 * sin(a)]
    const sh = at(hip, 3, -47)
    const near = at(hip, 7 + 3 * cos(a), -7 + 2 * sin(a))
    const far = at(near, 13, -2)
    const center = mixPt(near, far, 0.5)
    const bend = ray(center, a, 91)
    const end = [bend[0], Math.min(179, bend[1] + 16 * (1 - smooth(f / 0.1)))]
    const c1 = ray(center, a - 0.13, 63),
      c2 = ray(center, a + 0.11, 63)
    const strand = (p, q, col) =>
      path(
        'M' + p + ' C' + q + ' ' + ray(end, a + ((col === steel ? -1 : 1) * pi) / 2, 8) + ' ' + end,
        'none',
        col,
        2.6,
      )
    const gripRope = (farSide) => {
      const p = farSide ? far : near
      return (
        line(ray(p, a, -4), ray(p, a, 11), ink, 5) +
        grip(farSide ? at(sh, 6, -2) : sh, p, 22.2, farSide, 0.81)
      )
    }
    const farAnkle = at(foot, 11, -1)
    const legSide = (ankle, back) => leg(hip, elbow(hip, ankle, 35.8, -1), ankle, back, 0.84)
    return (
      floor(47, 315) +
      strand(far, c1, steel) +
      legSide(farAnkle, true) +
      gripRope(true) +
      body(hip, sh, 0.85, 0.03) +
      legSide(foot, false) +
      strand(near, c2, graphite) +
      gripRope(false) +
      cue([232, 32], [271, 45], [278, 80]) +
      (returning ? cue([129, 173], [129, 160], [129, 146]) : '')
    )
  }
  function ride() {
    const laid = kind === 'recumbent',
      fan = kind === 'airfan'
    const hip = laid ? [121, 117] : [126, 94]
    const sh = laid ? [101, 63] : fan ? [146, 51] : [158, 54]
    const hub = laid ? [201, 131] : [153, 145],
      r = laid ? 18 : 16
    const a = turn * (rev - 0.285)
    const crank = (far) => ray(hub, a + (far ? pi : 0), r)

    function pedal(far) {
      const p = crank(far),
        pitch = laid ? -0.96 : 0
      const ankle = ray(ray(p, pitch, -7), pitch - pi / 2, 9.6)
      const knee = elbow(hip, ankle, laid ? 44.3 : 32.5, -1)
      return (
        beam(hub, p, 3.3, steel) +
        local(p, pitch, rect(-11, -3, 21, 6, 2, graphite)) +
        leg(hip, knee, ankle, far, laid ? 1 : 0.85, pitch) +
        local(p, pitch, line([2, -3], [0, -11], mint, 2.8))
      )
    }
    function hands(far) {
      const shoulder = far ? at(sh, 5, -3) : sh
      let mount = '',
        w,
        length
      if (fan) {
        const pivot = [194, 120]
        const b = -pi / 2 - 0.17 - (far ? -1 : 1) * cos(a + 0.72) * 0.255
        w = ray(pivot, b, 60)
        const link = ray(pivot, b, -27)
        mount =
          beam(crank(far), link, 3, steel) +
          beam(link, ray(pivot, b, 44), 4.5) +
          beam(ray(pivot, b, 41), ray(pivot, b, 72), 5, graphite) +
          joint(pivot)
        length = 27.5
      } else if (laid) {
        w = far ? [144, 105] : [139, 108]
        length = 29.7
        mount = beam([133, 135], [132, 109], 4) + beam([123, 109], [151, 109], 5, graphite)
      } else {
        w = far ? [211, 73] : [204, 80]
        length = 27.5
      }
      return mount + grip(shoulder, w, length, far, laid ? 0.95 : 0.83)
    }
    let s =
      floor(49, 315) +
      beam([85, 175], [270, 175], 6) +
      rect(75, 173, 26, 8, 3, graphite) +
      rect(253, 173, 27, 8, 3, graphite)
    if (laid) {
      s +=
        beam([106, 175], [129, 130], 8) +
        beam([94, 175], [84, 62], 5) +
        beam([82, 57], [106, 122], 14, graphite) +
        beam([108, 131], [153, 131], 9, graphite) +
        beam([221, 173], [239, 65], 7) +
        beam([241, 175], [241, 117], 8) +
        screen([243, 50]) +
        path('M186 133Q187 110 212 108H241Q270 109 271 137V160Q271 172 255 172H209Z', mint) +
        rotor([239, 138], 26, a, 6)
    } else {
      s +=
        beam([91, 174], [154, 145], 7) +
        beam([125, 103], [153, 145], 7) +
        beam([130, 115], [210, 105], 6) +
        beam([153, 145], [213, 93], 7) +
        path('M109 101Q116 95 144 102Q152 108 140 110H115Q106 110 109 101Z', graphite) +
        joint([131, 115]) +
        beam([153, 145], [234, 145], 8) +
        beam([229, 138], [257, 174], 7)
      if (fan) {
        s +=
          beam([183, 145], [224, 63], 6) +
          screen([226, 52], 0.8) +
          rotor([243, 132], 41, a * 2, 14) +
          dot(243, 132, 23, 'none', mint) +
          dot(243, 132, 34, 'none', mint)
      } else {
        s +=
          beam([233, 148], [218, 82], 7) +
          beam([193, 81], [227, 81], 5, graphite) +
          beam([210, 81], [217, 65], 5, graphite) +
          rotor([228, 143], 30, a * 1.5, 5) +
          dot(228, 143, 20, 'none', mint) +
          beam([152, 146], [228, 143], 9, graphite) +
          joint([228, 143]) +
          joint([218, 94])
      }
    }
    return (
      s +
      pedal(true) +
      hands(true) +
      dot(...hub, 14, steel, ink) +
      dot(...hub, 8, mint, ink) +
      body(hip, sh, laid ? 1 : 0.88, laid ? 0 : 0.13) +
      pedal(false) +
      joint(hub) +
      hands(false) +
      (returning && !cyclic ? cue([73, 155], [56, 135], [74, 119]) : cue([286, 110], [303, 136], [290, 157]))
    )
  }
  function skierg() {
    const ankle = [143, 174],
      hip = [142 - 27 * t, 107 + 16 * t]
    const sh = ray(hip, -pi / 2 + 0.1 + 0.8 * t, 48)
    let cables = ''
    function pole(far) {
      const shoulder = far ? at(sh, 6, -3) : sh
      const spool = far ? [266, 14] : [246, 18]
      const theta = -0.66 + 2.95 * t + (far ? -0.08 : 0)
      const w = ray(shoulder, theta, 35.6 + 13.9 * t)
      const handle = angle(w, spool) + pi / 2
      cables += line(spool, w, far ? steel : ink, 1.85)
      return (
        line(ray(w, handle, -8), ray(w, handle, 8), graphite, 6) +
        grip(shoulder, w, 25.4, far, 0.88, 1) +
        joint(spool)
      )
    }
    const rear = at(ankle, 10, -2),
      distant = pole(true),
      near = pole(false)
    return (
      floor(55, 320) +
      rect(78, 177, 221, 5, 2, graphite) +
      beam([282, 175], [282, 11], 7) +
      beam([279, 173], [263, 14], 6) +
      beam([282, 12], [244, 18], 6) +
      beam([248, 140], [284, 173], 6) +
      rotor([261, 142], 29, turn * t * 1.35, 11) +
      screen([252, 78], 0.86) +
      cables +
      leg(hip, elbow(hip, rear, 34.5, -1), rear, true, 0.85) +
      distant +
      body(hip, sh, 0.87, 0.09 + 0.67 * t) +
      leg(hip, elbow(hip, ankle, 34.5, -1), ankle, false, 0.85) +
      near +
      arrow(91, 57, 91, 115)
    )
  }
  return {
    ropes,
    medicine,
    sandbag,
    sled,
    bosu,
    step,
    rings,
    ropejump,
    spin: ride,
    recumbent: ride,
    airfan: ride,
    skierg,
  }
})()

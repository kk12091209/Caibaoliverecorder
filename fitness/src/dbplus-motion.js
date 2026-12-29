// Dumbbell variations. Each weight follows its grip. Distinct views keep
// pad contact, hip position and the intended arm path visible.
const dbplusDraw = (() => {
  const add = (p, x, y) => [p[0] + x, p[1] + y]
  const ray = (p, a, r, s = 1) => add(p, r * s * Math.cos(a), r * Math.sin(a))
  const deg = (a) => (a * 180) / Math.PI
  const angle = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0])
  const rot = (p, a, d) => G(pos(...p) + ' rotate(' + deg(a) + ')', d)
  const mirror = (p, s, d) => G(pos(...p) + ' scale(' + s + ' 1)', d)
  const mid = (p, q) => mixPt(p, q, 0.5)
  const ease = (x) => {
    const v = Math.min(1, Math.max(0, x))
    return v * v * (3 - 2 * v)
  }
  const pad = () => floor(15, 345) + rect(24, 175, 312, 5, 2.5, jersey, ink, 1.4)
  const cap = (p, a = 0) => G(pos(...p) + ' scale(.93)', dbCap([0, 0], deg(a)))
  const bell = (p, a = 0, k = 0.94) => dbBell(p, deg(a), k) + held(...p)
  const mark = (p, q, offset = 0) => rot(mid(p, q), angle(p, q), oval(0, offset, 8.3, 3.4, gold))
  // The limb always terminates at the ankle. Rotate the shoe independently
  // so the toe stays on the floor as a heel lifts during a step.
  function leg(hip, knee, ankle, far = false, tilt = 0, marker = 0) {
    const c = far ? deep : skin,
      w = far ? 14 : 16
    let s =
      limb(hip, knee, w, c) +
      limb(knee, ankle, w - 3, c) +
      dot(...knee, w / 2 - 1, c) +
      limb(hip, mixPt(hip, knee, 0.44), w + 6, shorts) +
      rot(mixPt(hip, knee, 0.4), angle(hip, knee), line([0, -w * 0.55], [0, w * 0.55], gold, 2.6)) +
      shoe(...ankle, deg(tilt))
    if (marker) s += rot(mixPt(hip, knee, 0.7), angle(hip, knee), oval(0, marker, 7.7, 3.6, gold))
    return s
  }
  const frontShirt =
    path('M-17 1 L-16 -9 L-24 -36 Q-26 -49 -10 -50 Q0 -40 10 -50 Q26 -49 24 -36 L16 -9 L17 1Z', jersey) +
    line([-15, -2], [15, -2], mint, 2.6) +
    rect(-18, 0, 36, 9, 3, shorts)
  const front = (x, y, a = 0) =>
    rot([x, y], a, limb([0, -57], [0, -42], 11) + frontShirt + head(0, -68, 0.88, 0, true))

  function chest() {
    const squeeze = kind === 'dbsqueeze'
    const y = squeeze ? 106 : 128
    let s = floor(35, 325)
    if (squeeze)
      s +=
        beam([180, 143], [180, 176], 9) +
        beam([151, 176], [209, 176], 6, steel) +
        path('M153 88 H207 L212 145 H148Z', shorts) +
        rect(148, 141, 64, 11, 4, steel)
    else
      s +=
        path('M63 109 H297 L327 172 Q331 183 318 183 H42 Q29 183 33 172Z', '#e2efe8', mint, 1.4) +
        line([84, y + 9], [276, y + 9], '#b2cdc0', 1.2)
    s += G(pos(180, y - 18) + ' scale(1 .69)', head(0, 0, 1, 0, true))
    s += G(
      pos(180, y),
      path('M-30 4 Q-31 -10 -17 -10 Q0 -4 17 -10 Q31 -10 30 4 L19 31 H-19Z', jersey) +
        path(
          'M-23 -4 Q-14 -9 -1 -3 L-1 7 Q-18 10 -23 -4Z M23 -4 Q14 -9 1 -3 L1 7 Q18 10 23 -4Z',
          gold,
          ink,
          1.3,
        ) +
        rect(-22, 24, 44, 13, 6, shorts) +
        line([-19, 23], [19, 23], mint, 2.5),
    )
    for (const sign of [-1, 1]) {
      const knee = [180 + sign * (squeeze ? 41 : 27), squeeze ? 124 : 149],
        ankle = [180 + sign * (squeeze ? 49 : 33), 173]
      s +=
        limb([180 + sign * 12, y + 28], knee, 17, shorts) +
        limb(knee, ankle, 13) +
        dot(...knee, 8.5, skin, ink) +
        mirror(ankle, sign, shoe(0, 0))
      const sh = [180 + sign * 28, y]
      if (squeeze) {
        // Neutral grip: the two end plates remain in contact throughout.
        const hand = [180 + sign * 9.4, y - 69 + 35 * t]
        const e = add(hand, sign * (13 + 11 * t), 32 - 5 * t)
        s += arm(sh, e, hand, 11) + cap(hand) + arrow(180 + sign * 69, 36, 180 + sign * 69, 79)
      } else {
        // Lower only until the upper arms meet the mat.
        const e = ray(sh, -1.48 + 1.5 * t, 37, sign)
        const hand = ray(e, -1.86 + 0.29 * t, 37, sign)
        s += arm(sh, e, hand, 12) + bell(hand) + arrow(180 + sign * 96, 55, 180 + sign * 96, 99)
      }
    }
    return s
  }

  function seated() {
    const press = kind === 'dbshoulder'
    let s = floor(45, 315) + beam([180, 130], [180, 174], 9) + beam([143, 175], [217, 175], 8, steel)
    if (press) s += rect(152, 53, 56, 82, 8, shorts)
    s += rect(144, 131, 72, 10, 5, shorts)
    for (const sign of [-1, 1]) {
      const knee = [180 + (press ? 31 : 53) * sign, press ? 133 : 121],
        ankle = [180 + (press ? 34 : 59) * sign, 173]
      s +=
        limb(knee, ankle, 12) +
        mirror(ankle, sign, shoe(0, 0)) +
        limb([180 + 11 * sign, 125], knee, 19, shorts) +
        dot(...knee, 9, skin, ink)
    }
    if (press) {
      s += front(180, 122)
      for (const sign of [-1, 1]) {
        const sh = [180 + sign * 22, 81]
        const e = ray(sh, 0.65 - 1.88 * t, 33, sign)
        const hand = ray(e, -1.42 - 0.32 * t, 32, sign)
        s += arm(sh, e, hand, 11) + dot(...sh, 6, gold, ink) + bell(hand)
        s += arrow(180 + sign * 88, 78, 180 + sign * 88, 31)
      }
    } else {
      // The support hand rests on the opposite thigh. Seat, working
      // elbow and wrist arc share the same fixed inner-thigh contact.
      s += front(178, 122, -0.22)
      const sh = [147, 82],
        e = [139, 115],
        hand = ray(e, 1.29 - 2.17 * t, 35)
      s += arm([190, 74], [205, 105], [224, 114], 11, deep) + held(224, 114)
      s += arm(sh, e, hand, 12) + mark(sh, e, -2) + bell(hand)
      s += arcArrow([95, 151], [70, 107], [119, 77])
    }
    return s
  }

  function dual() {
    const raise = kind === 'dbfront',
      incline = kind === 'dbinclinecurl'
    const hip = incline ? [161, 121] : raise ? [156, 109] : [143, 110]
    const shoulder = incline ? [127, 74] : raise ? [158, 60] : [185, 77]
    let s = floor(38, 322)
    if (incline)
      s +=
        beam([88, 175], [206, 175], 6) +
        beam([136, 175], [153, 131], 6) +
        beam([88, 52], [147, 133], 10, shorts) +
        rect(139, 130, 57, 10, 5, shorts) +
        dot(139, 156, 4, gold, ink)
    function side(far) {
      const sh = add(shoulder, far ? 18 : -5, far ? -6 : 1)
      let e, hand
      if (raise) {
        const a = 1.43 - 1.38 * t
        e = ray(sh, a + 0.09, 31)
        hand = ray(e, a - 0.09, 32)
      } else if (incline) {
        e = add(sh, 0, 31)
        hand = ray(e, 1.43 - 2.57 * t, 32)
      } else {
        // Draw both elbows past the ribs without changing the hip hinge.
        e = ray(sh, 1.6 + (far ? 1.37 : 1.73) * t, 32)
        hand = add(e, (far ? 10 : 3) * t, 32)
      }
      const r = far ? 10 : 11
      let out = arm(sh, e, hand, r, far ? deep : skin)
      if (incline) out += mark(sh, e, -2)
      if (raise) out += dot(...sh, 6, gold, ink)
      out += raise || incline ? cap(hand, t * 1.6) : bell(hand, 0.03, 0.83)
      return out
    }
    const rearKnee = incline ? [196, 119] : raise ? [169, 138] : [174, 135]
    const rearAnkle = incline ? [194, 172] : raise ? [168, 173] : [165, 173]
    s += dbLeg(hip, rearKnee, rearAnkle, true) + side(true) + dbShirt(hip, shoulder, !incline && !raise)
    const knee = incline ? [209, 123] : raise ? [146, 142] : [156, 140]
    const ankle = incline ? [217, 173] : raise ? [144, 173] : [141, 173]
    s += dbLeg(hip, knee, ankle) + side(false)
    if (raise) return s + arcArrow([220, 140], [268, 120], [269, 69])
    if (incline) return s + arcArrow([197, 99], [195, 61], [162, 47])
    return s + arrow(268, 145, 238, 105)
  }
  function rear() {
    let s = floor(46, 314)
    for (const sign of [-1, 1]) {
      const knee = [180 + sign * 21, 136],
        ankle = [180 + sign * 24, 173]
      s +=
        limb(knee, ankle, 12) +
        mirror(ankle, sign, shoe(0, 0)) +
        limb([180 + sign * 10, 101], knee, 16) +
        limb([180 + sign * 10, 101], mid([180 + sign * 10, 101], knee), 21, shorts)
    }
    // Rear view, looking slightly down the hinge. The forearms are
    // fixed at a soft angle as the shoulders sweep the bells out.
    s +=
      rect(159, 93, 42, 18, 7, shorts) +
      crown(180, 56, 0) +
      path('M161 100 L151 72 Q147 60 162 60 Q180 66 198 60 Q213 60 209 72 L199 100Z', jersey) +
      line([162, 98], [198, 98], mint, 2.8) +
      path('M166 70 L180 77 L194 70 M180 77 V89', 'none', shorts, 1.4)
    for (const sign of [-1, 1]) {
      const sh = [180 + sign * 28, 68],
        a = 1.56 - 1.52 * t
      const e = ray(sh, a, 34, sign),
        hand = ray(e, a + 0.17, 33, sign)
      s += arm(sh, e, hand, 11) + oval(...sh, 7, 6, gold, ink) + cap(hand, a * sign)
      s += arcArrow([180 + sign * 56, 151], [180 + sign * 107, 131], [180 + sign * 111, 80])
    }
    return s
  }

  function kick() {
    const hip = [143, 71],
      sh = [200, 68],
      e = [161, 64],
      hand = ray(e, 1.49 + 1.66 * t, 32)
    let s = floor(36, 324) + dbBench(83, 122, 178)
    s +=
      limb(hip, [150, 111], 14, deep) +
      limb([150, 111], [99, 113], 11, deep) +
      shoe(99, 113, 180) +
      limb(hip, [144, 90], 21, shorts) +
      arm([204, 65], [220, 90], [234, 117], 11, deep) +
      palm(234, 117)
    s += dbLeg(hip, [133, 120], [110, 173]) + dbShirt(hip, sh)
    s += arm(sh, e, hand, 12) + mark(sh, e, 2) + bell(hand, 1.49 + 1.66 * t - Math.PI / 2)
    return s + arcArrow([80, 95], [67, 63], [97, 38])
  }

  function skull() {
    const hip = [202, 119],
      sh = [137, 117]
    let s = floor(40, 320) + dbBench(92, 133, 143)
    function one(far) {
      const p = add(sh, far ? -11 : 10, far ? -4 : 2)
      const e = add(p, -5, -35),
        hand = ray(e, -1.66 - 1.42 * t, 35)
      return arm(p, e, hand, far ? 10 : 12, far ? deep : skin) + mark(p, e, -2) + cap(hand, -t)
    }
    s +=
      dbLeg(hip, [245, 119], [242, 173], true) +
      one(true) +
      dbShirt(hip, sh) +
      dbLeg(hip, [259, 122], [263, 173])
    return s + one(false) + arcArrow([99, 27], [65, 38], [65, 83])
  }
  function carry() {
    // Translate the walker by the mean displacement of the feet. The
    // support foot stays planted while its opposite completes each step.
    const q = Number.isFinite(cardioPhase) ? cardioPhase : returning ? 3 - 2 * t : t
    const step1 = ease(q),
      step2 = ease(q - 1),
      finish = ease(q - 2)
    const stride = (s) => Math.sin(Math.PI * s)
    const near = [118 + 43 * step1 + 43 * finish, 173 - 10 * (stride(step1) + stride(finish))]
    const far = [128 + 86 * step2, 172 - 13 * stride(step2)]
    const lean = Math.abs(near[0] - far[0])
    const hip = [(near[0] + far[0]) * 0.5, 106 + lean * 0.128]
    const sh = add(hip, 2, -49)
    const swing = 3 * Math.sin(2 * Math.PI * q)
    function side(back) {
      const p = add(sh, back ? 17 : -12, back ? -3 : 1),
        hand = add(p, back ? -swing : swing, 60)
      const e = mid(p, hand)
      return arm(p, e, hand, back ? 10 : 12, back ? deep : skin) + mark(e, hand) + bell(hand, 0.01, 0.83)
    }
    let s = floor(49, 311)
    s += leg(hip, elbow(hip, far, 33.5, -1), far, true) + side(true) + dbShirt(hip, sh)
    s += leg(hip, elbow(hip, near, 33.5, -1), near) + side(false)
    if (q < 2.74) s += returning ? arrow(291, 67, 246, 67) : arrow(246, 67, 291, 67)
    return s
  }
  function splitSquat() {
    const split = kind === 'dbsplit'
    const step = split ? 1 : ease(t / 0.75),
      drop = split ? t : ease((t - 0.24) / 0.76)
    const foot = [split ? 216 : 210, 173]
    const hip = split
      ? [186 - 8 * drop, 103 + 31 * drop]
      : [202 - 29 * step - 4 * drop, 99 + 13 * step + 24 * drop]
    const sh = add(hip, 5 + 5 * drop, -50 + drop)
    const pitch = split ? Math.PI : 1.23 * step
    const heel = split ? [137, 127] : [188 - 84 * step, 173 - 13 * step - 6 * Math.sin(Math.PI * step)]
    const knee1 = elbow(hip, heel, 38.2, -1),
      knee2 = elbow(hip, foot, 38, -1)
    let s = floor(30, 333)
    if (split) s += dbBench(65, 135, 83)
    function holding(far) {
      const p = add(sh, far ? 15 : -8, far ? -4 : 1),
        hand = add(p, 0, 57)
      return arm(p, mid(p, hand), hand, 11, far ? deep : skin) + bell(hand, 0, 0.83)
    }
    s += leg(hip, knee2, foot, true, 0, -3.4) + holding(true) + dbShirt(hip, sh)
    s += leg(hip, knee1, heel, false, pitch) + holding(false)
    if (!split) s += arrow(138, 95, 91, 112)
    return s + arrow(262, 77, 262, 125)
  }

  function bridge() {
    const sh = [93, 160],
      foot = [228, 167],
      a = -0.42 * t
    const hip = ray(sh, a, 85)
    const d = Math.hypot(foot[0] - hip[0], foot[1] - hip[1])
    const x = (d * d + 61 * 61 - 68 * 68) / (2 * d)
    const knee = ray(ray(hip, angle(hip, foot), x), angle(hip, foot) - Math.PI / 2, Math.sqrt(61 * 61 - x * x))
    const bellPos = add(hip, 0, -18)
    let s = pad() + G('translate(12 -4)', leg(hip, knee, foot, true))
    const backHand = add(bellPos, 3, -5)
    s += arm(add(sh, 7, -4), mid(sh, backHand), backHand, 10, deep)
    s += rot(
      sh,
      a,
      path('M-3 -15 Q18 -16 45 -11 L83 -11 L83 12 L38 12 Q-8 18 -9 6 Q-11 -9 -3 -15Z', jersey) +
        line([72, -11], [72, 11], mint, 3) +
        rect(75, -13, 21, 26, 7, shorts),
    )
    s += limb(sh, [67, 158], 10) + head(67, 158, 0.92, -90)
    s += leg(hip, knee, foot) + rot(hip, angle(hip, knee), oval(2, 3, 10, 6, gold, ink, 1.3))
    const hand = add(bellPos, -8, -2)
    s +=
      arm(sh, add(mid(sh, hand), 3, 9), hand, 11) +
      dbBell(bellPos, (0.23 * 180) / Math.PI, 1.19) +
      held(...backHand) +
      held(...hand)
    return s + arrow(108, 114, 108, 72)
  }

  function single() {
    const tilt = 0.03 + 1.32 * t
    const hip = [174 - 23 * t, 104 + 12 * t],
      sh = ray(hip, tilt - Math.PI / 2, 54)
    const foot = [174, 173],
      knee = elbow(hip, foot, 35.2, -1)
    const e = ray(hip, tilt + Math.PI / 2 + 0.08, 35),
      ankle = ray(e, tilt + Math.PI / 2 + 0.16, 34)
    const grip = add(sh, -5, 61)
    const wide = add(sh, 15 + 8 * t, 51 - 19 * t)
    let s = floor(45, 310)
    s += leg(hip, knee, foot, true, 0, 3.2) + arm(sh, mid(sh, wide), wide, 10, deep) + held(...wide)
    s += dbShirt(hip, sh) + leg(hip, e, ankle, false, tilt) + arm(sh, mid(sh, grip), grip, 11) + bell(grip)
    return s + arcArrow([245, 41], [289, 76], [273, 135]) + arcArrow([67, 155], [42, 129], [54, 96])
  }

  function twist() {
    // The feet and pelvis stay fixed. Rib cage, head and both hands
    // turn together rather than swinging the dumbbell independently.
    const side = returning ? 2 * t - 1 : t,
      amount = Math.abs(side)
    const center = [180 - 9 * side, 84],
      face = [center[0] - 4 * side, 62]
    const db = [180 - 55 * side, 108 + 6 * amount]
    let s = floor(20, 340) + rect(29, 175, 302, 5, 2, jersey, ink)
    s += limb(face, center, 11)
    const shoulder = (sign) => add(center, sign * (26 - 7 * amount), -7 * side * sign)
    const l = shoulder(-1),
      r = shoulder(1)
    s += path(
      'M160 154 L' +
        add(l, -3, 15) +
        ' Q' +
        add(l, -4, -9) +
        ' ' +
        add(l, 9, -6) +
        ' L' +
        add(r, -9, -6) +
        ' Q' +
        add(r, 5, -8) +
        ' ' +
        add(r, 4, 13) +
        ' L200 154Z',
      jersey,
    )
    s += rect(154, 146, 52, 22, 8, shorts) + line([161, 145], [199, 145], mint, 2.6)
    for (const sign of [-1, 1]) {
      s += line([180 + sign * 12, 138], add(center, sign * 16, 22), gold, 5.6)
    }
    s += head(...face, 0.92, 0, true)
    for (const sign of [-1, 1]) {
      const p = shoulder(sign),
        hand = add(db, sign * 18, -sign * side * 4)
      const beyond = Math.max(0, -side * sign)
      const e = [180 + sign * (39 + 18 * beyond) - side * 8, 115 - 20 * amount]
      s += arm(p, e, hand, 11)
    }
    s += dbBell(db, -12 * side, 1.16)
    for (const sign of [-1, 1]) {
      const p = add(db, sign * 17, -sign * side * 4)
      s += held(...p)
      const k = [180 + sign * 25, 128],
        ankle = [180 + sign * 37, 168]
      s += limb([180 + sign * 11, 157], k, 18, shorts) + limb(k, ankle, 13) + dot(...k, 9, skin, ink)
      s += mirror(ankle, sign, shoe(0, 0))
    }
    return s + arcArrow([235, 48], [180, 4], [125, 48])
  }
  return {
    dbfloor: chest,
    dbsqueeze: chest,
    dbshoulder: seated,
    dbfront: dual,
    dbrear: rear,
    dbinclinecurl: dual,
    dbconcentration: seated,
    dbkick: kick,
    dbskull: skull,
    dbcarry: carry,
    dblunge: splitSquat,
    dbsplit: splitSquat,
    dbbridge: bridge,
    dbsingle: single,
    dbtwist: twist,
    dbbentrow: dual,
  }
})()

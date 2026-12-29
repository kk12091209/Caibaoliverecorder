// The static thumbnails, step controls and player share these poses.
// For the three alternating exercises the return half travels to the
// opposite side, rather than simply replaying the first half backwards.
const absDraw = (() => {
  const add = (p, x, y) => [p[0] + x, p[1] + y]
  const near = (p, a, r, d = 0) => add(p, Math.cos(a) * r - Math.sin(a) * d, Math.sin(a) * r + Math.cos(a) * d)
  const angle = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0])
  const deg = (a) => (a * 180) / Math.PI
  const turn = (p, a, draw) => G(pos(...p) + ' rotate(' + deg(a) + ')', draw)
  const mat = () => floor(15, 345) + rect(24, 175, 312, 5, 2.5, jersey, ink, 1.4)
  const pair = returning ? 2 * t - 1 : t
  // Keep skin, shoe and stripe attached to the same two segments.
  function leg(hip, knee, ankle, rot, far = false, size = 1) {
    const c = far ? deep : skin,
      r = (far ? 14 : 16) * size
    return (
      limb(hip, knee, r, c) +
      limb(knee, ankle, r - 3, c) +
      dot(...knee, r / 2 - 1, c) +
      limb(hip, mixPt(hip, knee, 0.46), r + 6 * size, shorts) +
      turn(mixPt(hip, knee, 0.41), angle(hip, knee), line([0, -r * 0.56], [0, r * 0.56], gold, 2.4)) +
      G(pos(...ankle) + ' scale(' + size + ')', shoe(0, 0, rot))
    )
  }
  const neck = (sh, p, tilt, size = 0.94) => limb(sh, p, 10) + head(...p, size, tilt)
  // A lateral trunk projection. The gold marking follows the ventral
  // side both face up and face down, even during pelvic or thoracic flexion.
  function trunk(hip, control, sh) {
    const spine = 'M' + hip + ' Q' + control + ' ' + sh
    const n = angle(hip, sh)
    const belt = turn(hip, n, rect(-9, -13, 15, 27, 5, shorts) + line([6, -11], [6, 11], mint, 2.4))
    const bend = 'M' + near(hip, n, 12, 7) + ' Q' + near(control, n, 0, 8) + ' ' + near(sh, n, -15, 8)
    return path(spine, 'none', ink, 28) + path(spine, 'none', jersey, 24) + path(bend, 'none', gold, 6) + belt
  }
  function support() {
    const run = kind === 'climber'
    const sh = run ? [221, 80] : [223, 111],
      anchor = run ? [221, 170] : [223, 168]
    const hip = run ? [150, 110] : [151, 145 - 16 * t]
    const face = near(sh, angle(hip, sh), 24)
    const hand = run ? anchor : [269, 170]
    let s = mat()
    const drawArm = (far) => {
      const p = add(sh, far ? 8 : 0, far ? -4 : 0)
      const q = add(hand, far ? 13 : 0, far ? -4 : 0)
      return (
        arm(
          p,
          run ? mixPt(p, q, 0.5) : add(anchor, far ? 10 : 0, far ? -4 : 0),
          q,
          far ? 11 : 13,
          far ? deep : skin,
        ) + palm(...q)
      )
    }
    const drawLeg = (far) => {
      const reach = run ? Math.max(0, far ? -pair : pair) : 0
      const base = add(hip, far ? 5 : 0, far ? -3 : 0)
      // The free foot follows a low arc. Solve the knee from the ankle
      // so the thigh and shin keep their lengths during the crossover.
      const foot = add(
        run ? [50 + 97 * reach, 153 - 9 * reach - 15 * Math.sin(Math.PI * reach)] : [53, 154],
        far ? 8 : 0,
        far ? -3 : 0,
      )
      const knee = run ? elbow(base, foot, 54.5, -1) : add([103, 166 - 23 * t], far ? 6 : 0, far ? -3 : 0)
      return leg(base, knee, foot, 72 - 39 * reach, far)
    }
    s += drawArm(true) + drawLeg(true) + trunk(hip, mixPt(hip, sh, 0.5), sh) + drawLeg(false)
    s += neck(sh, face, 80) + drawArm(false)
    if (!run) return s + arrow(146, 114, 146, 73)
    return s + (returning ? arrow(169, 58, 109, 78) : arrow(109, 78, 169, 58))
  }

  function supine() {
    const cycle = kind === 'airbike',
      bug = kind === 'deadbug',
      reverse = kind === 'reversecrunch'
    const sh = bug ? [109, 160] : [93, 160]
    const pelvis = reverse ? -0.43 * t : 0
    const waist = [129, 161],
      hip = near(waist, pelvis, 46, 0)
    const face = add(sh, -25, -2)
    let s = mat()
    function drawLeg(far) {
      const joint = add(hip, far ? 10 : 0, far ? -6 : 0)
      let k, foot
      if (cycle) {
        // Half a revolution per switch; opposite pedal angles put each
        // ankle on a different arc instead of tracing one straight line.
        const side = far ? -1 : 1
        const a = (1 - t) * Math.PI
        const u = returning ? Math.cos(a) : t
        const v = returning ? Math.sin(a) : 0.42 * Math.sin(Math.PI * t)
        foot = add(joint, 55 + side * 40 * u, -55 + side * 20 * v - (returning ? 0 : 3 * (1 - t)))
        k = elbow(joint, foot, 57.5, -1)
      } else if (bug) {
        const reach = far ? 0 : t
        foot = add(joint, 54 + 56 * reach, -57 + 41 * reach)
        k = elbow(joint, foot, 56, -1)
      } else {
        k = near(joint, pelvis - 0.22 * t, 0, -55)
        foot = near(k, -0.31 * t, 54, 0)
      }
      return leg(joint, k, foot, deg(angle(k, foot)) - 90, far)
    }
    const drawArm = (far) => {
      const p = add(sh, far ? -6 : 4, far ? -4 : 0)
      const a = bug ? -Math.PI / 2 - (far ? t * 1.19 : -0.07) : 0.14
      const w = near(p, a, bug ? 71 : 65)
      return arm(p, mixPt(p, w, 0.5), w, far ? 10 : 11, far ? deep : skin) + palm(...w, deg(a))
    }
    s +=
      drawArm(true) +
      drawLeg(true) +
      trunk(hip, waist, sh) +
      neck(sh, face, -90) +
      drawLeg(false) +
      drawArm(false)
    if (cycle) {
      s += returning ? arcArrow([288, 49], [251, 15], [204, 36]) : arcArrow([204, 36], [251, 15], [288, 49])
      s += returning
        ? arcArrow([217, 152], [255, 169], [282, 142])
        : arcArrow([282, 142], [255, 169], [217, 152])
    } else if (bug) {
      s += arcArrow([91, 59], [46, 64], [30, 109]) + arcArrow([292, 76], [324, 101], [324, 143])
    } else s += arcArrow([284, 138], [283, 96], [265, 76])
    return s
  }

  // Oblique plan view with the head on the left. The near knee is the
  // athlete's right knee. The left shoulder rolls toward it and vice versa.
  function bicycle() {
    const active = Math.abs(pair),
      side = pair
    let s = rect(20, 8, 320, 190, 18, '#e3eee7', '#bed5c9', 1.5)
    const center = [101 + 8 * active, 103 + 11 * side],
      face = add(center, -29, 10 * side)
    const sh = (sign) => add(center, -sign * 11 * side, sign * (25 - 3 * active))
    const a = sh(-1),
      b = sh(1)
    s +=
      limb(center, face, 13) +
      path(
        'M' + a + ' Q135 84 169 85 L169 121 Q135 122 ' + b + ' Q' + add(center, -13, 3) + ' ' + a + 'Z',
        jersey,
      )
    for (const sign of [-1, 1]) {
      s += line(mixPt(sh(sign), [158, 103 + sign * 10], 0.35), [150, 103 + sign * 10], gold, 6.2)
    }
    s += rect(161, 84, 24, 38, 5, shorts) + line([160, 86], [160, 120], mint, 2.8)
    for (const sign of [-1, 1]) {
      const q = sign * side,
        joint = [174, 103 + sign * 10]
      const knee = [191 - 42 * q, 103 + sign * (30 - 8 * Math.max(0, q))]
      const foot = [246 - 44 * q, 103 + sign * (27 + 11 * Math.max(0, q))]
      s += leg(joint, knee, foot, sign * 8, false, 1)
      s += dot(...knee, 8.6, skin, ink)
    }
    s += G(pos(...face) + ' rotate(' + (-90 - 29 * side) + ')', head(0, 0, 1.02, 0, true))
    for (const sign of [-1, 1]) {
      const shoulder = sh(sign),
        hand = add(face, -sign * 7 * side, sign * 16)
      const advance = Math.max(0, -side * sign)
      const e = [91 + 39 * advance, 103 + sign * (49 - 51 * advance) + 12 * side]
      s += arm(shoulder, e, hand, 10) + held(...hand)
    }
    return (
      s + (returning ? arcArrow([157, 148], [121, 179], [81, 175]) : arcArrow([81, 31], [121, 27], [157, 58]))
    )
  }
  function kneeRaise() {
    const hung = kind === 'hangingknee'
    const sh = hung ? [145, 76] : [142, 57]
    const waist = add(sh, 1, hung ? 30 : 35),
      hip = add(sh, 2 + 9 * t, (hung ? 45 : 53) - 6 * t * t)
    const face = add(sh, 7, -19)
    let s = G('translate(0 11)', floor(39, 321))
    if (hung) {
      // A slight angle reveals both hands on the same fixed overhead bar.
      s += beam([67, 12], [67, 186], 7) + beam([297, 42], [297, 186], 7)
      s += beam([48, 187], [86, 187], 7, steel) + beam([278, 187], [316, 187], 7, steel)
      s += beam([67, 12], [297, 42], 5) + line([101, 16.4], [217, 31.6], ink, 7)
    } else {
      s += beam([76, 186], [270, 186], 8, steel) + beam([105, 48], [105, 182], 8)
      s += beam([105, 138], [151, 186], 7) + beam([106, 58], [121, 83], 6)
      s += rect(114, 44, 14, 70, 6, shorts) + rect(66, 147, 47, 8, 2, steel)
      s += beam([105, 186], [79, 152], 6)
    }
    function drawArm(far) {
      const p = add(sh, far ? 8 : -6, far ? -3 : 2)
      if (hung) {
        const hand = far ? [185, 27.4] : [124, 19.4]
        return arm(p, mixPt(p, hand, 0.5), hand, 10, far ? deep : skin) + held(...hand)
      }
      const e = add(p, 0, 29),
        grip = add(e, 36, -4)
      const base = add(grip, 0, 15)
      return (
        beam([105, base[1]], base, 5, steel) +
        beam(base, add(grip, 0, -6), 4, steel) +
        rect(e[0] - 10, e[1] + 5, 42, 9, 4, shorts) +
        arm(p, e, grip, 11, far ? deep : skin) +
        held(...grip)
      )
    }
    function drawLeg(far) {
      const joint = add(hip, far ? 8 : -4, far ? -3 : 1)
      const k = near(joint, 1.44 - (hung ? 1.82 : 1.55) * t, hung ? 29 : 33)
      const ankle = near(k, 1.61 + 0.31 * t, hung ? 23 : 28)
      return leg(joint, k, ankle, 20 + 12 * t, far, 0.83)
    }
    s +=
      drawArm(true) +
      drawLeg(true) +
      trunk(hip, waist, sh) +
      neck(sh, face, 6, 0.86) +
      drawLeg(false) +
      drawArm(false)
    return s + arcArrow([210, 151], [250, 120], [223, 78])
  }

  function wheel() {
    // The wheel rolls without slipping. A fixed kneeling base, hip arc,
    // and two-link shoulder solve keep both hands on the moving axle.
    const knee = [126, 165],
      ankle = [72, 167]
    const hip = near(knee, -1.57 + 0.71 * t, 57)
    const center = [200 + 71 * t, 157]
    const sh = elbow(hip, center, 71, -1)
    const face = near(sh, angle(hip, sh), 24)
    let s = mat()
    s += leg(add(hip, 6, -3), add(knee, 10, -4), add(ankle, 11, -4), 180, true)
    s += arm(add(sh, 8, -4), mixPt(sh, center, 0.5), add(center, 8, -2), 10, deep)
    s += leg(hip, knee, ankle, 180) + trunk(hip, mixPt(hip, sh, 0.5), sh) + neck(sh, face, 83)
    s += turn(
      center,
      (71 * t) / 17,
      dot(0, 0, 17, shorts, ink) +
        dot(0, 0, 12, mint, ink) +
        line([-10, 0], [10, 0], steel, 4) +
        line([0, -10], [0, 10], steel, 4) +
        dot(0, -12, 2, gold),
    )
    s +=
      line(center, add(center, -7, 1), ink, 6) +
      arm(sh, mixPt(sh, center, 0.5), add(center, -5, 1), 11) +
      held(center[0] - 5, center[1] + 1)
    return s + arrow(165, 49, 237, 49)
  }

  function ballcrunch() {
    const hip = [191, 82],
      waist = [159, 64],
      a = -0.15 + 0.69 * t
    const sh = near(waist, a, -41),
      face = near(sh, a, -24, 0)
    const grip = near(sh, a, 12, -11),
      e = near(sh, a, 28, 7)
    let s = floor(23, 337) + dot(144, 127, 53, '#a1d4bf', ink)
    for (const offset of [-1, 0, 1]) {
      const y = 126 + offset * 14
      s += path('M95 ' + (y - 2) + ' Q144 ' + (y + 24) + ' 193 ' + (y - 2), 'none', '#68a493', 1.8)
    }
    s += path('M108 108 Q114 94 129 90', 'none', '#d7eee0', 5)
    s += dbLeg(hip, [237, 96], [260, 171], true)
    s += trunk(hip, waist, sh) + neck(sh, face, -90 + deg(a), 0.91)
    s += dbLeg(hip, [242, 108], [250, 173])
    s += arm(sh, e, grip, 11) + held(...grip)
    return s + arcArrow([43, 84], [33, 53], [60, 29])
  }
  return {
    climber: support,
    airbike: supine,
    bicycle,
    plank: support,
    deadbug: supine,
    reversecrunch: supine,
    hangingknee: kneeRaise,
    captain: kneeRaise,
    abwheel: wheel,
    ballcrunch,
  }
})()

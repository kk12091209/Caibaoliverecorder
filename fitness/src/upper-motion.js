// Joint-centred diagrams for presses, curls and supported hangs.
// The hands and handles are generated from the same world-space points.
const upperDraw = (() => {
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const rotate = (p, a, s) => G(pos(...p) + ' rotate(' + (a * 180) / Math.PI + ')', s)
  const shift = (p, a, x, y) => at(p, x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a))
  const mirrored = (p, sign, s) => G(pos(...p) + ' scale(' + sign + ' 1)', s)
  const band = (d) => path(d, 'none', ink, 6.6) + path(d, 'none', '#ec8253', 3.6)

  // Plan view. The elastic loop wraps the upper back in a chest press.
  // In external rotation it spans the hands; both elbows stay fixed.
  function elastic() {
    const press = kind === 'bandpress',
      y = press ? 66 : 74
    let s = oval(180, y + 16, 85, 50, '#193e3010')
    for (const sign of [-1, 1]) {
      const foot = [180 + sign * 19, y + (press ? 26 * sign : 19)]
      s += rotate(foot, -0.18 * sign, rect(-9, -17, 18, 39, 7, shorts) + line([-6, 7], [6, 7], gold, 2.5))
      s += limb([180 + sign * 10, y + 6], foot, 16, shorts)
    }
    s += rect(146, y - 15, 68, 40, 18, jersey)
    if (press) s += oval(180, y + 16, 23, 8, gold, ink)
    const hands = []
    for (const sign of [-1, 1]) {
      const sh = [180 + sign * 30, y],
        a = -0.43 + 1.35 * t
      const hand = press
        ? [180 + sign * (38 - 16 * t), y + 29 + 53 * t]
        : [180 + sign * (37 + 52 * Math.sin(a)), y + 27 + 52 * Math.cos(a)]
      hands.push(hand)
      const e = press ? elbow(sh, hand, 41.5, -sign) : [180 + sign * 37, y + 27]
      s += arm(sh, e, hand, 13)
      if (press) {
        s += band(
          'M180 ' +
            (y - 13) +
            ' L' +
            [180 + sign * 23, y - 14] +
            ' Q' +
            [180 + sign * 33, y - 14] +
            ' ' +
            [180 + sign * 32, y + 1] +
            ' L' +
            hand,
        )
        s += arrow(180 + sign * 89, 91, 180 + sign * 89, 147)
      } else {
        s += oval(...sh, 7, 6, gold, ink)
        s += arcArrow([180 + sign * 25, 176], [180 + sign * 80, 180], [180 + sign * 101, 133])
      }
    }
    if (!press) s += band('M' + hands[0] + ' L' + hands[1])
    for (const hand of hands) s += held(...hand)
    return s + crown(180, y - 6)
  }

  // A fixed lower-body position and a changing thoracic angle distinguish
  // the two crunches from a sit-up. The roller tracks the upper chest.
  function abmachine() {
    const hip = [145, 119],
      waist = [146, 100],
      a = 0.09 + 0.68 * t
    const chest = (x, y) => shift(waist, a, x, y)
    const sh = chest(0, -40),
      face = chest(1, -60)
    const pad = chest(23, -33),
      handle = chest(34, -29)
    let s = floor(34, 321) + beam([57, 175], [246, 175], 7) + stack(66, 27, 147, 20 * t)
    s +=
      beam([87, 174], [131, 103], 7) +
      beam([147, 127], [147, 174], 8) +
      beam([119, 95], [122, 126], 10, shorts) +
      beam([119, 132], [175, 132], 10, shorts)
    s += beam([83, 39], [125, 39], 5) + beam([125, 39], [125, 114], 5)
    s +=
      beam([124, 100], waist, 7, steel) +
      beam(waist, chest(-27, -33), 6) +
      beam(chest(-27, -33), pad, 7) +
      dot(...waist, 7, steel, ink)
    s += dot(...chest(-27, -33), 6, steel, ink) + dot(...chest(-27, -33), 3, gold, ink)
    s += dbLeg(hip, [187, 115], [189, 160], true) + arm(at(sh, -5, -4), chest(8, -16), handle, 9, deep)
    const spine = 'M' + hip + ' Q' + waist + ' ' + sh
    s +=
      limb(sh, face, 10) +
      path(spine, 'none', ink, 29) +
      path(spine, 'none', jersey, 25) +
      path('M154 110 Q155 96 ' + chest(8, -21), 'none', gold, 6.4) +
      head(...face, 0.9, (a * 180) / Math.PI)
    s += dbLeg(hip, [198, 119], [203, 161]) + beam([184, 172], [228, 172], 6, steel)
    s += beam([214, 172], [212, 151], 5) + dot(212, 151, 8, shorts, ink) + dot(212, 151, 3, mint, ink)
    s += dot(...pad, 11, shorts, ink) + dot(...pad, 6, steel, ink) + beam(pad, handle, 5, steel)
    s += arm(sh, chest(6, -15), handle, 10) + held(...handle)
    return s + arcArrow([238, 43], [263, 69], [253, 106])
  }
  function dbcrunch() {
    const hip = [166, 161],
      waist = [126, 163],
      a = 0.63 * t
    const sh = shift(waist, a, -38, -2),
      face = shift(sh, a, -25, -1)
    const bell = shift(sh, a, 14, -23)
    const elbowPoint = shift(sh, a, 27, -1)
    const grip = shift(bell, a, 7, 2)
    let s = floor(18, 342) + rect(26, 175, 308, 5, 2.5, jersey, ink, 1.4)
    s += dbLeg(hip, [209, 106], [252, 165], true)
    s += arm(at(sh, -4, -3), at(elbowPoint, -12, -4), at(bell, -7, -1), 10, deep)
    const spine = 'M' + hip + ' Q' + waist + ' ' + sh
    s +=
      limb(sh, face, 10) +
      path(spine, 'none', ink, 28) +
      path(spine, 'none', jersey, 24) +
      path('M154 154 Q126 154 ' + shift(sh, a, 12, -7), 'none', gold, 6.2)
    s += head(...face, 0.94, -90 + (a * 180) / Math.PI) + rect(155, 148, 22, 26, 6, shorts)
    s += dbLeg(hip, [214, 110], [243, 167])
    s += arm(sh, elbowPoint, grip, 10.5) + dbBell(bell, (a * 180) / Math.PI, 0.97)
    s += held(...shift(bell, a, -4, -2)) + held(...shift(bell, a, 4, 2))
    return s + arcArrow([45, 112], [55, 80], [87, 73])
  }

  function standingLegs() {
    let s = ''
    for (const sign of [-1, 1]) {
      const hip = [180 + 9 * sign, 112],
        knee = [180 + 13 * sign, 142],
        ankle = [180 + 18 * sign, 173]
      s += limb(hip, knee, 15) + limb(knee, ankle, 12) + dot(...knee, 5, skin)
      s += mirrored(ankle, sign, shoe(0, 0)) + limb(hip, [180 + sign * 11, 128], 20, shorts)
      s += line([180 + 17 * sign, 112], [180 + 20 * sign, 128], gold, 2.5)
    }
    return s + rect(161, 106, 38, 11, 3, shorts)
  }
  const tank = path(
    'M-16 3 L-16 -9 L-24 -36 Q-26 -49 -10 -50 Q0 -40 10 -50 Q26 -49 24 -36 L16 -9 L16 3Z',
    jersey,
  )
  function sidebend() {
    const tilt = 0.36 * t,
      waist = [180, 106]
    const shL = shift(waist, tilt, -22, -41),
      shR = shift(waist, tilt, 22, -41)
    const palmL = [162, 105],
      handR = at(shR, 8 - 6 * t, 59)
    let s = floor(54, 305) + standingLegs()
    s += rotate(
      waist,
      tilt,
      limb([0, -58], [0, -42], 10) +
        tank +
        path('M-15 -5 L-9 -8 L-10 -27 L-19 -32Z M15 -5 L9 -8 L10 -27 L19 -32Z', gold, ink, 1.3) +
        line([-15, 1], [15, 1], mint, 2.6) +
        head(0, -68, 0.91, 0, true),
    )
    s += arm(shL, elbow(shL, palmL, 29, 1), palmL, 10) + held(...palmL)
    s += arm(shR, mixPt(shR, handR, 0.5), handR, 11) + dbBell(handR, 0, 0.95) + held(...handR)
    return s + arcArrow([239, 53], [263, 82], [254, 117])
  }

  function shoulderpress() {
    const a = 0.83 - 0.68 * t
    let s =
      floor(22, 338) +
      beam([47, 175], [305, 175], 7) +
      beam([41, 35], [69, 15], 6) +
      stack(41, 30, 145, 23 * t) +
      beam([180, 131], [180, 174], 9) +
      rect(152, 49, 56, 83, 8, shorts) +
      rect(144, 131, 72, 10, 5, shorts)
    for (const sign of [-1, 1]) {
      const x = 180 + 111 * sign
      s += beam([x, 12], [x, 174], 6) + beam([x, 136], [x - 30 * sign, 174], 6)
      s += beam([x, 12], [180 + sign * 22, 12], 6)
      const knee = [180 + 32 * sign, 134],
        ankle = [180 + 37 * sign, 173]
      s += limb(knee, ankle, 12) + mirrored(ankle, sign, shoe(0, 0))
      s += limb([180 + 11 * sign, 125], knee, 19, shorts) + dot(...knee, 9, skin, ink)
    }
    s +=
      limb([180, 63], [180, 86], 11) +
      G(pos(180, 122), tank) +
      line([164, 122], [196, 122], mint, 2.6) +
      rect(162, 124, 36, 8, 3, shorts) +
      head(180, 54, 0.88, 0, true)
    for (const sign of [-1, 1]) {
      const axis = [180 + 111 * sign, 12],
        sh = [180 + 22 * sign, 81]
      const grip = at(axis, -sign * 80 * Math.cos(a), 80 * Math.sin(a))
      s += beam(axis, grip, 6) + dot(...axis, 7, mint, ink) + dot(...axis, 3, gold, ink)
      // The upper arm is foreshortened as the handle swings in.
      const dx = grip[0] - sh[0],
        dy = grip[1] - sh[1],
        d = Math.hypot(dx, dy)
      const upper = 38 - 7.25 * t,
        reach = (upper * upper - 30 * 30 + d * d) / (2 * d)
      const height = sign * Math.sqrt(Math.max(0, upper * upper - reach * reach))
      const e = shift(sh, Math.atan2(dy, dx), reach, height)
      s +=
        line(at(grip, -10, 0), at(grip, 10, 0), ink, 7) +
        arm(sh, e, grip, 11) +
        oval(...sh, 6.6, 6, gold, ink) +
        held(...grip)
      s += arrow(180 + sign * 88, 101, 180 + sign * 88, 62)
    }
    return s
  }
  // Keep both elbows extended and raise the whole grip by the same amount
  // as the shoulder girdle. The head and feet do not rise with the bar.
  function shrug() {
    const cable = kind === 'cableshrug',
      y = 67 - 11 * t
    let s = floor(32, 332)
    if (cable)
      s +=
        pulley(260, 162) +
        beam([260, 172], [212, 172], 5) +
        dot(211, 166, 7, mint, ink) +
        dot(211, 166, 3.3, steel, ink)
    let athlete = standingLegs() + limb([180, 44], [180, 64], 11)
    athlete += path(
      'M163 106 L163 96 Q150 ' +
        (y + 6) +
        ' 157 ' +
        (y - 4) +
        ' L172 54 Q180 62 188 54 L203 ' +
        (y - 4) +
        ' Q210 ' +
        (y + 6) +
        ' 197 96 L197 106Z',
      jersey,
    )
    athlete += line([164, 105], [196, 105], mint, 2.7)
    for (const sign of [-1, 1]) {
      const sh = [180 + 23 * sign, y],
        w = [180 + 31 * sign, y + 58]
      athlete += mirrored(
        [180, 0],
        sign,
        path('M7 54 L22 ' + (y - 6) + ' L21 ' + (y + 4) + ' Q9 64 7 54Z', gold, ink, 1.2),
      )
      athlete += arm(sh, mixPt(sh, w, 0.5), w, 11)
    }
    athlete += head(180, 36, 0.88, 0, true)
    if (cable) {
      // Oblique view. The attachment point sits over a low floor pulley;
      // the near end of the short bar projects a few pixels lower.
      const bar = [158, y + 58]
      s += G('translate(-24 0)', athlete)
      s +=
        line(bar, [211, 166], '#fffaf2', 4.6) +
        line(bar, [211, 166], ink, 2.4) +
        beam([115, y + 60], [201, y + 56], 4, steel)
      s += line([117, y + 60], [134, y + 59], ink, 7) + line([179, y + 57], [199, y + 56], ink, 7)
      s += dot(...bar, 4, gold, ink) + held(125, y + 59) + held(187, y + 57)
    } else {
      s += athlete + beam([77, y + 58], [283, y + 58], 3.6, '#d6e3db')
      for (const sign of [-1, 1]) {
        s += mirrored(
          [180, y + 58],
          sign,
          rect(78, -20, 11, 40, 3, '#365a57') +
            rect(89, -18, 7, 36, 2, '#496866') +
            line([74, -4], [74, 4], gold, 4) +
            line([97, 0], [103, 0], ink, 6),
        )
        s += held(180 + sign * 31, y + 58)
      }
    }
    for (const sign of [-1, 1]) {
      const x = (cable ? 156 : 180) + sign * 63
      s += arrow(x, 83, x, 44)
    }
    return s
  }

  // Both hands are fixed to the same overhead rail. In the assisted
  // version the elbows remain straight; the knees flex to clear the step.
  function overhead() {
    const hang = kind === 'hang',
      shiftY = hang ? 0 : 42 * t,
      lift = hang ? 5 * t : 0
    const y = 91 - shiftY,
      hipY = y + 37 - lift,
      headY = y - 23 - lift
    let s =
      G('translate(0 12)', floor(39, 321)) +
      beam([72, 44], [72, 188], 7) +
      beam([288, 44], [288, 188], 7) +
      beam([54, 188], [90, 188], 7, steel) +
      beam([270, 188], [306, 188], 7, steel)
    s += beam([72, 44], [288, 44], 5, steel) + line([113, 44], [247, 44], ink, 7)
    if (hang) s += rect(128, 178, 104, 14, 3, steel) + rect(125, 175, 110, 6, 3, shorts)
    else s += arrow(249, 120, 249, 64)
    for (const sign of [-1, 1]) {
      const hip = [180 + 8 * sign, hipY]
      const knee = [180 + sign * (12 + (hang ? 4 * t : 2)), hipY + 20 - (hang ? 2 * t : 0)]
      const ankle = [180 + sign * 11, hipY + 40 - (hang ? 5 * t : 0)]
      s += limb(hip, knee, 13) + limb(knee, ankle, 10) + dot(...knee, 5, skin)
      s += mirrored(ankle, sign, G('scale(.78 .88)', shoe(0, 0)))
      s +=
        limb(hip, mixPt(hip, knee, 0.6), 17, shorts) +
        line([180 + 15 * sign, hipY], [180 + 18 * sign, hipY + 12], gold, 2)
      if (hang) s += arrow(180 + sign * 45, 166, 180 + sign * 45, 142)
    }
    s += limb([180, headY + 8], [180, y], 10)
    s += G(
      pos(180, hipY) + ' scale(.85 .88)',
      tank +
        (hang ? '' : path('M-21 -35 L-11 -31 L-13 -12Z M21 -35 L11 -31 L13 -12Z', gold, ink, 1.1)) +
        line([-16, -1], [16, -1], mint, 2.6) +
        rect(-17, 1, 34, 8, 3, shorts),
    )
    s += head(180, headY, 0.78, 0, true)
    for (const sign of [-1, 1]) {
      const sh = [180 + 17 * sign, y],
        grip = [180 + 35 * sign, 44]
      const e = hang ? mixPt(sh, grip, 0.5) : elbow(sh, grip, 25.3, sign)
      s += arm(sh, e, grip, 10)
      if (hang) s += line(mixPt(e, grip, 0.12), mixPt(e, grip, 0.57), gold, 4.7)
      s += held(...grip) + line(at(grip, -2, -3), at(grip, -2, 0), deep, 1.3)
    }
    return s
  }
  return {
    bandpress: elastic,
    abmachine,
    dbcrunch,
    sidebend,
    shoulderpress,
    bbshrug: shrug,
    cableshrug: shrug,
    pullup: overhead,
    hang: overhead,
    bander: elastic,
  }
})()

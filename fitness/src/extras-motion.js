// Small joint movements are drawn at two scales. The detail and the
// full-body pose always rotate by the same angle about the same joint.
const extrasDraw = (() => {
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const deg = (a) => (a * 180) / Math.PI
  const rot = (p, a, html) => G(pos(...p) + ' rotate(' + deg(a) + ')', html)
  const cap = (p, scale, a = 0) => G(pos(...p) + ' scale(' + scale + ')', dbCap([0, 0], deg(a)))
  const detail = (joint, html) =>
    line(joint, [220, 99], steel, 1.6, 'stroke-dasharray="3 5"') + dot(263, 99, 70, '#fffdf6', mint) + html

  function wrist() {
    const up = kind === 'wristcurl'
    const angle = up ? 0.36 - 0.95 * t : 0.28 - 0.76 * t
    const hip = [85, 119],
      sh = [113, 74],
      e = [112, 105],
      w = [149, 105]
    const hand = at(w, 12 * Math.cos(angle), 12 * Math.sin(angle))
    let s = floor(25, 183) + dbBench(38, 131, 79)
    s +=
      dbLeg(hip, [125, 118], [120, 173], true) +
      arm([120, 74], [99, 100], [124, 107], 10, deep) +
      held(124, 107)
    s += dbShirt(hip, sh) + dbLeg(hip, [138, 120], [143, 173])
    s +=
      arm(sh, e, w, 11) +
      oval(124, 105 + (up ? -2 : 2), 9, 2.9, gold) +
      limb(w, hand, 8) +
      cap(hand, 0.86, angle)
    // In the enlarged oblique view the four fingers curl around the shaft.
    // Mirror the grip, not its path, for the palm-down variation.
    const grip = G(
      'scale(1 ' + (up ? 1 : -1) + ')',
      path('M-4 -8 L10 -10 Q19 -15 28 -13 Q37 -12 37 -3 L36 10 Q32 17 19 15 L-3 9Z', skin) +
        oval(15, -10, 9.8, 13, '#365c58', ink) +
        beam([15, -10], [39, 7], 5.5, '#c0d0cb') +
        path('M8 1 Q9 -6 14 -5 L31 1 Q37 3 35 8 L32 12 Q26 18 15 14 L8 9', skin) +
        path('M15 1 L13 8 M22 4 L20 11 M28 6 L26 13', 'none', deep, 1.7) +
        path('M-1 0 Q5 -9 14 -9 L23 -7 Q28 -2 22 0 L13 -1 L9 3', skin) +
        oval(37, 6, 10, 14, '#365c58', ink) +
        oval(41, 8, 10, 14, '#294e4b', ink) +
        oval(41, 8, 4.1, 5.7, gold, ink),
    )
    s += detail(
      [174, 105],
      path('M203 86 L242 90 L242 108 L203 112', skin) +
        oval(218, 99 + (up ? -6 : 6), 12, 3.9, gold) +
        rot([242, 97], angle, grip) +
        rect(224, 87, 10, 24, 3, shorts) +
        line([228, 89], [228, 109], gold, 2) +
        arcArrow([301, 126], [323, 98], [295, 64]) +
        '<text x="263" y="154" text-anchor="middle" font-family="system-ui,sans-serif" font-size="14" font-weight="700" fill="' +
        ink +
        '">' +
        (up ? '掌心向上' : '掌心向下') +
        '</text>',
    )
    return s
  }

  function shrug() {
    const y = 67 - 11 * t
    let s = floor(57, 303)
    for (const side of [-1, 1]) {
      const hip = [180 + side * 9, 112],
        knee = [180 + side * 13, 142],
        ankle = [180 + side * 17, 173]
      s += limb(hip, knee, 15) + limb(knee, ankle, 12) + dot(...knee, 5, skin)
      s += G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0))
      s +=
        limb(hip, [180 + side * 11, 127], 20, shorts) +
        line([180 + side * 18, 112], [180 + side * 20, 127], gold, 2)
    }
    s += limb([180, 44], [180, 64], 11)
    s += path(
      'M163 111 L163 96 Q150 ' +
        (y + 6) +
        ' 157 ' +
        (y - 4) +
        ' L172 54 Q180 62 188 54 L203 ' +
        (y - 4) +
        ' Q210 ' +
        (y + 6) +
        ' 197 96 L197 111Z',
      jersey,
    )
    s += rect(161, 106, 38, 10, 3, shorts) + line([163, 105], [197, 105], mint, 2.5)
    for (const side of [-1, 1]) {
      const sh = [180 + 23 * side, y],
        w = [180 + 34 * side, y + 58]
      s += G(
        'translate(180 0) scale(' + side + ' 1)',
        path('M7 54 L22 ' + (y - 6) + ' L21 ' + (y + 4) + ' Q9 64 7 54Z', gold, ink, 1.2),
      )
      s += arm(sh, at(sh, 6 * side, 29), w, 11) + held(...w) + cap(w, 0.92)
      s += arrow(180 + side * 63, 87, 180 + side * 63, 48)
    }
    return s + head(180, 36, 0.88, 0, true)
  }

  // Oblique view from the head end. Fixed contact shadows beneath each
  // hand make lift visible without turning elevation into abduction.
  function proneY() {
    let s = path(
      'M88 14 H272 Q280 14 283 25 L331 178 Q335 191 319 191 H41 Q25 191 29 178 L77 25 Q80 14 88 14Z',
      '#e4efea',
      mint,
      1.6,
    )
    s += oval(180, 138, 40, 16, '#1a45331c')
    for (const side of [-1, 1]) {
      const hip = [180 + side * 11, 76],
        ankle = [180 + side * 17, 34]
      s += limb(hip, ankle, 13) + limb(hip, [180 + side * 13, 59], 18, shorts)
      s += line([180 + side * 5, 60], [180 + side * 20, 60], gold, 2)
      s += G(
        pos(...ankle) + ' rotate(' + side * 8 + ')',
        rect(-7, -15, 14, 24, 6, shorts) + line([-5, -6], [5, -6], gold, 2),
      )
    }
    s +=
      rect(159, 68, 42, 12, 5, shorts) +
      path(
        'M162 78 H198 Q202 95 210 107 Q214 119 200 123 Q180 117 160 123 Q146 119 150 107 Q158 95 162 78Z',
        jersey,
      )
    s += line([163, 81], [197, 81], mint, 2.6)
    for (const side of [-1, 1]) {
      const sh = [180 + side * 26, 112]
      const hand = [180 + side * (90 - 3 * t), 165 - 21 * t]
      s += G(
        'translate(180 0) scale(' + side + ' 1)',
        path('M2 86 Q10 98 22 105 L13 111 Q3 107 2 86Z', gold, ink, 1.2) +
          line([28, 128], [90, 169], '#193e301a', 13),
      )
      s += arm(sh, mixPt(sh, hand, 0.5), hand, 12)
      s += G(
        pos(...hand) + ' scale(' + side + ' 1)',
        path('M-5 -4 L-6 -11 Q-5 -15 -1 -13 L2 -6 Q11 -6 10 2 L8 6 Q6 10 -1 7 L-5 4', skin),
      )
      s += arrow(180 + 115 * side, 169, 180 + 115 * side, 130)
    }
    s += limb([180, 115], [180, 133], 13)
    return s + G('translate(180 134) scale(.98 .83)', crown(0, 0, 180))
  }

  function cableER() {
    // The arm on the side opposite the stack pivots around a fixed elbow.
    const pin = [81, 132],
      e = [221, 102],
      a = -0.99 + 1.88 * t
    const hand = at(e, 53 * Math.sin(a), 53 * Math.cos(a))
    let s = oval(185, 86, 76, 48, '#193e3011')
    s += rect(30, 53, 45, 95, 8, mint) + rect(37, 61, 31, 77, 6, steel)
    for (const y of [76, 118]) s += dot(52, y, 8, '#e6efe6', ink) + dot(52, y, 3, steel)
    s += beam([65, 132], pin, 8) + dot(...pin, 8, steel, ink) + dot(...pin, 3.6, gold, ink)
    for (const side of [-1, 1]) {
      s += G(
        pos(184 + side * 18, 98) + ' rotate(' + -side * 10 + ')',
        rect(-8, -18, 16, 40, 8, shorts) + line([-6, 7], [6, 7], gold, 2.4),
      )
    }
    s +=
      rect(155, 66, 58, 36, 15, jersey) + arm([154, 77], [148, 93], [150, 111], 12, deep) + held(150, 111)
    s += arm([214, 77], e, hand, 13) + oval(214, 77, 7, 6, gold, ink)
    s += crown(184, 76) + dGrip(hand, pin) + held(...hand)
    return s + arcArrow([172, 161], [221, 202], [273, 157])
  }
  function lyingER() {
    // Looking diagonally along the mat from in front of the head. A
    // circular forearm path projects to an ellipse in this view.
    const e = [143, 100],
      a = -0.22 + 1.5 * t
    const hand = at(e, 31 * Math.cos(a), 22 * Math.cos(a) - 39 * Math.sin(a))
    let s = path(
      'M24 155 L285 82 Q293 80 298 86 L335 134 Q342 141 333 144 L77 199 Q68 201 63 196 L23 164 Q19 159 24 155Z',
      '#e4efea',
      mint,
      1.7,
    )
    s += G('translate(182 127) rotate(-13)', oval(0, 0, 126, 21, '#193e3018'))
    s += G('translate(72 158) rotate(-13)', rect(-26, -12, 52, 24, 8, '#fbfbef', steel))
    for (const far of [true, false]) {
      const hip = far ? [174, 124] : [176, 100],
        knee = far ? [230, 121] : [227, 104],
        ankle = far ? [273, 105] : [271, 89]
      const tone = far ? deep : skin
      s +=
        limb(hip, knee, 16, tone) + limb(knee, ankle, 13, tone) + dot(...knee, 5, tone) + shoe(...ankle, 55)
      s +=
        limb(hip, mixPt(hip, knee, 0.45), 22, shorts) +
        line([197, hip[1] - 8], [195, hip[1] + 8], gold, 2.7)
    }
    s += arm([114, 150], [145, 159], [177, 153], 11, deep) + palm(177, 153, -10)
    s += limb([85, 130], [112, 129], 13)
    s += G(
      'translate(107 132) rotate(-13)',
      path('M0 -25 Q-12 -24 -9 -10 L-8 12 Q-8 28 7 26 L57 17 H66 V-17 L50 -17Z', jersey) +
        rect(62, -19, 18, 38, 5, shorts) +
        line([61, -16], [61, 16], mint, 2.8),
    )
    s += head(76, 132, 0.99, -103, true)
    s +=
      arm([106, 109], e, hand, 12) +
      oval(106, 109, 7, 6, gold, ink) +
      G(
        pos(...hand) + ' rotate(-13)',
        rect(-16, -9, 8, 18, 2, mint, mint, 3.7) + rect(8, -9, 8, 18, 2, mint, mint, 3.7),
      ) +
      dbBell(hand, -13, 0.99) +
      held(...hand)
    return s + arcArrow([217, 84], [210, 49], [178, 36])
  }

  function pulldown() {
    const sh = [141, 86]
    const center = [163 + 4 * t, 28 + 67 * t]
    const point = (x) => at(center, x, x * 0.14)
    let s = floor(41, 322) + beam([90, 175], [301, 175], 7) + stack(276, 12, 160, 27 * t)
    s += beam([248, 174], [248, 14], 7) + beam([249, 14], [163, 14], 7) + beam([250, 44], [219, 15], 5)
    s += line([275, 15], [163, 15], ink, 2.3) + dot(163, 14, 7, mint, ink) + dot(163, 14, 3, gold, ink)
    s += beam([146, 149], [146, 173], 7) + rect(109, 144, 76, 10, 4, shorts)
    const nearSh = at(sh, 18, 3.5),
      farSh = at(sh, -17, -3.5)
    const near = point(45),
      far = point(-45)
    const sweep = Math.sin(Math.PI * t)
    const nearE = at(near, -21 + 3 * t + 10 * sweep, 27 - 3 * t)
    const farE = at(far, 1 - 13 * t - 13 * sweep, 31)
    s += dbLeg([137, 131], [165, 131], [164, 173], true) + arm(farSh, farE, far, 10, deep)
    s += G(
      'translate(148 133) rotate(-8)',
      limb([0, -45], [0, -57], 10) +
        path('M-15 -2 L-23 -40 Q-25 -52 -11 -54 Q0 -48 12 -53 Q25 -52 22 -39 L16 -1Z', jersey) +
        path('M-19 -41 Q-12 -36 -9 -36 L-12 -16Z M19 -41 Q12 -36 9 -36 L12 -16Z', gold, 'none') +
        line([-14, -5], [15, -5], mint, 2.8) +
        rect(-17, -2, 35, 14, 5, shorts) +
        head(2, -64, 0.8, 3, true),
    )
    s += dbLeg([155, 135], [203, 138], [204, 173])
    s +=
      beam([247, 128], [208, 128], 5) +
      beam([161, 119], [209, 128], 10, shorts) +
      dot(209, 128, 6.5, steel, ink) +
      dot(209, 128, 3, gold, ink)
    s += arm(nearSh, nearE, near, 11)
    s += line([163, 14], center, ink, 2.4) + beam(point(-54), point(54), 4, '#d8e6df')
    for (const side of [-1, 1]) {
      const end = at(point(68 * side), 0, 7)
      s += beam(point(54 * side), end, 4, steel) + line(point(36 * side), point(54 * side), ink, 7)
      s += held(...point(45 * side)) + line(point(53 * side), point(54 * side), gold, 6)
    }
    return s + dot(...center, 3.8, gold, ink) + arrow(68, 36, 68, 100)
  }

  function toes() {
    const wall = kind === 'walltoe',
      a = -0.39 * t
    const hip = wall ? [78, 116] : [81, 120],
      sh = wall ? [78, 65] : [83, 67]
    const knee = wall ? [105, 145] : [129, 120],
      heel = [131, 180]
    // Rotation around the heel keeps the shoe on the floor. The ankle
    // follows the same short arc on both the main figure and the inset.
    const foot = (base) => {
      const ankle = at(base, 5 * Math.cos(a) + 7 * Math.sin(a), 5 * Math.sin(a) - 7 * Math.cos(a))
      return { ankle, svg: rot(base, a, shoe(5, -7)) }
    }
    let s = floor(30, 182)
    s += wall ? rect(44, 14, 18, 166, 3, '#d3e3d9', steel, 1.7) : dbBench(41, 132, 69)
    const farFoot = foot(at(heel, -15, 0))
    const farKnee = at(knee, -11, -3),
      nearFoot = foot(heel)
    s += limb(hip, farKnee, 13, deep) + limb(farKnee, farFoot.ankle, 10, deep) + farFoot.svg
    s += dbShirt(hip, sh) + limb(hip, knee, 15) + limb(knee, nearFoot.ankle, 12) + dot(...knee, 5, skin)
    s += limb(hip, mixPt(hip, knee, 0.45), 21, shorts)
    const hem = mixPt(hip, knee, 0.45)
    s += rot(hem, Math.atan2(knee[1] - hip[1], knee[0] - hip[0]), line([0, -9], [0, 9], gold, 2.8))
    s +=
      line(
        at(mixPt(knee, nearFoot.ankle, 0.2), 3, -1),
        at(mixPt(knee, nearFoot.ankle, 0.75), 3, -1),
        gold,
        4.3,
      ) + nearFoot.svg
    s += wall
      ? arm(sh, [81, 93], [87, 119], 10) + palm(87, 119, 68)
      : arm(sh, [81, 94], [106, 107], 10) + palm(106, 107, 8)
    const pivot = [233, 133]
    let zoom = line([211, 134], [314, 134], steel, 1.8)
    zoom += wall
      ? path('M201 75 L230 119 H253 L226 61', skin) + line([223, 73], [238, 98], gold, 7)
      : path('M226 55 L230 119 H253 L255 55', skin) + line([246, 65], [246, 98], gold, 7)
    zoom += rot(pivot, a, G('scale(2.5)', shoe(5, -7)))
    zoom += dot(...pivot, 3.4, gold, ink) + arcArrow([310, 123], [317, 95], [296, 73])
    return s + detail([161, 167], zoom)
  }

  return {
    wristcurl: wrist,
    wristext: wrist,
    shrug,
    proney: proneY,
    cableer: cableER,
    dber: lyingER,
    pulldown,
    walltoe: toes,
    seatedtoe: toes,
  }
})()

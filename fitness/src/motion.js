// A compact, articulated diagram. All positions are in the same 360 × 206
// coordinate system. The wrist stays on the handle, floor or wall as appropriate.
function chestDiagram(kind, t, returning = false, arrows = true, cardioPhase) {
  const ink = '#163c36',
    steel = '#78948d',
    mint = '#c3d5cd',
    gold = '#f6b21a',
    skin = '#ffd6aa',
    deep = '#e6a573',
    jersey = '#197164',
    shorts = '#104c41',
    orange = '#cc640d'
  const G = (args, children) => '<g transform="' + args + '">' + children + '</g>'
  const pos = (x, y) => 'translate(' + x + ' ' + y + ')'
  const line = (p, q, color = ink, weight = 2, attrs = '') =>
    '<path d="M' +
    p +
    ' L' +
    q +
    '" stroke="' +
    color +
    '" stroke-width="' +
    weight +
    '" fill="none" ' +
    attrs +
    '/>'
  const path = (d, color, stroke = ink, w = 2) =>
    '<path d="' + d + '" fill="' + color + '" stroke="' + stroke + '" stroke-width="' + w + '"/>'
  const oval = (x, y, a, b, col, stroke = 'none', w = 1.8) =>
    '<ellipse cx="' +
    x +
    '" cy="' +
    y +
    '" rx="' +
    a +
    '" ry="' +
    b +
    '" fill="' +
    col +
    '" stroke="' +
    stroke +
    '" stroke-width="' +
    w +
    '"/>'
  const dot = (x, y, a, col, stroke) => oval(x, y, a, a, col, stroke)
  const rect = (x, y, w, h, r, color, stroke = ink, sw = 2) =>
    '<rect x="' +
    x +
    '" y="' +
    y +
    '" width="' +
    w +
    '" height="' +
    h +
    '" rx="' +
    r +
    '" fill="' +
    color +
    '" stroke="' +
    stroke +
    '" stroke-width="' +
    sw +
    '"/>'
  const beam = (a, b, wt = 8, c = mint) => line(a, b, ink, wt + 3) + line(a, b, c, wt)
  const limb = (a, b, w, c = skin) => beam(a, b, w, c)
  const shoe = (x, y, rot = 0) =>
    G(
      pos(x, y) + ' rotate(' + rot + ')',
      path('M-6 -6 Q-2 -2 6 -6 Q10 -1 18 1 Q22 3 20 7 L-6 7 Q-8 4 -6 -6Z', shorts) +
        line([-4, 5], [19, 5], '#fcf9ec', 2.6) +
        line([6, -2], [11, 0], gold, 2),
    )
  const palm = (x, y, rot = 0) => G(pos(x, y) + ' rotate(' + rot + ')', rect(-5, -3, 20, 8, 3, skin, ink, 1.5))
  const held = (x, y) => dot(x, y, 6.1, skin, ink) + line([x - 3, y - 4], [x + 1, y - 1], deep, 1.8)
  function head(x, y, s = 1, rot = 0, front = false) {
    let face = oval(0, 0, 15.5, 16.5, skin, ink, 2.25) + dot(-14, 2, 4.6, skin, ink)
    if (front) face += dot(14, 2, 4.6, skin, ink)
    else face += path('M14 0 L18 4 L14 6', skin)
    face += path(
      'M-15 0 Q-21 -5 -18 -11 L-22 -12 Q-19 -15 -15 -16 Q-16 -18 -14 -21 Q-8 -18 -3 -21 Q5 -25 11 -20 L10 -24 Q18 -23 18 -15 Q23 -13 19 -9 Q18 -6 13 -7 Q8 -9 6 -14 Q5 -7 -4 -6 L-2 -10 Q-6 -8 -11 -6 L-12 1Z',
      ink,
      ink,
      1.5,
    )
    face += path('M-15 -12 Q-9 -18 0 -17 Q-9 -15 -12 -11Z', '#49756a', 'none')
    for (const a of front ? [-6, 6] : [9])
      face +=
        oval(a, 1, 2.15, 2.9, '#33291b') +
        dot(a + 0.7, 0.04, 0.75, 'white') +
        line([a - 2.5, -3.5], [a + 0.9, -4], ink, 1.45)
    face +=
      path(front ? 'M-4 7 Q0 12 4 7' : 'M7 8 Q11 10 13 7', 'none', ink, 1.4) +
      oval(front ? -10 : 3, 5, 2.5, 1.3, '#ef9b80')
    if (currentProfile === 1) face += dot(-9, -21, 8, ink, ink) + line([-14, -18], [-7, -20], gold, 2.8)
    return G(pos(x, y) + ' rotate(' + rot + ') scale(' + s + ')', face)
  }
  function arrow(x1, y1, x2, y2, c = orange) {
    if (!arrows) return ''
    if (returning) [x1, y1, x2, y2] = [x2, y2, x1, y1]
    const theta = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI
    return (
      line([x1, y1], [x2, y2], c, 3.1) +
      G(pos(x2, y2) + ' rotate(' + theta + ')', path('M-8 -5 L1 0 L-8 5', 'none', c, 3.1))
    )
  }
  const mixPt = (p, q, k) => [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k]
  // Inverse kinematics of two similarly sized limb segments.
  const elbow = (p, q, len, side) => {
    const dx = q[0] - p[0],
      dy = q[1] - p[1],
      n = Math.hypot(dx, dy) || 1
    const h = (Math.sqrt(Math.max(0, len * len - 0.25 * n * n)) * side) / n
    return [(p[0] + q[0]) * 0.5 - dy * h, (p[1] + q[1]) * 0.5 + dx * h]
  }
  const arm = (s, e, w, r = 10, col = skin) =>
    limb(s, e, r + 1, col) +
    limb(e, w, r - 1, col) +
    dot(...e, r / 2 - 0.6, col) +
    line(mixPt(e, w, 0.68), mixPt(e, w, 0.82), shorts, r + 1) +
    line(mixPt(e, w, 0.74), mixPt(e, w, 0.77), gold, r + 0.8)
  function torso(hip, shoulder, faceScale = 0.91) {
    const dx = shoulder[0] - hip[0],
      dy = shoulder[1] - hip[1],
      len = Math.hypot(dx, dy),
      theta = (Math.atan2(dy, dx) * 180) / Math.PI + 90
    const body =
      path('M-10 2 Q-10 -18 -14 -40 Q-19 -59 -4 -59 L7 -57 Q19 -55 17 -43 Q12 -29 11 2Z', jersey) +
      (kind === 'curl' || kind === 'pressdown'
        ? ''
        : path('M6 -56 Q20 -55 17 -43 L14 -38 Q6 -39 1 -43Z', gold, ink, 1.4)) +
      line([-11, -5], [10, -5], mint, 2.8) +
      rect(-13, -2, 28, 15, 5, shorts)
    return G(
      pos(...hip) + ' rotate(' + theta + ')',
      limb([0, -len + 4], [0, -len - 9], 9) +
        G('scale(1 ' + len / 55 + ')', body) +
        head(1, -len - 18 * faceScale, faceScale),
    )
  }
  const floor = (a, b) => oval(180, 184, 129, 8, '#193e3011') + line([a, 181], [b, 181], '#98ada1', 1.55)
  const plate = (x, y) =>
    dot(x, y, 16, '#385456', ink) + dot(x, y, 11, '#273f42', '#5b7770') + dot(x, y, 4, '#e9f1ed', ink)
  function stack(x, y, h, raise = 0) {
    let s =
      rect(x - 18, y, 36, h, 7, '#dbe6df', ink) + rect(x - 12, y + 8, 24, h - 17, 3, '#f6fbf7', steel, 1.2)
    for (let side of [-1, 1]) s += line([x + side * 6, y + 11], [x + side * 6, y + h - 11], steel, 2)
    for (let i = 0; i < 7; i++)
      s += rect(x - 13, y + h - 16 - i * 7 - (i > 2 ? raise : 0), 26, 6, 1, '#395e58', ink, 1)
    return s + dot(x, y + h - 34 - raise, 3.8, gold, ink)
  }
  function press() {
    const incline = kind === 'incline',
      loaded = kind !== 'stack'
    const hip = [151, 119],
      sh = incline ? [123, 71] : [146, 65],
      angle = incline ? -26 : -5
    const wrist = incline ? [148 + 26 * t, 71 - 33 * t] : [169 + 36 * t, 81 - 4 * t]
    const hinge = incline ? [130, 9] : [180, 17]
    const e = elbow(sh, wrist, 31, 1)
    let s =
      floor(45, 315) +
      beam([65, 175], [244, 175], 7) +
      beam([150, 119], [150, 172]) +
      beam([151, 136], [82, 174])
    if (loaded) {
      s += beam([75, 173], [85, 25]) + beam([85, 25], hinge) + beam([79, 151], [122, 174])
      s += line([76, 136], [107, 136], ink, 6) + plate(91, 136)
    } else s += stack(82, 27, 149, 19 * t) + beam([100, 40], [110, 175], 5)
    s += G(pos(...hip) + ' rotate(' + angle + ')', rect(-25, -77, 12, 82, 4, shorts))
    s += rect(132, 128, 53, 8, 4, shorts) + dot(157, 146, 4.6, gold, ink)
    const knee = [205, 124],
      ankle = [212, 173]
    s += limb([156, 121], [194, 119], 14, deep) + limb([194, 119], [194, 173], 11, deep) + shoe(194, 173)
    s += torso(hip, sh) + limb(hip, knee, 15) + limb(knee, ankle, 12) + shoe(...ankle)
    s += limb(hip, [174, 121], 23, shorts) + line([174, 111], [173, 130], gold, 3)
    const joint = [wrist[0] + 11, wrist[1]]
    if (loaded) {
      s += beam(hinge, joint, 6) + beam([hinge[0], hinge[1]], [joint[0] + 12, joint[1] - 11], 5)
      s += plate(joint[0] + 13, joint[1] - 12) + dot(...hinge, 5, steel, ink)
    } else {
      const base = [161, 171]
      s += beam(base, joint, 6) + dot(...base, 5, steel, ink)
    }
    s += line(wrist, joint, ink, 7) + arm(sh, e, wrist, 11) + held(...wrist)
    s += incline ? arrow(225, 88, 253, 45) : arrow(241, 54, 286, 51)
    return s
  }
  function crown(cx, cy, spin = 0) {
    return G(
      pos(cx, cy) + ' rotate(' + spin + ')',
      dot(-18, 1, 5, skin, ink) +
        dot(18, 1, 5, skin, ink) +
        oval(0, 5, 18, 17, skin, ink) +
        path(
          'M-17 7 Q-23 -6 -13 -13 Q-15 -15 -13 -18 Q-8 -16 -5 -18 Q5 -23 11 -15 Q24 -11 18 7 L21 10 Q17 14 12 11 Q8 16 3 12 Q-2 19 -8 12 Q-17 14 -20 9Z',
          ink,
        ) +
        path('M-15 1 Q-12 -10 2 -12 Q-8 -9 -15 1Z', '#49756a', 'none') +
        (currentProfile === 1 ? dot(0, -16, 10, shorts, ink) + line([-6, -11], [6, -11], gold, 2) : ''),
    )
  }
  // Plan view keeps both shoulders, the individual handles and the cable
  // anchors visible. The athlete always faces the bottom edge of the frame.
  function topRack(front) {
    const edge = front ? 189 : 17
    let s = beam([38, edge], [322, edge], 6)
    for (const x of [38, 322]) {
      s += rect(x - 16, front ? 143 : 7, 32, 56, 8, mint)
      s += rect(x - 11, front ? 155 : 12, 22, 38, 5, steel)
      s += dot(x, edge + (front ? -4 : 4), 5, '#f8f8ea', ink)
      s += dot(x, front ? 156 : 50, 7, ink) + dot(x, front ? 156 : 50, 3, gold)
    }
    return s
  }

  function topAthlete(y, seated, backwards) {
    let s = ''
    if (seated) {
      s += rect(152, y - 12, 56, 60, 7, shorts)
      for (const side of [-1, 1]) {
        const knee = [180 + side * (backwards ? 33 : 21), y + 54]
        s += limb([180 + side * 10, y + 19], knee, 16, shorts) + dot(...knee, 9, skin, ink)
      }
      const padY = y + (backwards ? 22 : -29)
      s += rect(146, padY, 68, 15, 6, shorts)
    } else {
      s +=
        G(pos(158, y + 39) + ' rotate(11)', rect(-8, -18, 16, 38, 8, shorts) + line([-6, 6], [6, 6], gold, 2)) +
        G(pos(201, y - 16) + ' rotate(-11)', rect(-8, -18, 16, 38, 8, shorts) + line([-6, 6], [6, 6], gold, 2))
      s += limb([178, y + 8], [160, y + 34], 15, shorts) + limb([183, y + 8], [198, y - 8], 16, shorts)
    }
    s += rect(151, y - 10, 58, 35, 16, jersey)
    if (backwards && !seated) {
      for (const side of [-1, 1]) {
        const x = 180 + side * 21
        s += oval(x, y + 7, 7, 13, gold, ink)
      }
    } else if (!backwards) s += oval(180, y + 15, 22, 9, gold, ink)
    return s
  }

  function dGrip(hand, anchor) {
    // Swivelling D handle with its barrel perpendicular to the taut cable.
    const dx = anchor[0] - hand[0],
      dy = anchor[1] - hand[1],
      n = Math.hypot(dx, dy)
    const pin = [hand[0] + (15 * dx) / n, hand[1] + (15 * dy) / n]
    const a = [hand[0] - (8 * dy) / n, hand[1] + (8 * dx) / n],
      b = [hand[0] + (8 * dy) / n, hand[1] - (8 * dx) / n]
    return (
      (kind === 'lateral' ? line(anchor, pin, '#f6f8ee', 4.25) : '') +
      line(anchor, pin, ink, 2.1) +
      line(pin, a, steel, 2.8) +
      line(pin, b, steel, 2.8) +
      dot(...pin, 3.3, gold, ink) +
      line(a, b, ink, 5.5)
    )
  }

  function fly() {
    // Shoulder abduction reverses the fly path. The torso faces the pad
    // for reverse fly and the entire arm rotates with a gentle elbow bend.
    const cable = kind === 'cable',
      reverse = kind === 'reverse'
    const x = 180,
      y = reverse ? 65 : 77,
      theta = 0.073 + 1.497 * (reverse ? 1 - t : t)
    let s = oval(x, y + 8, 89, 42, '#213d3110')
    if (cable) s += topRack(false)
    else {
      const rackY = reverse ? 184 : 26
      s +=
        beam([180, rackY], [180, y + 32], 11) +
        rect(136, rackY - 14, 88, 28, 8, mint) +
        rect(147, rackY - 7, 66, 14, 5, steel)
      for (const side of [-1, 1]) {
        const axis = [x + side * 26, y]
        s += beam([x + side * 29, rackY], axis, 6) + dot(...axis, 9, mint, ink)
      }
    }
    s += topAthlete(y, !cable, reverse)
    for (const side of [-1, 1]) {
      const joint = [x + side * 26, y]
      const e = [joint[0] + side * 44 * Math.cos(theta), y + 44 * Math.sin(theta)]
      const hand = [e[0] + side * 41 * Math.cos(theta + 0.4), e[1] + 41 * Math.sin(theta + 0.4)]
      if (cable) s += dGrip(hand, [x + 142 * side, 50])
      else {
        // Separate the rigid machine lever from the athlete’s elbow.
        const pivot = [joint[0] + side * 17 * Math.cos(theta - 0.76), y + 17 * Math.sin(theta - 0.76)]
        s +=
          beam(joint, pivot, 6) +
          beam(pivot, hand, 6, steel) +
          dot(...pivot, 4, mint, ink) +
          dot(...hand, 8.5, steel, ink)
      }
      s += arm(joint, e, hand, 13) + held(...hand)
      if (reverse) s += oval(...joint, 6, 5, gold, ink)
      if (arrows) {
        const arc = (i) => [joint[0] + side * 102 * Math.cos(i), joint[1] + 102 * Math.sin(i)]
        const from = arc(0.397),
          mid = arc(0.87),
          to = arc(1.343)
        s += path('M' + from + ' Q' + [mid[0] + side * 7, mid[1] + 9] + ' ' + to, 'none', orange, 2.8)
        const opening = reverse !== returning
        const tip = opening ? from : to
        s += G(
          pos(...tip) + ' scale(' + side + ' 1) rotate(' + (opening ? -61 : 164) + ')',
          path('M-8 -5 L0 0 L-8 5', 'none', orange, 3),
        )
      }
    }
    return s + crown(180, y - 2)
  }

  function doubleCable() {
    const row = kind === 'row',
      y = row ? 61 : 81,
      anchorY = row ? 156 : 50
    let s = oval(180, y + 8, 91, 42, '#213d3110') + topRack(row) + topAthlete(y, false, row)
    for (const side of [-1, 1]) {
      const shoulder = [180 + 26 * side, y]
      const hand = row
        ? [180 + side * (30 + 6 * t), y + 78 - 62 * t]
        : [180 + side * (43 - 24 * t), y + 20 + 58 * t]
      // Foreshorten the upper arm in plan as the elbows tuck in, keeping
      // projected forearms on the line of the pulling or pushing movement.
      const e = row
        ? [180 + side * (32 + 10 * t + 9 * Math.sin(Math.PI * t)), y + 40 - 57 * t]
        : [180 + side * (53 - 31 * t + 11 * Math.sin(Math.PI * t)), y - 14 + 54 * t]
      s += dGrip(hand, [180 + 142 * side, anchorY]) + arm(shoulder, e, hand, 13) + held(...hand)
      if (row) s += arrow(180 + side * 95, y + 42, 180 + side * 95, y - 9)
      else s += arrow(180 + side * 89, y + 36, 180 + side * 73, y + 87)
    }
    return s + crown(180, y - 2)
  }
  function pulley(x, y, side = 1) {
    const center = x + 31 * side
    return (
      stack(center, 15, 159, 22 * t) +
      beam([x, 19], [center, 19], 5) +
      beam([x, 19], [x, 172], 5) +
      beam([x - 16 * side, 175], [center + 23 * side, 175], 7) +
      rect(x - 6, y - 10, 12, 20, 3, steel) +
      dot(x, y, 7, mint, ink) +
      dot(x, y, 3, gold, ink)
    )
  }
  function arcArrow(start, mid, end) {
    if (!arrows) return ''
    if (returning) [start, end] = [end, start]
    const angle = (Math.atan2(end[1] - mid[1], end[0] - mid[0]) * 180) / Math.PI
    return (
      path('M' + start + ' Q' + mid + ' ' + end, 'none', orange, 3) +
      G(pos(...end) + ' rotate(' + angle + ')', path('M-8 -5 L1 0 L-8 5', 'none', orange, 3))
    )
  }
  function rope(hand, far, anchor, behind = '') {
    const middle = mixPt(hand, far, 0.5)
    const pin = mixPt(middle, anchor, 27 / Math.hypot(anchor[0] - middle[0], anchor[1] - middle[1]))
    let s = line(anchor, pin, ink, 2.2)
    for (const grip of [far, hand]) {
      if (grip === hand) s += behind
      const end = mixPt(pin, grip, 1.32)
      s += line(pin, end, ink, 4.4) + dot(...end, 3.6, steel, ink) + held(...grip)
    }
    return s + dot(...pin, 3.5, gold, ink)
  }
  // Side projection keeps the elbows still as the forearms sweep a circle.
  function armCable() {
    const curl = kind === 'curl'
    const anchor = [curl ? 208 : 236, curl ? 165 : 27],
      hip = [124, 112],
      sh = [129, 61],
      e = [130, 90]
    const angle = curl ? 0.87 - 1.89 * t : 0.025 + 1.38 * t
    const hand = [130 + 30 * Math.cos(angle), 90 + 30 * Math.sin(angle)]
    const far = [hand[0] + 11 + (curl ? 4 : 6 * t), hand[1] - 4]
    let s = floor(69, 312) + pulley(...anchor)
    s += limb(hip, [119, 142], 14, deep) + limb([119, 142], [107, 173], 11, deep) + shoe(107, 173)
    s += arm([138, 59], [141, 87], far, 10, deep) + torso(hip, sh)
    s += limb(hip, [138, 141], 15) + limb([138, 141], [134, 173], 11) + shoe(134, 173)
    s += limb(hip, [132, 128], 22, shorts) + line([123, 132], [140, 124], gold, 3)
    s += arm(sh, e, hand, 11)
    const offset = curl ? 2.1 : -1.8
    s += oval(sh[0] + offset, 75, 3.5, 9, gold)
    if (curl) {
      const clip = mixPt(hand, far, 0.5)
      s += line(anchor, clip, ink, 2.2) + line(mixPt(hand, far, -0.65), mixPt(hand, far, 1.65), ink, 6)
      s += dot(...clip, 3.5, gold, ink) + held(...far) + held(...hand)
      s += arcArrow([189, 103], [201, 69], [171, 42])
    } else {
      s += rope(hand, far, anchor) + arcArrow([208, 75], [207, 111], [178, 132])
    }
    return s
  }

  function lateral() {
    const anchor = [103, 160],
      sh = [206, 66]
    const angle = -0.65 + 2.15 * t
    const e = [sh[0] + 31 * Math.sin(angle), sh[1] + 31 * Math.cos(angle)]
    const hand = [e[0] + 31 * Math.sin(angle + 0.13), e[1] + 31 * Math.cos(angle + 0.13)]
    let s = floor(39, 301) + pulley(...anchor, -1)
    for (const side of [-1, 1]) {
      const hip = [184 + side * 9, 111],
        knee = [184 + side * 14, 142],
        ankle = [184 + side * 18, 173]
      s += limb(hip, knee, 15) + limb(knee, ankle, 12)
      s += G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0))
      s += limb(hip, [184 + side * 12, 127], 20, shorts)
      s += line([184 + side * 17, 111], [184 + side * 20, 128], gold, 2)
    }
    s += arm([162, 66], [148, 90], [164, 105], 10, deep)
    s +=
      limb([184, 49], [184, 62], 10) +
      path(
        'M169 58 Q156 59 160 73 L167 94 L166 111 L202 111 L201 94 L208 73 Q212 59 199 58 L192 56 Q184 65 176 56Z',
        jersey,
      )
    s += rect(165, 106, 38, 9, 3, shorts) + line([167, 105], [201, 105], mint, 2.5) + held(164, 105)
    s +=
      head(184, 39, 0.91, 0, true) +
      dGrip(hand, anchor) +
      arm(sh, e, hand, 11) +
      dot(...sh, 6, gold, ink) +
      held(...hand)
    return s + arcArrow([241, 140], [283, 120], [283, 77])
  }

  function crunch() {
    const anchor = [236, 21],
      hip = [130, 124]
    const lower = 0.16 + 0.11 * t,
      upper = 0.92 + 0.96 * t
    const rise = (p, a, l) => [p[0] + l * Math.sin(a), p[1] - l * Math.cos(a)]
    const waist = rise(hip, lower, 27),
      sh = rise(waist, upper, 32),
      face = rise(sh, upper, 21)
    const moveForward = (p, l) => [p[0] + l * Math.cos(upper), p[1] + l * Math.sin(upper)]
    const hand = moveForward(face, -9),
      far = moveForward(face, 2)
    const e = moveForward(rise(sh, upper, 5), 26)
    let s = floor(39, 321) + pulley(...anchor)
    s += rect(44, 174, 146, 6, 3, jersey)
    s += limb(hip, [154, 165], 16, deep) + limb([154, 165], [90, 165], 12, deep) + shoe(90, 165, 175)
    s += arm(sh, moveForward(e, 9), far, 10, deep)
    s += limb(sh, face, 11)
    // The pelvis stays over the knees. A curved torso joins the lumbar and
    // thoracic angles, carrying the head and both hands as a single unit.
    const spine = 'M' + hip + ' Q' + waist + ' ' + sh
    s += path(spine, 'none', ink, 30) + path(spine, 'none', jersey, 26)
    s += path(
      'M' +
        [hip[0] + 10, hip[1] - 4] +
        ' Q' +
        moveForward(waist, 12) +
        ' ' +
        moveForward(mixPt(waist, sh, 0.5), 10),
      'none',
      gold,
      6,
    )
    s += limb(hip, [142, 166], 16) + limb([142, 166], [82, 166], 13) + shoe(82, 166, 175)
    s += limb(hip, [135, 141], 24, shorts) + line([125, 144], [145, 138], gold, 3)
    const near = head(...face, 0.96, (upper * 180) / Math.PI) + arm(sh, e, hand, 11)
    s += rope(hand, far, anchor, near)
    return s + arcArrow([216, 107], [216, 148], [185, 160])
  }
  function push() {
    const knee = kind === 'knees'
    const anchor = knee ? [103, 175] : [56, 163],
      radius = knee ? 144 : 194
    const theta = (knee ? -0.663 : -0.408) + t * (knee ? 0.468 : 0.331)
    const sh = [anchor[0] + radius * Math.cos(theta), anchor[1] + radius * Math.sin(theta)]
    const wr = [knee ? 217 : 234, 175],
      hip = mixPt(anchor, sh, knee ? 0.53 : 0.65)
    const shin = mixPt(anchor, hip, 0.52)
    let s = floor(25, 328)
    const e = [wr[0] - 3 - 11 * t, wr[1] - 44 + 5 * t]
    s += arm([sh[0] - 7, sh[1] + 2], [e[0] - 7, e[1] + 2], [wr[0] - 9, 175], 11, deep)
    if (knee) s += limb(anchor, [49, 156], 13) + shoe(49, 156, 120)
    else s += shoe(...anchor, 68) + limb(anchor, shin, 13)
    const q = knee ? anchor : shin
    s += limb(q, hip, 16) + dot(...q, 6.8, skin)
    s += limb(hip, mixPt(hip, q, 0.49), 23, shorts) + torso(hip, sh, 1.03)
    s += G(
      pos(...mixPt(hip, q, 0.411)) + ' rotate(' + (theta * 180) / Math.PI + ')',
      line([0, -9], [0, 9], gold, 3),
    )
    s += arm(sh, e, wr, 12) + palm(...wr)
    s += arrow(312, 91, 312, 146)
    return s
  }
  function wall() {
    const bottom = [124, 172],
      theta = 0.08 + t * 0.365
    const sh = [bottom[0] + Math.sin(theta) * 111, bottom[1] - Math.cos(theta) * 111]
    const wr = [201, 78],
      hip = mixPt(bottom, sh, 0.5)
    return (
      floor(63, 293) +
      rect(208, 9, 16, 171, 3, '#c8d8d0', steel, 1.6) +
      limb(hip, bottom, 14) +
      shoe(...bottom) +
      torso(hip, sh, 0.9) +
      limb(hip, mixPt(hip, bottom, 0.345), 22, shorts) +
      arm(sh, elbow(sh, wr, 35, 1), wr, 10) +
      palm(...wr, -90) +
      arrow(87, 66, 111, 66)
    )
  }
  function wide() {
    // View from above: hand positions are fixed on either side of the chest.
    const sX = 229 + 20 * t
    let s = rect(25, 8, 310, 190, 18, '#e3eee7', '#bed5c9', 1.5)
    for (const side of [-1, 1]) {
      const foot = [59, 103 + side * 11],
        hip = [157 + 8 * t, 103 + side * 11]
      s +=
        limb(foot, hip, 15, skin) +
        G(pos(...foot), rect(-16, -8, 26, 15, 7, shorts) + line([-6, -6], [-6, 6], gold, 3))
      s += limb(mixPt(hip, foot, 0.46), hip, 20, shorts)
    }
    s += path(
      'M150 85 Q182 88 ' +
        (sX - 14) +
        ' 73 Q' +
        (sX + 27) +
        ' 70 ' +
        (sX + 13) +
        ' 103 Q' +
        (sX + 27) +
        ' 136 ' +
        (sX - 14) +
        ' 133 Q182 118 150 121Z',
      jersey,
    )
    s += rect(140, 83, 25, 40, 6, shorts) + line([158, 86], [158, 119], gold, 3)
    for (const side of [-1, 1]) {
      const sh = [sX, 103 + side * 25],
        hand = [228, 103 + side * 56]
      const e = [sX - 6 - t * 32, 103 + side * (40 + 16 * t)]
      s += arm(sh, e, hand, 13) + palm(...hand)
      if (arrows)
        s +=
          line([291, 103], [291, hand[1]], orange, 2) +
          line([285, hand[1]], [297, hand[1]], orange, 2.6) +
          line([249, hand[1]], [282, hand[1]], steel, 1.5, 'stroke-dasharray="3 4"')
    }
    return s + crown(sX + 23, 103, -90)
  }
  function smithPress() {
    const sh = [163, 122],
      wr = [171 + 4 * t, 67 + t * 35],
      hip = [227, 122]
    let s =
      floor(43, 317) + beam([115, 24], [115, 175]) + beam([115, 27], [201, 27]) + beam([201, 27], [201, 174])
    s += beam([166, 25], [183, 176], 4) + beam([98, 176], [277, 176])
    s += beam([145, 139], [145, 175]) + beam([219, 139], [219, 175]) + rect(104, 134, 139, 10, 4, shorts)
    s += limb(hip, [263, 117], 15) + limb([263, 117], [257, 173], 12) + shoe(257, 173) + torso(hip, sh, 0.89)
    s += limb(hip, [245, 120], 21, shorts) + line([244, 111], [246, 129], gold, 3)
    s += arm(sh, [174 + t * 9, wr[1] + 30], wr, 11) + held(...wr)
    s +=
      line([166, wr[1]], [179, wr[1]], ink, 8) +
      dot(wr[0], wr[1], 11, steel, ink) +
      dot(wr[0], wr[1], 5, mint, ink)
    s += arrow(235, 64, 235, 96)
    return s
  }
  // The build includes the drawing tables in this scope so all diagrams
  // share the same figure, palette, handles and joint helpers.
  /* EXTRA_DRAWINGS */
  const draw = {
    ...dumbbellDraw,
    ...barbellDraw,
    ...legsDraw,
    ...coreDraw,
    ...extrasDraw,
    ...armsDraw,
    ...lowerDraw,
    ...absDraw,
    ...hipsDraw,
    ...stationsDraw,
    ...cardioDraw,
    ...racksDraw,
    ...leggearDraw,
    ...uppergearDraw,
    ...functionalDraw,
    ...dbplusDraw,
    ...bbplusDraw,
    ...pulleyDraw,
    ...moregearDraw,
    ...bodyplusDraw,
    ...pushsetDraw,
    ...midsetDraw,
    ...legsetDraw,
    ...stationsplusDraw,
    ...upperDraw,
    plate: press,
    incline: press,
    smith: smithPress,
    stack: press,
    fly,
    cable: fly,
    reverse: fly,
    cablepress: doubleCable,
    row: doubleCable,
    curl: armCable,
    pressdown: armCable,
    lateral,
    crunch,
    push,
    knees: push,
    wall,
    wide,
  }[kind]
  const drawing = draw()
  return (
    '<svg class="diagram" aria-hidden="true" viewBox="0 0 360 206" fill="none" stroke-linejoin="round" stroke-linecap="round">' +
    drawing +
    '</svg>'
  )
}

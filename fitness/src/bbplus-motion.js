// A common shaft projection keeps both hands on the same rigid bar.
// A negative near side lets the far sleeve disappear behind the torso.
const bbplusDraw = (() => {
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const polar = (p, a, r, d = 0) => at(p, r * Math.cos(a) - d * Math.sin(a), r * Math.sin(a) + d * Math.cos(a))
  const angle = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0])
  const local = (p, a, s) => G(pos(...p) + ' rotate(' + (180 * a) / Math.PI + ')', s)
  const mark = (p, q, r = 0.5, d = 0) => local(mixPt(p, q, r), angle(p, q), oval(0, d, 7.6, 3.3, gold))
  function bar(center, width = 49, grip = 13, r = 15, slope = 0.13, side = 1) {
    const P = (x) => at(center, side * x, slope * x)
    const end = (k) =>
      local(
        P(width * k),
        Math.atan(side * slope),
        oval(-4 * side, 0, r * 0.68, r, '#527572', ink) +
          oval(0, 0, r * 0.68, r, '#304c4a', ink) +
          oval(0, 0, r * 0.48, r * 0.76, '#203e39', steel, 1.3) +
          dot(0, 0, 4.5, mint, ink) +
          dot(0, 0, 2, steel) +
          (kind === 'bbroll' ? dot(6 * Math.sin(5.2 * t), 10 * Math.cos(5.2 * t), 2, gold) : ''),
      )
    const shaft = (a, b) => beam(P(a), P(b), 3.6, '#dce8df')
    const clip = (s) =>
      line(P((width - 11) * s), P((width - 9) * s), ink, 8) +
      line(P((width - 11) * s), P((width - 9) * s), gold, 5)
    return {
      near: P(grip),
      far: P(-grip),
      behind: end(-1) + shaft(-width, 0) + clip(-1),
      front: shaft(0, width) + clip(1) + end(1) + beam(P(width), P(width + 6), 4, steel),
    }
  }
  function floorPress() {
    const sh = [137, 158],
      hip = [200, 158],
      ankle = [261, 166]
    const b = bar([137 + 15 * t, 98 + 39 * t], 58, 19, 15, 0.14)
    const near = at(sh, 9, 2),
      far = at(sh, -9, -2)
    // The rack's safety arms sit just below the working range. Stop the
    // descent when the upper arm reaches the mat rather than the chest.
    let s =
      floor(20, 325) +
      rect(86, 174, 209, 6, 3, mint, steel, 1.5) +
      beam([42, 175], [100, 175], 7) +
      beam([48, 175], [48, 62], 7) +
      beam([48, 90], [62, 90], 5) +
      line([62, 90], [62, 83], ink, 4) +
      beam([48, 146], [93, 146], 6, steel) +
      beam([48, 171], [83, 146], 5) +
      dot(48, 146, 4, gold, ink)
    for (let y = 69; y < 140; y += 12) s += dot(48, y, 1.8, ink)
    s +=
      dbLeg(hip, [226, 126], [247, 166], true) +
      arm(far, at(b.far, 5 - 7 * t, 28), b.far, 10, deep) +
      b.behind +
      held(...b.far) +
      torso(hip, sh, 0.87) +
      dbLeg(hip, [235, 126], ankle) +
      arm(near, at(b.near, -5 + 8 * t, 27), b.near, 11) +
      b.front +
      held(...b.near)
    return G(pos(0, -27), s + arrow(261, 91, 276, 130))
  }
  function skull() {
    const sh = [169, 118],
      hip = [229, 118],
      joint = [142, 83]
    // Pivot only the forearms. Swing beyond the crown, clear of the face.
    const center = polar(joint, -1.52 - 1.47 * t, 36)
    const b = bar(center, 41, 10, 11, 0.1)
    const near = at(sh, 8, 1),
      e = at(joint, 10, 1)
    let s =
      floor(35, 330) +
      dbBench(113, 133, 143) +
      dbLeg(hip, [266, 122], [267, 173], true) +
      arm(at(sh, -8, -1), at(joint, -10, -1.3), b.far, 10, deep) +
      b.behind +
      held(...b.far) +
      dbShirt(hip, sh) +
      dbLeg(hip, [278, 124], [285, 173]) +
      arm(near, e, b.near, 11) +
      mark(near, e, 0.55, -2) +
      b.front +
      held(...b.near)
    return s + arcArrow([93, 19], [42, 22], [31, 69])
  }
  function rollout() {
    // The bar translates along the floor. The shoulder, knee and pelvis
    // describe one lengthening line without a lumbar drop.
    const knee = [109, 164],
      hip = polar(knee, -1.36 + 0.83 * t, 47)
    const sh = polar(hip, -0.58 + 0.115 * t, 61)
    const x = sh[0] + Math.sqrt(Math.max(0, 76 * 76 - (160 - sh[1]) ** 2))
    const b = bar([x, 160], 43, 10, 20, 0)
    const armTo = (side, hand) => {
      const p = at(sh, 8 * side, 3)
      return arm(p, at(mixPt(p, hand, 0.5), -2, 1), hand, 10.5, side > 0 ? skin : deep)
    }
    let s =
      floor(19, 342) +
      rect(37, 173, 111, 7, 3, mint) +
      limb(knee, [56, 161], 13) +
      shoe(56, 161, 145) +
      limb(hip, knee, 16) +
      limb(hip, mixPt(hip, knee, 0.47), 22, shorts) +
      local(mixPt(hip, knee, 0.44), angle(hip, knee), line([0, -9], [0, 9], gold, 3)) +
      armTo(-1, b.far) +
      b.behind +
      held(...b.far) +
      dbShirt(hip, sh) +
      local(mixPt(hip, sh, 0.35), angle(hip, sh), oval(0, 8, 12, 4, gold)) +
      armTo(1, b.near) +
      b.front +
      held(...b.near)
    return s + arrow(255, 113, 311, 113)
  }
  // Frontal projection makes the wide, high elbows of a rear-delt row
  // readable alongside the narrow reverse-grip row's side projection.
  function frontal() {
    const press = kind === 'bbseated'
    const h = press ? 82 : 76
    const y = press ? 82 - 58 * t : 132 - 47 * t
    const grip = press ? 35 : 54
    let s = floor(45, 315)
    if (press)
      s +=
        beam([180, 129], [180, 175], 9) +
        beam([154, 175], [206, 175], 7) +
        rect(155, 58, 50, 70, 8, shorts) +
        rect(143, 123, 74, 12, 6, shorts)
    for (const side of [-1, 1]) {
      const P = (dx, y) => [180 + side * dx, y]
      const ankle = P(press ? 34 : 27, 173),
        knee = P(press ? 32 : 23, press ? 135 : 138)
      s +=
        limb(P(11, 113), knee, 19, shorts) +
        limb(knee, ankle, 12) +
        dot(...knee, 8, skin, ink) +
        G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0))
    }
    s +=
      rect(161, 110, 38, 14, 4, shorts) +
      limb([180, h - 14], [180, h + 5], 11) +
      path('M161 72 Q149 74 154 86 L161 113 H199 L206 86 Q211 74 199 72 L189 69 Q180 79 171 69Z', jersey) +
      line([163, 111], [197, 111], mint, 2.5)
    for (const side of [-1, 1]) {
      const P = (dx, y) => [180 + side * dx, y]
      const sh = P(23, h)
      const e = press
        ? P(34 - 5 * t + 11 * Math.sin(Math.PI * t), y + 26 + 3 * t)
        : P(40 + 29 * t + 6 * Math.sin(Math.PI * t), 104 - 44 * t)
      s += arm(sh, e, P(grip, y), 10.5) + dot(...sh, 5.6, gold, ink)
    }
    s += press ? head(180, 58, 0.82, 0, true) : G(pos(180, 63) + ' scale(1 .8)', head(0, 0, 0.92, 0, true))
    s += beam([73, y], [287, y], 3.8, '#dce8df')
    for (const side of [-1, 1])
      s +=
        rect(180 + side * 82 - 6, y - 17, 12, 34, 3, shorts) +
        rect(180 + side * 91 - 3, y - 14, 6, 28, 2, steel) +
        rect(180 + side * 72 - 3, y - 6, 6, 12, 2, gold, ink, 1.5) +
        held(180 + side * grip, y) +
        arrow(180 + side * 121, press ? 81 : 132, 180 + side * 121, press ? 31 : 80)
    if (press) return s
    // A second projection shows the forward hinge, which is foreshortened
    // in the grip-width view. Both drawings follow the same lift phase.
    const hip = [129, 119],
      sh = [175, 88],
      joint = [181 - 13 * t, 116 - 46 * t]
    const load = bar([178 - 4 * t, 146 - 43 * t], 53, 19, 14, 0.14)
    const side =
      oval(165, 184, 78, 7, '#193e3011') +
      line([77, 181], [248, 181], steel, 1.55) +
      dbLeg(hip, [143, 142], [131, 173], true) +
      arm(at(sh, -6, -2), at(joint, -24, -3), load.far, 10, deep) +
      dbShirt(hip, sh) +
      dbLeg(hip, [155, 142], [149, 173]) +
      load.behind +
      held(...load.far) +
      arm(at(sh, 7, 0), joint, load.near, 11) +
      dot(sh[0] + 5, sh[1] - 2, 6, gold, ink) +
      load.front +
      held(...load.near)
    return (
      G('translate(121 107) scale(.86) translate(-180 -107)', s) +
      line([235, 57], [235, 165], mint, 1.5, 'stroke-dasharray="3 5"') +
      G('translate(294 114) scale(.61) translate(-168 -114)', side)
    )
  }
  function gripDetail(up, tilt = 0, wrist = false) {
    const x = 269,
      y = 98
    const fist =
      path('M-3 -10 Q5 -17 19 -15 Q25 -15 26 -10 L27 8 Q26 13 20 14 H4 Q0 12 -3 8Z', skin) +
      oval(14, 2, 9, 11, '#4f6e68', ink) +
      beam([14, 2], [36, 8], 6.5, mint) +
      path('M0 -8 Q4 -13 20 -10 L25 -8 Q29 -5 26 0 L23 4 L8 -1 L5 4 L-2 7Z', skin, ink, 1.6) +
      path('M7 -10 L6 -2 M14 -10 L12 0 M21 -9 L19 2', 'none', deep, 1.7) +
      oval(37, 8, 7, 13, '#31554f', ink) +
      dot(38, 8, 3.4, gold, ink)
    const label = wrist ? '手背向上抬' : up ? '掌心向上' : '掌心向下'
    return (
      dot(x, y, 62, '#fffdf6', mint) +
      path('M217 79 L260 84 L260 101 L217 105', skin) +
      oval(232, 85, 10, 3, gold) +
      local([259, 93], tilt, G('scale(1 ' + (up ? -1 : 1) + ')', fist)) +
      rect(246, 82, 9, 22, 2, shorts) +
      line([250, 83], [250, 103], gold, 2) +
      (wrist ? arcArrow([311, 109], [327, 92], [305, 65]) : '') +
      '<text x="269" y="137" text-anchor="middle" font-family="system-ui,sans-serif" font-size="14" font-weight="700" fill="' +
      ink +
      '">' +
      label +
      '</text>'
    )
  }
  function curl() {
    const drag = kind === 'bbdrag',
      hip = [87, 109],
      sh = [90, 61]
    const p = drag ? [107 - 4 * t, 117 - 44 * t] : polar([94, 90], 1.24 - 2.31 * t, 30)
    const b = bar(p, 42, 10, 12)
    const s = at(sh, 6, 1),
      e = drag ? elbow(s, b.near, 30, 1) : [104, 91]
    let out =
      floor(26, 190) +
      dbLeg(hip, [75, 140], [69, 173], true) +
      arm(at(sh, -6, -1), at(e, -16, -2), b.far, 10, deep) +
      dbShirt(hip, sh) +
      dbLeg(hip, [99, 141], [97, 173])
    out +=
      b.behind +
      held(...b.far) +
      arm(s, e, b.near, 11) +
      (drag ? mark(s, e, 0.53, -2) : mark(e, b.near, 0.37, -2)) +
      b.front +
      held(...b.near)
    out += drag ? arrow(176, 124, 174, 69) + arrow(64, 44, 26, 44) : arcArrow([177, 130], [207, 96], [168, 53])
    return out + gripDetail(drag)
  }
  function wrist() {
    const hip = [68, 120],
      sh = [90, 73],
      e = [98, 105],
      joint = [135, 105]
    const a = 0.42 - 0.87 * t
    const b = bar(polar(joint, a, 13), 31, 8, 10, 0.12)
    let s =
      floor(30, 189) +
      dbBench(34, 133, 67) +
      dbLeg(hip, [105, 118], [104, 173], true) +
      arm(at(sh, -8, -2), at(e, -12, -2), b.far, 10, deep) +
      dbShirt(hip, sh) +
      dbLeg(hip, [121, 120], [123, 173]) +
      b.behind +
      held(...b.far)
    s += arm(sh, e, joint, 11) + mark(e, joint, 0.39, -2) + limb(joint, b.near, 8) + b.front + held(...b.near)
    return s + gripDetail(false, a, true)
  }
  function underhand() {
    const hip = [73, 116],
      sh = [116, 88],
      ankle = [85, 173]
    const b = bar(mixPt([119, 144], [97, 108], t), 41, 9, 13)
    const s = at(sh, 5, 1),
      e = elbow(s, b.near, 28.5, 1)
    let out =
      floor(21, 194) +
      dbLeg(hip, [84, 145], [72, 173], true) +
      arm(at(sh, -5, -1), at(e, -15, -3), b.far, 10, deep) +
      dbShirt(hip, sh, true) +
      dbLeg(hip, [98, 143], ankle) +
      b.behind +
      held(...b.far) +
      arm(s, e, b.near, 11) +
      b.front +
      held(...b.near)
    return out + arrow(185, 154, 165, 109) + gripDetail(true)
  }
  // Keep the bar on a vertical line close to the shins. The floor pull
  // starts with both plates down; the stiff-leg hinge starts from standing.
  function deadlift() {
    const floorPull = kind === 'bbdead'
    const bend = floorPull ? 1 - t : t
    const ankle = [161, 173]
    const hip = floorPull ? [161 - 24 * bend, 105 + 23 * bend] : [161 - 34 * bend, 105 + 9 * bend * bend]
    const knee = elbow(ankle, hip, 34.35, 1)
    const sh = polar(hip, -Math.PI / 2 + 0.04 + 0.975 * bend, 51)
    const center = [177, sh[1] + Math.sqrt(57.3 ** 2 - (177 - sh[0]) ** 2)]
    const b = bar(center, 50, 11, floorPull ? 22 : 14, 0)
    const front = at(sh, 6, 0),
      rear = at(sh, -6, 0)
    let s =
      floor(49, 307) +
      dbLeg(hip, at(knee, -13, -2), at(ankle, -15, 0), true) +
      arm(rear, mixPt(rear, b.far, 0.5), b.far, 10, deep) +
      dbShirt(hip, sh) +
      dbLeg(hip, knee, ankle)
    s += floorPull ? oval(...at(hip, -4, 3), 6.2, 5.6, gold, ink, 1.2) : mark(hip, knee, 0.71, 3)
    s +=
      b.behind + held(...b.far) + arm(front, mixPt(front, b.near, 0.5), b.near, 11) + b.front + held(...b.near)
    return s + (floorPull ? arrow(274, 156, 274, 107) : arrow(271, 106, 271, 151) + arrow(107, 101, 71, 101))
  }
  function staggered() {
    const split = kind === 'bbsplit'
    const reach = split ? 1 : Math.sin((Math.PI * t) / 2)
    const down = t * t * (3 - 2 * t)
    const hip = split ? [146, 112 + 22 * down] : [179 - 34 * down, 101 + 33 * down]
    const front = [183, 173],
      knee = elbow(hip, front, 36.6, -1)
    const toe = [185 - 92 * reach, 180 - (split ? 0 : 13 * Math.sin(Math.PI * t))]
    const a = 1.04 * reach,
      back = polar(toe, a, -20, -7)
    const rearKnee = elbow(hip, back, 36.8, -1)
    const lean = 0.07 + 0.17 * down,
      sh = polar(hip, lean - Math.PI / 2, 51)
    const b = bar(polar(sh, lean, -10), 53, 17, 15, 0.16, -1)
    const hem = mixPt(hip, rearKnee, 0.45)
    let s =
      floor(42, 312) +
      limb(hip, rearKnee, 14, deep) +
      limb(rearKnee, back, 11, deep) +
      shoe(...back, (a * 180) / Math.PI) +
      limb(hip, hem, 19, shorts)
    s += b.behind + held(...b.far) + dbShirt(hip, sh) + dbLeg(hip, knee, front) + mark(hip, knee, 0.71, -3)
    s += arm(at(sh, -5, 0), at(sh, -24, 22), b.near, 10.5) + b.front + held(...b.near)
    return s + arrow(267, 70, 267, 122) + (split ? '' : arrow(111, 122, 62, 122))
  }
  function glute() {
    const sh = [94, 157],
      hip = polar(sh, -0.386 * t, 61)
    const ankle = [201, 166],
      knee = elbow(hip, ankle, 54, -1)
    const center = at(hip, 2, -11),
      b = bar(center, 36, 13, 14, 0.11)
    let s =
      floor(30, 324) +
      rect(45, 174, 220, 6, 3, mint, steel, 1.5) +
      dbLeg(hip, at(knee, -12, -2), at(ankle, -14, 0), true) +
      limb([74, 157], sh, 10) +
      beam(sh, hip, 26, jersey) +
      local(hip, angle(sh, hip), line([-7, -12], [-7, 12], mint, 2.8) + rect(-3, -13, 16, 26, 4, shorts)) +
      head(73, 157, 0.88, -89) +
      dbLeg(hip, knee, ankle)
    s +=
      oval(...at(hip, -3, 4), 7, 5, gold, ink, 1.3) +
      b.behind +
      local(center, 0.11, rect(-15, -6, 30, 12, 4, steel)) +
      b.front
    s += arm(sh, elbow(sh, b.far, 27, -1), b.far, 10) + held(...b.far)
    return G(pos(0, -27), s + arrow(270, 152, 270, 111))
  }
  function calf() {
    const a = 0.73 * t
    function foot(x) {
      const R = (u, v) => polar([0, 0], a, u, v)
      return {
        ankle: polar([x, 180], a, -14, -7),
        drawing: G(
          pos(x, 180),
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
        ),
      }
    }
    const hip = [128, 120],
      sh = [144, 71],
      front = foot(198),
      rear = foot(184)
    const dy = front.ankle[1] - 173
    const knee = at(hip, Math.sqrt(55 * 55 - dy * dy), dy)
    const center = at(knee, -8, -16),
      b = bar(center, 46, 13, 14, 0.13)
    let s = floor(52, 291) + dbBench(70, 133, 83)
    s +=
      limb(hip, at(knee, -13, -2), 14, deep) +
      limb(at(knee, -13, -2), rear.ankle, 11, deep) +
      rear.drawing +
      dbShirt(hip, sh) +
      limb(hip, knee, 16) +
      limb(knee, front.ankle, 12) +
      front.drawing +
      limb(hip, mixPt(hip, knee, 0.43), 22, shorts) +
      mark(knee, front.ankle, 0.43, 2.3)
    s += b.behind + local(center, 0.13, rect(-18, -6, 36, 13, 5, steel)) + b.front
    s += arm(sh, elbow(sh, b.near, 28, 1), b.near, 11) + held(...b.near)
    return s + arrow(244, 168, 244, 132)
  }
  return {
    bbfloor: floorPress,
    bbroll: rollout,
    bbseated: frontal,
    bbrear: frontal,
    bbdrag: curl,
    bbskull: skull,
    bbext: wrist,
    bbreverse: curl,
    bblunge: staggered,
    bbsplit: staggered,
    bbunder: underhand,
    bbdead: deadlift,
    bbglute: glute,
    bbstiff: deadlift,
    bbcalf: calf,
  }
})()

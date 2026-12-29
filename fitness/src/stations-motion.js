// Every moving handle, pad and strap is tied to the joint that drives it.
const stationsDraw = (() => {
  const at = (p, x, y) => [p[0] + x, p[1] + y]
  const deg = (a) => (a * 180) / Math.PI
  const turn = (p, a, x, y) => at(p, x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a))
  const rotate = (p, a, s) => G(pos(...p) + ' rotate(' + deg(a) + ')', s)
  const mirror = (p, k, s) => G(pos(...p) + ' scale(' + k + ' 1)', s)
  const mark = (p, q, offset = 0) =>
    rotate(
      p,
      Math.atan2(q[1] - p[1], q[0] - p[0]),
      oval(Math.hypot(q[1] - p[1], q[0] - p[0]) * 0.43, offset, 8.4, 3.2, gold),
    )
  const pin = (p, r = 6.5) => dot(...p, r, mint, ink) + dot(...p, r * 0.47, gold, ink)
  const sides = [-1, 1]
  const assistance = () =>
    arrows
      ? '<text x="180" y="199" fill="' +
        ink +
        '" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="700" font-size="13">配重越大，助力越大</text>'
      : ''
  // The selected plates descend as the user and the knee carriage rise.
  function assistedPull() {
    const shY = 89 - 40 * t,
      hipY = shY + 39,
      padY = hipY + 33
    let s = floor(18, 322) + beam([42, 175], [290, 175], 7) + stack(45, 29, 144, 3 + 40 * (1 - t))
    s += beam([45, 28], [84, 15], 5) + beam([84, 15], [276, 15], 6) + beam([180, 15], [180, 174], 9, steel)
    s += rect(170, padY - 20, 20, 30, 4, steel) + rect(147, padY, 66, 10, 4, shorts)
    for (const k of sides) {
      const x = 180 + k * 96
      s += beam([x, 15], [x, 174], 7) + beam([x, 38], [180 + 67 * k, 15], 5)
      s += beam([x, 26], [180 + k * 53, 35], 6) + beam([180 + k * 53, 35], [180 + k * 25, 43], 6, shorts)
      s += beam([x, 108], [180 + k * 51, 108], 6) + dot(180 + k * 51, 108, 6, shorts, ink)
      s += rect(180 + 80 * k - 16, 149, 32, 7, 2, steel)
      const hip = [180 + k * 9, hipY],
        knee = [180 + k * 12, padY - 8]
      s += limb(knee, at(knee, k * 5, -11), 10, deep) + limb(hip, knee, 13) + dot(...knee, 7, skin, ink)
      s += limb(hip, at(hip, 2 * k, 12), 17, shorts) + line(at(hip, 8 * k, 2), at(hip, 10 * k, 13), gold, 2)
    }
    s += limb([180, shY - 13], [180, shY + 3], 10)
    s += G(
      pos(180, hipY),
      path('M-13 1 L-20 -34 Q-23 -47 -9 -46 Q0 -40 9 -46 Q23 -47 20 -34 L13 1Z', jersey) +
        path('M-18 -33 L-8 -29 L-12 -10Z M18 -33 L8 -29 L12 -10Z', gold, ink, 1) +
        line([-13, -4], [13, -4], mint, 2) +
        rect(-16, 0, 32, 9, 4, shorts),
    )
    s += head(180, shY - 20, 0.77, 0, true)
    for (const k of sides) {
      const sh = [180 + 17 * k, shY],
        w = [180 + 34 * k, 40.5]
      s += arm(sh, elbow(sh, w, 25.8, k), w, 10) + held(...w)
    }
    return s + arrow(307, 115, 307, 62) + assistance()
  }
  function assistedDip() {
    const sh = [170, 54 + 18 * t],
      hip = at(sh, 0, 42),
      knee = at(hip, 5, 30),
      pad = at(knee, 0, 7)
    const hand = [181, 107],
      e = elbow(sh, hand, 27.35, 1)
    let s = floor(27, 311) + beam([47, 175], [247, 175], 7) + stack(58, 28, 146, 4 + 18 * t)
    s += beam([58, 28], [95, 9], 5) + beam([95, 9], [95, 174], 7) + beam([95, 9], [222, 9], 6)
    s += beam([95, 46], [127, 9], 5) + beam([205, 9], [230, 24], 6, shorts)
    s += beam([116, 57], [116, 174], 6, steel) + beam([95, 58], [116, 58], 6)
    s +=
      rect(106, pad[1] - 14, 20, 22, 5, steel) +
      beam([117, pad[1] + 5], at(pad, 11, 5), 5) +
      rect(144, pad[1], 58, 10, 4, shorts)
    s += rect(211, 145, 28, 7, 3, steel) + beam([226, 153], [226, 174], 5)
    s += beam([94, 91], [164, 103], 6) + line([164, 103], [211, 103], shorts, 8)
    for (const far of [true, false]) {
      const p = far ? at(knee, 11, -4) : knee,
        ankle = at(p, -29, -7)
      s +=
        limb(hip, p, 14, far ? deep : skin) +
        limb(p, ankle, 10, far ? deep : skin) +
        dot(...p, 5, far ? deep : skin)
      s += rotate(ankle, 2.38, G('scale(.8)', shoe(0, 0))) + limb(hip, mixPt(hip, p, 0.44), 18, shorts)
    }
    s += line(at(hip, -6, 14), at(hip, 9, 12), gold, 2.6)
    s += arm(at(sh, 11, -2), at(e, 15, -4), at(hand, 15, -4), 10, deep) + held(...at(hand, 15, -4))
    s += dbShirt(hip, sh)
    s +=
      beam([95, 96], [160, 107], 6) + line([159, 107], [193, 107], shorts, 8) + dot(193, 107, 4, mint, ink)
    return (
      s + arm(sh, e, hand, 11) + mark(sh, e, 1.4) + held(...hand) + arrow(260, 68, 260, 111) + assistance()
    )
  }
  // Both sets of footplates use local shoe coordinates so the soles
  // remain flush with their inclined surfaces throughout each row.
  function supportedLeg(hip, knee, ankle, a, far = false) {
    const tone = far ? deep : skin
    const hem = mixPt(hip, knee, 0.47)
    return (
      rotate(ankle, a, rect(-11, 8, 36, 6, 2, steel)) +
      limb(hip, knee, far ? 14 : 16, tone) +
      limb(knee, ankle, far ? 11 : 12, tone) +
      dot(...knee, 5, tone) +
      shoe(...ankle, deg(a)) +
      limb(hip, hem, far ? 19 : 21, shorts) +
      rotate(hem, Math.atan2(knee[1] - hip[1], knee[0] - hip[0]), line([0, -9], [0, 9], gold, 2.7))
    )
  }
  function lowRow() {
    const hip = [102, 119],
      sh = [99, 65],
      anchor = [256, 99]
    const hand = [155 - 38 * t, 95 + 3 * t],
      far = at(hand, 10, -9),
      pinPt = at(hand, 30, -3)
    const e = elbow(sh, hand, 32, 1)
    let s = floor(26, 326) + pulley(...anchor) + beam([75, 176], [277, 176], 6)
    s += dbBench(57, 132, 99) + beam([185, 174], [200, 129], 5) + beam([214, 174], [218, 130], 6)
    s +=
      supportedLeg(hip, [144, 108], [187, 130], -1.16, true) +
      arm(at(sh, 9, -4), at(e, 9, -4), far, 10, deep)
    s += dbShirt(hip, sh, true) + supportedLeg(hip, [153, 114], [204, 135], -1.16)
    s +=
      line(anchor, pinPt, ink, 2.2) +
      beam(pinPt, far, 3.4, steel) +
      beam(pinPt, hand, 3.4, steel) +
      dot(...pinPt, 3.3, gold, ink)
    for (const w of [far, hand]) s += line(at(w, 0, -8), at(w, 0, 8), shorts, 5)
    return s + held(...far) + arm(sh, e, hand, 11) + held(...hand) + arrow(205, 53, 146, 53)
  }
  function tBar() {
    const hip = [141, 95],
      sh = [191, 59],
      axis = [95, 173],
      a = -0.21 - 0.34 * t
    const p = (x, y) => turn(axis, a, x, y)
    const hand = p(113, -29),
      e = elbow(sh, hand, 32.3, 1)
    let s = floor(30, 319) + beam([49, 175], [291, 175], 7) + beam([205, 174], [188, 85], 7)
    s += beam([163, 174], [199, 127], 6) + beam([168, 101], [211, 70], 11, shorts) + pin([191, 108], 4.5)
    s +=
      supportedLeg(hip, [135, 127], [104, 146], -0.26, true) +
      arm(at(sh, 10, -3), at(e, 12, -5), at(hand, 12, -5), 10, deep)
    s += dbShirt(hip, sh, true) + beam([86, 159], [92, 174], 5)
    // A rigid lever carries the plates beyond the grip. The athlete's
    // chest stays on the pad while the near and far elbows flex.
    s += beam(axis, p(194, 0), 6, steel) + pin(axis)
    s += beam(p(113, 0), hand, 5) + beam(p(113, 0), at(hand, 12, -5), 5)
    s += line(at(hand, -5, 3), at(hand, 17, -7), ink, 7) + held(...at(hand, 12, -5))
    s += rotate(
      p(171, 0),
      a,
      rect(-13, -18, 10, 36, 3, '#4c6965') +
        rect(-3, -20, 11, 40, 3, '#274a45') +
        line([2, -16], [2, 16], steel, 2) +
        rect(9, -6, 4, 12, 1.5, gold, ink, 1.4),
    )
    s += supportedLeg(hip, [122, 127], [89, 150], -0.26)
    return s + arm(sh, e, hand, 11) + held(...hand) + arcArrow([309, 139], [309, 85], [275, 51])
  }
  function lateralRaise() {
    const a = 0.16 + 1.32 * t
    let s = floor(22, 326) + beam([49, 175], [269, 175], 7) + stack(51, 30, 143, 24 * t)
    s +=
      beam([68, 49], [179, 49], 6) +
      beam([180, 49], [180, 174], 9) +
      rect(154, 57, 52, 66, 8, shorts) +
      rect(147, 123, 66, 10, 4, shorts)
    for (const k of sides) {
      const knee = [180 + 31 * k, 125],
        ankle = at(knee, 5 * k, 48)
      s += limb(knee, ankle, 12) + mirror(ankle, k, shoe(0, 0))
      s += limb([180 + 11 * k, 117], knee, 19, shorts) + dot(...knee, 9, skin, ink)
    }
    s +=
      limb([180, 52], [180, 72], 10) +
      path('M165 116 L157 74 Q154 59 171 61 Q180 69 189 61 Q206 59 203 74 L195 116Z', jersey)
    s +=
      line([165, 111], [195, 111], mint, 2.6) +
      rect(163, 114, 34, 10, 3, shorts) +
      head(180, 43, 0.91, 0, true)
    for (const k of sides) {
      const sh = [180 + 23 * k, 70],
        e = at(sh, k * 35 * Math.sin(a), 35 * Math.cos(a))
      const pad = at(e, k * (11 * Math.cos(a) - 6 * Math.sin(a)), -11 * Math.sin(a) - 6 * Math.cos(a))
      const grip = at(e, -k * (16 * Math.cos(a) + 1), 7 + 7 * Math.sin(a))
      const hinge = at(sh, 12 * k, -8),
        post = at(pad, 12 * k, -8)
      s +=
        beam([180 + 18 * k, 49], hinge, 6) +
        beam(hinge, post, 5, steel) +
        beam(post, pad, 5) +
        pin(hinge) +
        pin(post, 4.5)
      s +=
        beam(pad, grip, 4, steel) +
        rotate(pad, -k * a, rect(-6, -11, 12, 22, 5, shorts) + line([0, -8], [0, 8], steel, 2))
      s +=
        line(at(grip, 0, -9), at(grip, 0, 8), shorts, 6) +
        arm(sh, e, grip, 11) +
        dot(...sh, 6.6, gold, ink) +
        held(...grip)
      s += arcArrow([180 + 68 * k, 124], [180 + 92 * k, 97], [180 + 82 * k, 67])
    }
    return s
  }
  function lumbar() {
    const hip = [145, 117],
      a = 0.49 * (1 - t)
    const point = (x, y) => turn(hip, a, x, y)
    const sh = point(0, -52),
      pad = point(-23, -43),
      hand = [181, 105],
      e = elbow(sh, hand, 28.5, 1)
    let s = floor(31, 314) + beam([49, 175], [245, 175], 7) + stack(63, 26, 149, 20 * t)
    s +=
      beam([82, 158], [142, 116], 6) + beam([142, 118], [142, 174], 8) + rect(117, 130, 58, 10, 4, shorts)
    s += beam([81, 44], [95, 44], 5) + beam([95, 44], [95, 173], 5) + beam([95, 122], hip, 5, steel)
    s += beam(hip, point(-29, -5), 7, steel) + beam(point(-29, -5), pad, 7, steel)
    s +=
      beam([224, 174], [236, 149], 5) +
      beam([212, 174], [223, 148], 5) +
      supportedLeg(hip, [190, 115], [210, 144], -0.81, true)
    s +=
      arm(at(sh, 11, -3), at(e, 13, -4), at(hand, 13, -4), 10, deep) +
      held(...at(hand, 13, -4)) +
      dbShirt(hip, sh)
    s += rotate(hip, a, path('M-11 -12 L-13 -34 Q-9 -29 -5 -27 L-6 -10Z', gold, 'none'))
    s += supportedLeg(hip, [197, 118], [226, 149], -0.81)
    s += rotate(pad, a, rect(-8, -15, 16, 30, 6, shorts) + pin([0, 0], 5.7))
    s +=
      pin(at(hip, -13, 0)) +
      beam([174, 134], [174, 105], 5) +
      line([168, 109], [202, 98], shorts, 7) +
      dot(202, 98, 4, steel, ink) +
      held(...at(hand, 13, -4))
    s += arm(sh, e, hand, 10) + held(...hand)
    return s + arcArrow([231, 70], [231, 32], [197, 27])
  }
  // With feet fixed, the torso rotates as one unit about the ankles.
  // The two handles travel on circles centred at the high anchors.
  function suspended() {
    const row = kind === 'srow'
    const ankle = row ? [201, 173] : [145, 173],
      a = row ? -0.91 + 0.42 * t : 0.52 + 0.24 * t
    const hip = turn(ankle, a, 0, -77),
      sh = turn(ankle, a, 0, -131)
    const anchor = row ? [269, 21] : [138, 13]
    const angle = row ? 2.77 - 0.12 * t : 0.56 + 0.08 * t
    const hand = turn(anchor, angle, row ? 121 : 150, 0)
    const e = elbow(sh, hand, 33, 1)
    const rear = (p) => (row ? at(p, -4, -11) : at(p, 12, -4))
    function strap(from, to) {
      const clip = mixPt(from, to, 0.38),
        end = mixPt(to, from, 0.11)
      const dx = from[0] - to[0],
        dy = from[1] - to[1],
        d = Math.hypot(dx, dy)
      const lo = at(to, (-dy * 8) / d, (dx * 8) / d),
        hi = at(to, (dy * 8) / d, (-dx * 8) / d)
      return (
        beam(from, end, 3, gold) +
        line(mixPt(from, to, 0.1), clip, ink, 5) +
        pin(clip, 3.5) +
        line(end, lo, ink, 3) +
        line(end, hi, ink, 3) +
        line(lo, hi, shorts, 5) +
        dot(...from, 5, steel, ink)
      )
    }
    let s = floor(31, 326)
    s +=
      beam(at(anchor, -29, -6), at(anchor, 39, -6), 5, steel) +
      beam(anchor, rear(anchor), 4) +
      strap(rear(anchor), rear(hand))
    s +=
      dbLeg(rear(hip), rear(mixPt(hip, ankle, 0.5)), at(ankle, 13, 0), true) +
      arm(rear(sh), rear(e), rear(hand), 10, deep) +
      held(...rear(hand))
    s += (row ? dbShirt(hip, sh, true) : torso(hip, sh)) + dbLeg(hip, mixPt(hip, ankle, 0.5), ankle)
    s += strap(anchor, hand) + arm(sh, e, hand, 11) + held(...hand)
    return s + (row ? arrow(32, 69, 65, 26) : arrow(289, 55, 318, 101))
  }
  function hammer() {
    const hip = [165, 111],
      sh = [165, 62],
      a = 1.32 - 2.1 * t
    let s = floor(61, 291) + dbLeg(hip, [184, 141], [190, 173], true) + dbLeg(hip, [148, 141], [143, 173])
    const near = [144, 90],
      far = [189, 88]
    const nearW = turn(near, a, 30, 0),
      farW = turn(far, a, 30, 0)
    const bell = (w) => dbBell(w, deg(a) - 90, 0.91) + held(...w)
    s += arm([188, 63], far, farW, 11, deep) + bell(farW)
    s +=
      limb(sh, [164, 46], 11) +
      path('M149 115 Q151 95 142 70 Q139 53 156 55 Q165 64 174 55 Q191 53 188 70 Q181 92 181 115Z', jersey)
    s += rect(148, 107, 34, 11, 4, shorts) + line([149, 105], [180, 105], mint, 2.4)
    s += head(166, 39, 0.9, 0, true) + arm([146, 62], near, nearW, 11) + mark([146, 62], near) + bell(nearW)
    return s + arcArrow([243, 132], [275, 88], [234, 47])
  }
  function closePress() {
    const hip = [205, 121],
      sh = [147, 121],
      upper = 0.03 + 1.92 * t,
      forearm = -0.03 - 0.25 * Math.sin(Math.PI * t)
    const mid = turn(sh, upper, 0, -30),
      center = turn(mid, forearm, 0, -30)
    const p = (x) => at(center, x, x * 0.22)
    const near = at(sh, 11, 2.42),
      far = at(sh, -11, -2.42),
      e = at(mid, 11, 2.42)
    let s = floor(28, 316) + dbBench(103, 137, 126) + beam([36, 175], [134, 175], 7)
    s +=
      beam([42, 175], [42, 51], 6) + beam([42, 58], [51, 58], 5, steel) + line([51, 58], [51, 53], ink, 4)
    s += dbLeg(hip, [238, 118], [231, 173], true) + arm(far, at(e, -22, -4.84), p(-11), 10, deep)
    s += dbShirt(hip, sh) + dbLeg(hip, [251, 123], [255, 173]) + arm(near, e, p(11), 11) + mark(near, e)
    s += beam(p(-84), p(84), 3.7, '#cbded5')
    for (const k of sides) {
      s += rotate(
        p(68 * k),
        0.217,
        oval(-4 * k, 0, 9, 16, steel, ink) +
          oval(0, 0, 9, 16, '#294d49', ink) +
          oval(0, 0, 6, 12, shorts, steel, 1.3),
      )
      s += beam(p(68 * k), p(84 * k), 4.7, steel) + line(p(78 * k), p(80 * k), gold, 6) + held(...p(11 * k))
    }
    return s + arrow(260, 49, 280, 90)
  }
  return {
    assistpull: assistedPull,
    assistdip: assistedDip,
    lowrow: lowRow,
    tbar: tBar,
    lateralpress: lateralRaise,
    lumbar,
    srow: suspended,
    spress: suspended,
    hammer,
    closepress: closePress,
  }
})()

// A single ankle or hip point drives both the working leg and its
// accessory. For machines the joints are solved from the moving carriage,
// cam, or footplate, so the straps and pads stay in contact.
const lowerDraw = (() => {
  const add = (p, x, y) => [p[0] + x, p[1] + y]
  const deg = (a) => (a * 180) / Math.PI
  const angle = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0])
  const rot = (p, a, s) => G(pos(...p) + ' rotate(' + deg(a) + ')', s)
  const polar = (p, a, r, d = 0) => add(p, r * Math.cos(a) - d * Math.sin(a), r * Math.sin(a) + d * Math.cos(a))
  function shirt(hip, sh, neck = 0) {
    const length = Math.hypot(sh[0] - hip[0], sh[1] - hip[1])
    return rot(
      hip,
      angle(hip, sh) + Math.PI / 2,
      limb([0, -length + 4], [0, -length - 11], 9) +
        G(
          'scale(1 ' + length / 55 + ')',
          path('M-10 2 Q-10 -18 -14 -40 Q-19 -59 -4 -59 L7 -57 Q19 -55 17 -43 Q12 -29 11 2Z', jersey) +
            (kind === 'goodmorning' ? path('M-13 -42 L-8 -40 L-5 -10 L-10 -10 Z', gold, 'none') : '') +
            line([-11, -5], [10, -5], mint, 2.8) +
            rect(-13, -2, 28, 13, 5, shorts),
        ) +
        head(1, -length - 17, 0.85, neck),
    )
  }
  function leg(hip, knee, ankle, far = false, foot = 0) {
    const c = far ? deep : skin
    const hem = mixPt(hip, knee, 0.43)
    let s =
      limb(hip, knee, far ? 13 : 16, c) +
      limb(knee, ankle, far ? 10 : 12, c) +
      dot(...knee, 5.35, c) +
      limb(hip, hem, far ? 18 : 21, shorts)
    if (!far) {
      const a = angle(hip, knee)
      s += rot(hem, a, line([0, -9.5], [0, 9.5], gold, 2.8))
      if (kind === 'dbcalf' || kind === 'seatedcalf' || kind === 'bandtoe') {
        s += rot(
          mixPt(knee, ankle, 0.44),
          angle(knee, ankle),
          oval(0, kind === 'bandtoe' ? -2 : 2, 9, 3.3, gold),
        )
      } else if (kind === 'kickback' || kind === 'smiththrust') {
        s += rot(hip, a, oval(2, 4, 8, 5.4, gold, ink, 1.1))
      } else if (kind !== 'goodmorning') {
        s += rot(mixPt(hip, knee, 0.71), a, oval(0, kind === 'hack' ? -3 : 3, 8, 3.2, gold))
      }
    }
    return s + (typeof foot === 'string' ? foot : shoe(...ankle, foot))
  }
  function hack() {
    // Fixed, tilted footboard and a second pair of rails directly behind
    // the backrest. The shoulder carriage stays parallel to those rails.
    const hip = [160 + 21 * t, 111 + 21 * t],
      sh = add(hip, -40, -40),
      ankle = [221, 147]
    const knee = elbow(hip, ankle, 36.1, -1)
    const hand = add(sh, 24, -10),
      hub = add(sh, -33, 19)
    let s =
      floor(20, 337) +
      beam([50, 175], [288, 175], 7) +
      beam([52, 175], [66, 36], 8) +
      beam([63, 41], [198, 176], 8) +
      beam([48, 46], [178, 176], 4, steel) +
      beam([243, 175], [256, 132], 8) +
      beam([211, 177], [277, 111], 11, shorts) +
      beam([221, 174], [278, 117], 5, steel)
    s +=
      beam(add(sh, -12, 11), add(hip, -11, 12), 11, shorts) +
      beam(add(sh, -12, 11), hub, 7, steel) +
      rot(hub, Math.PI / 4, rect(-15, -8, 30, 16, 3, mint)) +
      plate(...hub)
    s +=
      leg(hip, add(knee, 8, -8), add(ankle, 8, -8), true, -45) +
      shirt(hip, sh, 19) +
      leg(hip, knee, ankle, false, -45)
    s +=
      beam(add(sh, -12, 9), add(sh, 5, -8), 10, shorts) +
      beam(add(sh, 5, -8), hand, 5) +
      arm(sh, add(sh, 22, 17), hand, 10) +
      held(...hand)
    return s + arrow(167, 24, 201, 58)
  }
  function cuff(ankle, knee, pulleyPoint) {
    const anchor = mixPt(ankle, knee, 0.24)
    const pin = add(anchor, pulleyPoint[0] > anchor[0] ? 8 : -8, 0)
    return (
      line(pulleyPoint, pin, '#fff8e9', 4.6) +
      line(pulleyPoint, pin, ink, 2.3) +
      rot(anchor, angle(knee, ankle), rect(-4.5, -8, 9, 16, 2, shorts) + line([0, -6], [0, 6], gold, 2.4)) +
      dot(...pin, 3.5, mint, ink)
    )
  }
  function adduct() {
    const anchor = [116, 159],
      hip = [203, 106],
      a = 2.17 - 1.18 * t
    const knee = polar(hip, a, 32),
      ankle = polar(knee, a + 0.03, 30)
    const grip = [135, 73]
    let s = floor(44, 304) + pulley(...anchor, -1) + beam([116, 73], grip, 5)
    s += leg([222, 106], [224, 140], [223, 173], true)
    s +=
      limb([213, 46], [213, 61], 10) +
      path(
        'M197 55 Q184 56 191 71 L195 95 L195 108 L231 108 L231 95 L235 71 Q240 56 229 55 L221 53 Q213 61 205 53Z',
        jersey,
      ) +
      line([196, 100], [230, 100], mint, 2.8) +
      rect(193, 102, 40, 12, 4, shorts) +
      head(213, 36, 0.84, 0, true)
    s +=
      arm([192, 63], [164, 73], grip, 10) +
      held(...grip) +
      arm([234, 63], [253, 82], [232, 99], 10) +
      held(232, 99)
    s += leg(hip, knee, ankle, false, G(pos(...ankle) + ' scale(-1 1)', shoe(0, 0))) + cuff(ankle, knee, anchor)
    return s + arcArrow([165, 185], [201, 198], [245, 184])
  }
  function kick() {
    const anchor = [260, 159],
      hip = [173, 108],
      sh = [203, 64]
    const a = 1.7 + 0.68 * t
    const knee = polar(hip, a, 32.5),
      ankle = polar(knee, a + 0.2, 28.5)
    const grip = [260, 71],
      rear = add(grip, 0, -10)
    let s = floor(44, 325) + pulley(...anchor)
    s +=
      leg(hip, [192, 141], [184, 173], true) +
      arm(add(sh, 6, -4), [236, 70], rear, 10, deep) +
      held(...rear) +
      shirt(hip, sh, -15)
    s += arm(sh, [229, 82], grip, 11) + held(...grip) + leg(hip, knee, ankle, false, deg(a) - 79)
    s += cuff(ankle, knee, anchor)
    return s + arcArrow([123, 174], [96, 162], [80, 130])
  }
  // Both views pivot about the heel. The two sides of the resistance band
  // end at the same height as the forefoot strap, not at the shin.
  function bandToe() {
    const a = -0.97 - 0.85 * t
    function band(heel, anchor) {
      const tip = polar(heel, a, 17)
      const wrap = rot(
        heel,
        a,
        path('M-5 -5 Q-1 -9 6 -5 Q11 -3 23 -4 Q28 -2 26 5 L-1 6 Q-8 5 -5 -5Z', shorts) +
          line([0, 4], [24, 3], '#fcf9ec', 2.5) +
          rect(13, -6, 7, 13, 2, gold, ink, 1.3),
      )
      let s = ''
      for (const z of [-1, 1]) s += line(add(tip, 0, z * 2), add(anchor, 0, z * 2), orange, 1.9)
      return s + wrap + dot(...anchor, 3.2, gold, ink)
    }
    const heel = [204, 167],
      anchor = [319, 161]
    const hip = [87, 160],
      sh = [79, 103],
      hand = [57, 167]
    let s =
      floor(23, 339) +
      rect(29, 173, 215, 7, 3, mint) +
      rect(317, 136, 12, 43, 3, mint) +
      beam([308, 176], [338, 176], 6)
    s += leg(hip, [131, 154], [166, 160], true, -66) + shirt(hip, sh, 13)
    s +=
      leg(hip, [145, 162], heel, false, band(heel, anchor)) + arm(sh, [65, 133], hand, 11) + palm(...hand, 180)
    const detail = [256, 92]
    s +=
      line([203, 131], [220, 108], steel, 1.6, 'stroke-dasharray="3 5"') +
      dot(256, 71, 64, '#fffdf6', mint) +
      G(
        pos(...detail) + ' scale(1.86)',
        limb([-21, -2], [0, 0], 12) +
          oval(-14, -5, 5.4, 2.4, gold) +
          rect(25, -12, 4, 21, 1, mint, ink, 1.2) +
          band([0, 0], [25, -3]),
      )
    return s + arcArrow([290, 37], [266, 12], [233, 30])
  }
  function hinge() {
    const bar = kind === 'goodmorning'
    const hip = [163 - 26 * t, 109 + 9 * t * t],
      ankle = [160, 173]
    const knee = elbow(ankle, hip, 32.6, 1)
    const a = 0.045 + 0.96 * t,
      sh = polar(hip, a - Math.PI / 2, 51)
    let s = floor(37, 309) + leg(hip, add(knee, -13, -1), add(ankle, -15, 0), true)
    if (bar) {
      // The bar stays on the upper back and follows the torso; the
      // forearms pivot with the shoulders rather than lifting the bar.
      const center = polar(sh, a, -10),
        far = add(center, 55, -8)
      const grip = add(center, -17, 2.5),
        near = add(center, -55, 8)
      s +=
        beam(center, far, 4) +
        plate(...far) +
        held(...add(center, 17, -2.5)) +
        shirt(hip, sh) +
        leg(hip, knee, ankle)
      s +=
        arm(add(sh, -5, 1), add(sh, -24 - 5 * t, 22 - 9 * t), grip, 10.5) +
        beam(grip, near, 4) +
        plate(...near) +
        held(...grip)
      return s + arcArrow([234, 24], [275, 47], [277, 100]) + arrow(106, 119, 70, 119)
    }
    const dx = 183 - sh[0]
    const center = add(sh, dx, Math.sqrt(57 * 57 - dx * dx))
    const near = add(center, -8, 2),
      far = add(center, 19, -2)
    const left = add(sh, 11, -2),
      right = add(sh, -4, 2)
    s +=
      arm(left, mixPt(left, far, 0.5), far, 10, deep) +
      dbBell(far, -9, 0.77) +
      held(...far) +
      shirt(hip, sh) +
      leg(hip, knee, ankle)
    s += arm(right, mixPt(right, near, 0.5), near, 11) + dbBell(near, 6, 0.82) + held(...near)
    return s + arrow(258, 113, 258, 158) + arrow(113, 107, 73, 107)
  }
  function smithBridge() {
    // The hip crease travels vertically on the rails. The shoulder contact
    // rolls a little on the bench, and the feet stay on the floor.
    const drop = 34 * (1 - t),
      hip = [184, 117 + drop]
    const sh = add(hip, -Math.sqrt(60 * 60 - drop * drop), -drop)
    const ankle = [240, 173],
      knee = elbow(hip, ankle, 56, -1)
    const center = add(hip, 0, -10),
      near = add(center, 15, 1),
      far = add(center, -15, -1)
    const grip = add(center, -11, -2)
    let s = floor(28, 331) + beam([129, 175], [232, 175], 7) + beam([141, 29], [225, 29], 7)
    for (const p of [near, far]) {
      const x = p[0],
        post = x + (x < 184 ? -14 : 14)
      s += beam([x, 30], [x, 172], 5) + beam([post, 29], [post, 172], 7, steel)
      for (let y = 41; y < 159; y += 13) s += dot(post, y, 1.8, ink)
      s +=
        rect(x + (x < 184 ? -14 : -4), 157, 18, 8, 2, gold, ink, 1.6) + rect(x - 7, p[1] - 10, 14, 20, 3, steel)
    }
    s += dbBench(59, 131, 79) + beam(center, far, 4) + dot(...far, 13, steel, ink)
    s +=
      leg(hip, add(knee, -11, -3), add(ankle, -14, 0), true) +
      shirt(hip, sh, 26) +
      leg(hip, knee, ankle) +
      rot(center, 0.065, rect(-14, -6, 28, 13, 4, steel))
    s += beam(center, near, 4) + plate(...near) + arm(sh, elbow(sh, grip, 26, -1), grip, 10) + held(...grip)
    return s + arrow(280, 151, 280, 107)
  }
  function prone() {
    // The knee remains above the machine pivot. Both the pad and the ankle
    // swing through the same angle, so the roller stays behind the shin.
    const hip = [181, 94],
      sh = [244, 111],
      knee = [132, 106]
    const a = 2.95 + 1.88 * t,
      ankle = polar(knee, a, 50),
      roller = polar(knee, a, 39, 14)
    const grip = [257, 156]
    let s =
      floor(20, 343) +
      beam([38, 175], [317, 175], 7) +
      stack(39, 48, 127, 19 * t) +
      beam([124, 175], [146, 117], 7) +
      beam([221, 175], [217, 121], 7) +
      beam([130, 164], [218, 133], 5) +
      beam([139, 119], [181, 109], 10, shorts) +
      beam([181, 109], [249, 130], 10, shorts) +
      beam([224, 144], grip, 5, steel) +
      dot(...grip, 7, steel, ink)
    s +=
      leg(hip, add(knee, -8, -4), add(ankle, -8, -4), true, deg(a) - 90) +
      shirt(hip, sh, -14) +
      leg(hip, knee, ankle, false, deg(a) - 90)
    s += arm(sh, elbow(sh, grip, 28, 1), grip, 10) + held(...grip)
    s +=
      beam(knee, roller, 4, steel) +
      dot(...knee, 7.5, mint, ink) +
      dot(...knee, 3.5, gold, ink) +
      dot(...roller, 9.5, shorts, ink) +
      dot(...roller, 4.25, mint, ink)
    return s + arcArrow([78, 70], [83, 35], [115, 23])
  }
  function calfFoot(x, y, a) {
    // Forefoot stays anchored. Allow the suspended heel to move below
    // the step only on the seated machine.
    const localPt = (u, v) => polar([0, 0], a, u, v)
    const anchor = localPt(-14, -7)
    const drawing = G(
      pos(x, y),
      path(
        'M7 0 L0 0 L' +
          localPt(-20, 0) +
          ' Q' +
          localPt(-22, -8) +
          ' ' +
          localPt(-20, -13) +
          ' Q' +
          localPt(-14, -9) +
          ' ' +
          localPt(-8, -13) +
          ' Q' +
          localPt(-4, -7) +
          ' 4 -6 Q9 -5 7 0Z',
        shorts,
      ) +
        line(localPt(-18, -2), [0, -2], '#fcf9ec', 2.6) +
        line([0, -2], [6, -2], '#fcf9ec', 2.6) +
        line(localPt(-8, -9), localPt(-4, -7), gold, 2),
    )
    return { ankle: add(anchor, x, y), drawing }
  }
  function seatedRaise() {
    const a = -0.29 + 0.97 * t
    const near = calfFoot(191, 151, a),
      far = calfFoot(181, 151, a)
    const hip = [115, 106],
      sh = [110, 57]
    const h = near.ankle[1] - 44 - hip[1]
    const knee = add(hip, Math.sqrt(60 * 60 - h * h), h)
    const pad = add(knee, -10, -16)
    const axis = [87, 91],
      lift = angle(axis, pad),
      hub = polar(axis, lift, 155)
    const grip = polar(axis, lift, 67, -17)
    let s =
      floor(38, 307) +
      beam([61, 175], [259, 175], 7) +
      beam([112, 175], [112, 118], 8) +
      beam([77, 175], axis, 7) +
      beam([88, 119], [136, 119], 10, shorts) +
      beam([183, 175], [183, 157], 7) +
      rect(179, 152, 27, 7, 2, steel) +
      beam([234, 175], [234, 120], 7) +
      dot(234, 122, 4, gold, ink)
    s +=
      leg(hip, add(knee, -10, -2), far.ankle, true, far.drawing) +
      shirt(hip, sh) +
      leg(hip, knee, near.ankle, false, near.drawing)
    s +=
      beam(axis, hub, 7) +
      dot(...axis, 6, mint, ink) +
      dot(...axis, 3, gold) +
      rot(pad, lift, rect(-13, -7, 28, 14, 4, shorts)) +
      beam(polar(axis, lift, 67), grip, 4, steel) +
      plate(...hub)
    s += arm(sh, elbow(sh, grip, 28, 1), grip, 11) + held(...grip)
    return s + arrow(147, 155, 147, 124)
  }
  function supportedRaise() {
    const near = calfFoot(183, 180, 0.71 * t),
      far = calfFoot(165, 180, 0.71 * t)
    const hip = [171, near.ankle[1] - 65],
      sh = add(hip, 7, -47)
    const grip = [232, 69],
      wrist = add(sh, -9, 57)
    let s =
      floor(56, 307) +
      beam([232, 175], [232, 38], 7) +
      beam([213, 175], [251, 175], 6) +
      rect(227, 52, 10, 35, 4, shorts)
    s += arm(add(sh, 4, -3), elbow(add(sh, 4, -3), grip, 27, 1), grip, 10, deep) + held(...grip)
    s +=
      leg(hip, add(mixPt(hip, far.ankle, 0.5), -6, 0), far.ankle, true, far.drawing) +
      shirt(hip, sh, -7) +
      leg(hip, add(mixPt(hip, near.ankle, 0.5), 3, 0), near.ankle, false, near.drawing)
    s += arm(sh, add(sh, -6, 28), wrist, 11) + dbBell(wrist, 0, 0.93) + held(...wrist)
    return s + arrow(111, 170, 111, 131)
  }
  return {
    hack,
    cableadduct: adduct,
    bandtoe: bandToe,
    goodmorning: hinge,
    kickback: kick,
    smiththrust: smithBridge,
    dbrdl: hinge,
    pronecurl: prone,
    seatedcalf: seatedRaise,
    dbcalf: supportedRaise,
  }
})()

// Free weights. All grips below use the wrist as their local origin.
// A round-ended hex weight is shown broadside or from its capped end.
function dbBell(p, tilt = 0, scale = 1) {
  let out = rect(-12, -2, 24, 4, 2, '#eff6ed', ink, 1.4)
  for (const side of [-1, 1]) {
    out += G(
      'scale(' + side + ' 1)',
      rect(8, -9, 8, 18, 2, '#355c58', ink, 1.7) +
        line([11, -6], [11, 6], steel, 1.6) +
        line([16, -2], [16, 2], gold, 1.6),
    )
  }
  return G(pos(...p) + ' rotate(' + tilt + ') scale(' + scale + ')', out)
}
function dbCap(p, tilt = 0) {
  return G(
    pos(...p) + ' rotate(' + tilt + ')',
    path('M-10 -5 L-1 -10 L6 -5 L6 5 L-1 10 L-10 5Z', steel, ink, 1.4) +
      path('M-6 -5 L2 -10 L10 -5 L10 5 L2 10 L-6 5Z', '#345b55', ink, 1.6) +
      dot(2, 0, 4.4, gold, ink) +
      dot(2, 0, 1.7, shorts),
  )
}
// Vertical dumbbell, cradled by both palms under the top plate.
function dbCradle(p) {
  const [x, y] = p
  return dbBell([x, y + 6], 90, 1.04) + held(x + 4, y + 2) + held(x - 4, y + 2)
}
function dbShirt(hip, sh, back = false) {
  const dx = sh[0] - hip[0],
    dy = sh[1] - hip[1]
  const theta = (Math.atan2(dx, -dy) * 180) / Math.PI
  const length = Math.hypot(dx, dy)
  const top =
    path('M-11 1 L-15 -43 Q-17 -59 -6 -59 L5 -59 Q21 -56 16 -41 L11 -8 L11 1Z', jersey) +
    (back ? path('M-13 -45 Q-5 -41 -1 -44 L-7 -20 Q-12 -24 -13 -45Z', gold, ink, 1.3) : '') +
    line([-10, -5], [10, -5], mint, 2.8) +
    rect(-13, -2, 27, 15, 5, shorts)
  return G(
    pos(...hip) + ' rotate(' + theta + ')',
    limb([0, -length + 4], [0, -length - 10], 9) +
      G('scale(1 ' + length / 55 + ')', top) +
      head(2, -length - 18, 0.91, back ? -7 : 0),
  )
}
function dbLeg(hip, knee, ankle, far = false) {
  const tone = far ? deep : skin
  const end = mixPt(hip, knee, 0.45)
  const theta = (Math.atan2(knee[1] - hip[1], knee[0] - hip[0]) * 180) / Math.PI
  return (
    limb(hip, knee, far ? 14 : 16, tone) +
    limb(knee, ankle, far ? 11 : 12, tone) +
    dot(...knee, 5, tone) +
    shoe(...ankle) +
    limb(hip, end, far ? 19 : 21, shorts) +
    G(
      pos(...end) + ' rotate(' + theta + ')',
      line([-2, -9], [-2, 9], gold, 2.5) + (kind === 'goblet' && !far ? oval(-10, -5, 7.4, 3.5, gold) : ''),
    )
  )
}
function dbBench(x, y, width) {
  let out = rect(x, y, width, 11, 4, shorts)
  for (const foot of [x + 11, x + width - 11]) {
    out += beam([foot, y + 15], [foot, 174], 6) + beam([foot - 10, 176], [foot + 10, 176], 6, steel)
  }
  return out
}

// Foot-end projection. Flex the elbows for a press. The fly keeps a
// constant gentle bend while the entire arm sweeps out from the shoulder.
function dbChest() {
  const fly = kind === 'dbfly'
  let s =
    floor(67, 293) +
    beam([180, 131], [180, 175], 12) +
    beam([156, 175], [204, 175], 8, steel) +
    path('M157 81 H203 L210 137 L150 137Z', shorts) +
    rect(150, 132, 60, 10, 4, steel)
  // The head lies on the far end of the pad. The torso recedes between
  // the bent legs, leaving the chest and both elbow paths visible.
  s +=
    G('translate(180 77) scale(1 .72)', head(0, 0, 0.98, 0, true)) +
    path('M151 98 Q149 85 162 85 Q180 91 198 85 Q211 85 209 98 L198 126 L162 126Z', jersey) +
    path('M157 91 Q166 87 179 93 L179 102 Q162 105 157 91Z', gold, ink, 1.4) +
    path('M203 91 Q194 87 181 93 L181 102 Q198 105 203 91Z', gold, ink, 1.4) +
    rect(158, 119, 44, 13, 6, shorts) +
    line([161, 118], [199, 118], mint, 2.5)
  for (const side of [-1, 1]) {
    const knee = [180 + 39 * side, 115],
      ankle = [180 + 46 * side, 173]
    s +=
      limb([180 + 13 * side, 122], knee, 19, shorts) +
      line([180 + 31 * side, 109], [180 + 34 * side, 126], gold, 3) +
      limb(knee, ankle, 13) +
      dot(...knee, 9, skin, ink) +
      G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0))
    const sh = [180 + 26 * side, 95]
    const extend = (p, a, r) => [p[0] + side * r * Math.sin(a), p[1] - r * Math.cos(a)]
    const upper = fly ? 0.12 + t * 1.45 : 0.064 + t * 1.54
    const lower = fly ? upper - 0.39 : -0.22 * (1 - t)
    const e = extend(sh, upper, 36),
      wrist = extend(e, lower, 36)
    s += arm(sh, e, wrist, 11)
    s += fly ? dbCap(wrist, side * upper * 46) : dbBell(wrist, side * 4) + held(...wrist)
    s += fly
      ? arcArrow([180 + side * 61, 14], [180 + side * 105, 29], [180 + side * 117, 74])
      : arrow(180 + side * 89, 24, 180 + side * 89, 65)
  }
  return s
}

function dbRow() {
  const hip = [134, 69],
    sh = [193, 66]
  const elbowAngle = 0.04 + t * 1.94
  const e = [sh[0] - 34 * Math.sin(elbowAngle), sh[1] + 34 * Math.cos(elbowAngle)]
  const hand = [e[0] - 3 * t, e[1] + 34]
  let s = floor(48, 301) + dbBench(81, 121, 178)
  s +=
    limb(hip, [140, 111], 15, deep) +
    limb([140, 111], [98, 112], 11, deep) +
    shoe(98, 112, 180) +
    limb(hip, [137, 89], 20, shorts)
  s += arm([201, 64], [217, 89], [232, 116], 11, deep) + palm(232, 116)
  s += dbLeg(hip, [129, 120], [104, 173]) + dbShirt(hip, sh, true)
  s += arm(sh, e, hand, 12) + dbBell(hand) + held(...hand)
  return s + arrow(298, 132, 264, 79)
}
function dbLateral() {
  let s = floor(48, 312)
  for (const side of [-1, 1]) {
    const hip = [180 + side * 9, 111],
      knee = [180 + side * 14, 142],
      ankle = [180 + side * 18, 173]
    s +=
      limb(hip, knee, 15) +
      limb(knee, ankle, 12) +
      G(pos(...ankle) + ' scale(' + side + ' 1)', shoe(0, 0)) +
      limb(hip, [180 + side * 12, 127], 20, shorts) +
      line([180 + side * 17, 111], [180 + side * 20, 128], gold, 2)
  }
  s +=
    limb([180, 49], [180, 62], 10) +
    path(
      'M165 58 Q152 59 156 73 L163 94 L162 111 L198 111 L197 94 L204 73 Q208 59 195 58 L188 56 Q180 65 172 56Z',
      jersey,
    ) +
    rect(161, 106, 38, 9, 3, shorts) +
    line([163, 105], [197, 105], mint, 2.5) +
    head(180, 39, 0.91, 0, true)
  const a = 0.26 + t * 1.31
  for (const side of [-1, 1]) {
    const sh = [180 + 22 * side, 66]
    const e = [sh[0] + side * 31 * Math.sin(a), sh[1] + 31 * Math.cos(a)]
    const wrist = [e[0] + side * 31 * Math.sin(a - 0.13), e[1] + 31 * Math.cos(a - 0.13)]
    s +=
      arm(sh, e, wrist, 11) +
      dot(...sh, 6, gold, ink) +
      dbCap(wrist, -side * a * 52) +
      arcArrow([180 + 60 * side, 140], [180 + 103 * side, 121], [180 + 103 * side, 75])
  }
  return s
}
function dbCurl() {
  const hip = [159, 110],
    sh = [161, 59],
    e = [162, 89]
  const a = 1.37 - t * 2.49
  const hand = [e[0] + 31 * Math.cos(a), e[1] + 31 * Math.sin(a)]
  const far = [hand[0] + 20, hand[1] - 6]
  let s = floor(62, 291) + oval(184, 177, 17, 2.4, '#42645428')
  s += dbLeg(hip, [180, 137], [177, 169], true)
  s += arm([177, 56], [182, 83], far, 10, deep) + dbCap(far, 43 * a)
  s += dbShirt(hip, sh) + dbLeg(hip, [148, 141], [144, 173])
  s += arm(sh, e, hand, 11) + oval(164, 74, 3.6, 9, gold) + dbCap(hand, 43 * a)
  return s + arcArrow([211, 123], [252, 78], [210, 37])
}
function dbTriceps() {
  const hip = [169, 129],
    sh = [169, 81],
    e = [162, 51]
  const a = 0.22 + t * 1.76
  const hand = [e[0] - 31 * Math.sin(a), e[1] - 31 * Math.cos(a)]
  let s = floor(50, 295) + oval(206, 177, 17, 2.4, '#42645428') + dbBench(140, 140, 59)
  s += dbLeg(hip, [195, 130], [197, 169], true)
  s += arm([176, 79], [169, 49], [hand[0] + 5, hand[1]], 9, deep)
  s += dbShirt(hip, sh) + dbLeg(hip, [210, 131], [216, 173])
  s += arm(sh, e, hand, 11) + G('translate(163 67) rotate(-13)', oval(0, 0, 3.8, 9, gold))
  return s + dbCradle(hand) + arcArrow([127, 16], [96, 43], [111, 80])
}

// Keep the soles fixed. The knee travels forward as the hip moves back,
// making the loaded torso counterbalance a pair of rigid leg segments.
function dbGoblet() {
  const ankle = [159, 173],
    lower = 0.04 + 0.42 * t,
    upper = 0.08 + 1.38 * t
  const knee = [ankle[0] + 33 * Math.sin(lower), ankle[1] - 33 * Math.cos(lower)]
  const hip = [knee[0] - 35 * Math.sin(upper), knee[1] - 35 * Math.cos(upper)]
  const tilt = 0.04 + 0.4 * t
  const sh = [hip[0] + 50 * Math.sin(tilt), hip[1] - 50 * Math.cos(tilt)]
  const hand = [sh[0] + 27, sh[1] + 4]
  const e = elbow(sh, hand, 27, 1)
  let s = floor(64, 291) + oval(181, 177, 17, 2.4, '#42645428')
  s += G('translate(14 -4)', dbLeg(hip, knee, ankle, true))
  s += arm([sh[0] + 6, sh[1] - 2], [e[0] + 10, e[1] - 3], [hand[0] + 6, hand[1]], 9, deep)
  s += dbShirt(hip, sh) + dbLeg(hip, knee, ankle)
  s += arm(sh, e, hand, 10) + dbCradle(hand)
  return s + arrow(237, 78, 237, 125)
}

const dumbbellDraw = {
  dbpress: dbChest,
  dbfly: dbChest,
  dbrow: dbRow,
  dblateral: dbLateral,
  dbcurl: dbCurl,
  dbtriceps: dbTriceps,
  goblet: dbGoblet,
}

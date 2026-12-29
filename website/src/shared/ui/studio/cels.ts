// Art is measured in the pixel coordinates of the individual animation cels.
// Rigid pieces turn around hand / neck pivots. The expressions are replacement cels.
export type Frame = {
  pose: number
  lookX: number
  lookY: number
  tilt: number
  wait: number
  expose: number
  locked: number
  smiling: boolean
  blink: boolean
  bob: number
  time: number
  gazeX: number
  gazeY: number
  jump: number
  prop: number
  curl?: number
}
type Context = CanvasRenderingContext2D
type Source = HTMLCanvasElement | HTMLImageElement
type Pose = (ctx: Context, state: Frame) => void
type Eye = [string, number, number, number, number, number, number, number, number, number]
const { sin, PI, min, max } = Math
const clamp = (t: number) => min(1, max(0, t))
function layer(w: number, h: number) {
  const el = document.createElement('canvas')
  el.width = w
  el.height = h
  return el.getContext('2d')!
}
// Keep only the bounding rectangle for each moving part. A full-size animation
// layer is 6 MB, while an eyelid or mouth needs only a few dozen KB.
function piece(
  image: Source,
  contour: string,
  pad = 0,
  soft = 0,
  subtract = false,
  bounds?: [number, number, number, number],
) {
  const [x, y, width, height] = bounds ?? [0, 0, image.width, image.height]
  const c = layer(width, height)
  c.translate(-x, -y)
  const path = new Path2D(contour)
  c.save()
  c.fillStyle = 'black'
  if (soft) c.filter = 'blur(' + soft + 'px)'
  c.fill(path)
  if (pad) {
    c.lineWidth = pad * 2
    c.lineJoin = 'round'
    c.stroke(path)
  }
  c.restore()
  c.globalCompositeOperation = subtract ? 'source-out' : 'source-in'
  c.drawImage(image, 0, 0)
  return { image: c.canvas, x, y }
}
function stamp(c: Context, part: ReturnType<typeof piece>) {
  c.drawImage(part.image, part.x, part.y)
}
function pivot(c: Context, x: number, y: number, r: number, dx = 0, dy = 0) {
  c.translate(x + dx, y + dy)
  c.rotate(r)
  c.translate(-x, -y)
}
// Sclera openings, original iris centres and radii. The gaze is clamped to the lids.
const eyeData: Eye[][] = [
  [
    [
      'M470 621 Q474 577 512 583 C548 583 572 633 564 667 Q547 692 500 679 Q473 664 470 621Z',
      529,
      639,
      37,
      46,
      -0.37,
      482,
      634,
      10,
      6,
    ],
    [
      'M661 616 C679 540 779 549 788 614 Q788 644 758 658 Q730 668 698 661 Q663 655 661 616Z',
      705,
      620,
      38,
      45,
      -0.27,
      765,
      622,
      15,
      8,
    ],
  ],
  [
    [
      'M409 664 C410 597 492 598 518 656 Q522 682 511 697 Q472 693 426 701 Q411 688 409 664Z',
      449,
      661,
      34,
      46,
      0.1,
      499,
      674,
      14,
      7,
    ],
    [
      'M631 651 C644 583 750 589 767 653 Q769 675 753 693 Q700 684 642 695 Q627 683 631 651Z',
      667,
      651,
      37,
      45,
      0.18,
      738,
      656,
      17,
      8,
    ],
  ],
  [
    [
      'M448 740 C449 688 512 661 550 714 Q561 728 560 762 Q534 781 507 785 C478 789 450 772 448 740Z',
      516,
      736,
      45,
      50,
      -0.46,
      463,
      741,
      13,
      9,
    ],
    [
      'M655 668 C670 606 755 605 780 650 C790 678 781 705 763 717 Q738 727 698 728 C663 720 651 694 655 668Z',
      720,
      676,
      48,
      54,
      0,
      777,
      676,
      15,
      10,
    ],
  ],
  [
    [
      'M441 739 C447 686 505 674 545 714 Q564 742 560 772 Q527 789 501 794 C459 792 441 770 441 739Z',
      516,
      740,
      45,
      50,
      -0.42,
      460,
      747,
      14,
      9,
    ],
    [
      'M657 681 C666 608 751 611 781 651 Q794 695 767 728 Q733 739 694 743 C665 736 652 708 657 681Z',
      712,
      691,
      50,
      54,
      0,
      774,
      681,
      13,
      10,
    ],
  ],
  [
    [
      'M433 670 Q446 610 499 625 Q549 635 548 690 Q547 716 526 718 L474 723 Q445 716 433 670Z',
      495,
      675,
      44,
      50,
      -0.26,
      444,
      674,
      9,
      6,
    ],
    [
      'M655 663 C667 578 774 591 799 646 Q808 685 776 705 L690 713 Q660 710 655 663Z',
      708,
      660,
      48,
      56,
      0,
      777,
      666,
      12,
      7,
    ],
  ],
]
function eyes(c: Context, im: Source, i: number, x: number, y: number) {
  for (const [path, cx, cy, rx, ry, angle, sx, sy, dx, dy] of eyeData[i]) {
    c.save()
    c.clip(new Path2D(path))
    c.drawImage(im, sx - 2, sy - 8, 4, 16, cx - rx - 60, cy - ry - 18, rx * 2 + 120, ry * 2 + 36)
    c.translate(x * dx, y * dy)
    const iris = new Path2D()
    iris.ellipse(cx, cy, rx, ry, angle, 0, PI * 2)
    c.clip(iris)
    c.drawImage(im, cx - 70, cy - 70, 140, 140, cx - 70, cy - 70, 140, 140)
    c.restore()
  }
}
// The front arm and the shutter assembly pivot together about the resting elbow.
const front =
  'M-20 926 Q60 855 144 848 Q169 746 266 719 C322 689 376 703 406 764 Q447 764 446 850 C585 838 562 943 568 980 Q650 1111 514 1222 L385 1296 H-20Z'
const foreground =
  'M-30 861 Q106 790 184 801 L309 731 L396 780 L431 821 Q495 847 523 881 Q630 925 732 899 C797 891 927 799 1033 782 C1133 774 1107 981 1270 1004 L1280 1280 H-30Z'
// Follow the transparent gap between the long curl and the finer locks underneath.
// Leave a small overlap at the root so there is no seam when the curl springs up.
const fringe = 'L570 134 L519 108 L425 110 L365 194 L276 197Z'
const crest = 'M276 -10 H621 V150 L611 185 L582 162 ' + fringe
const cameraHole =
  'M-30 920 L190 775 L350 764 L436 881 L503 927 L506 1028 L426 1124 L332 1191 L310 1268 H-25Z'
function photographer(im: Source, smile: Source): Pose {
  // The far shoulder can travel roughly 30 source pixels relative to the head.
  const base = piece(im, foreground, 34)
  const hands = piece(im, front, 0, 0, false, [0, 676, 655, 578])
  const torso = piece(base.image, cameraHole, 0, 0, true, [0, 681, 1254, 573])
  const curl = piece(im, crest, 0, 0, false, [200, 0, 590, 220])
  const hair = piece(im, 'M276 -10 H621 V139 L581 149 ' + fringe, 0, 0, true)
  const head = piece(hair.image, foreground, 0, 0, true, [0, 0, 1254, 1010])
  const wink = piece(
    smile,
    'M635 597 Q695 564 754 581 Q785 610 819 654 Q819 718 750 733 Q686 742 639 716Z',
    1,
    4,
    false,
    [610, 542, 231, 223],
  )
  const grin = piece(
    smile,
    'M587 786 C645 771 708 761 712 798 Q725 890 646 889 Q591 873 583 817Z',
    0,
    3,
    false,
    [560, 730, 190, 186],
  )
  const shut = piece(
    smile,
    'M649 641 Q770 618 816 663 L808 722 L658 730Z',
    1,
    4,
    false,
    [615, 592, 227, 169],
  )
  const optic = piece(
    im,
    'M378 1056 C380 910 583 925 586 1046 C586 1194 378 1219 378 1056Z',
    0,
    0,
    false,
    [355, 888, 264, 350],
  )
  return function draw(c, s) {
    const {
      lookX: x,
      lookY: y,
      tilt,
      wait,
      expose,
      locked,
      smiling,
      blink,
      bob,
      time,
      gazeX,
      gazeY,
    } = s
    // A small shift behind the collar. Chin, elbows and hood stay in contact.
    c.save()
    pivot(c, 594, 869, 0.026 * x + 0.009 * tilt + 0.008 * wait, -3 + 7 * x, 6 * y + bob)
    stamp(c, head)
    eyes(c, im, 2, gazeX, gazeY)
    if (smiling || blink) stamp(c, wink)
    if (smiling) stamp(c, grin)
    if (blink) {
      c.save()
      c.translate(501, 739)
      c.rotate(-0.24)
      c.scale(-0.84, 1)
      c.translate(-727, -678)
      stamp(c, shut)
      c.restore()
    }
    c.save()
    pivot(c, 581, 166, -0.048 * tilt + 0.009 * sin(time * 2) + wait * 0.023 + (s.curl ?? 0))
    stamp(c, curl)
    c.restore()
    c.restore()
    stamp(c, torso)
    c.save()
    pivot(c, 166, 1109, -0.031 * locked - 0.019 * wait + 0.009 * y + 0.006 * x, 2.5 * x, expose * 4)
    c.translate(200, 1095)
    c.scale(1 + 0.021 * locked, 1 + 0.026 * locked)
    c.translate(-200, -1095)
    stamp(c, hands)
    // The front element advances on focus, independently of the camera body.
    c.save()
    const reach = 1 + 0.048 * locked
    c.translate(482 + gazeX * 3, 1054 + gazeY * 2)
    c.scale(reach, reach)
    c.rotate(0.078 * locked)
    c.translate(-482, -1054)
    stamp(c, optic)
    if (expose > 0.001) {
      c.globalAlpha = expose * 0.7
      c.globalCompositeOperation = 'lighter'
      stamp(c, optic)
    }
    c.restore()
    if (locked > 0.01) {
      c.globalCompositeOperation = 'lighter'
      c.globalAlpha = 0.34 * locked
      const light = new Path2D()
      light.arc(378, 929, 15, 0, 2 * PI)
      c.clip(light)
      c.drawImage(im, 357, 908, 43, 43, 357, 908, 43, 43)
    }
    c.restore()
  }
}
function download(im: Source): Pose {
  const photo = piece(im, 'M211 773 L392 697 L463 859 L279 929Z', 0, 0, false, [190, 665, 295, 270])
  return (c, s) => {
    c.drawImage(im, 0, 0)
    eyes(c, im, 0, s.gazeX * 1.2, s.gazeY)
    const q = s.prop
    if (q > 0 && q < 0.85) {
      // An extra print tumbles into the folder behind its paper edge.
      const a = clamp(q / 0.85)
      const d = 1 - a
      c.save()
      c.clip(new Path2D('M-240 -150 H1300 V882 H494 L459 929 H-240Z'))
      c.globalAlpha = clamp(a * 8) * clamp(d * 7)
      c.translate(335 - d * 144 - Math.sin(a * 3.14) * 78, 829 - d * (495 + 140 * a))
      c.rotate(-0.82 * d + 0.35 * sin(PI * a))
      c.scale(0.63 + 0.23 * a, 0.63 + 0.23 * a)
      c.translate(-335, -829)
      stamp(c, photo)
      c.restore()
    }
  }
}
function prompter(im: Source): Pose {
  const shoulders =
    'M153 1136 Q104 1034 178 931 Q166 870 228 857 L228 758 Q244 707 326 715 L397 703 L414 725 L806 706 Q874 696 884 766 L889 845 Q979 822 987 958 Q1077 1040 1048 1156 L1013 1350 H144Z'
  const sign = piece(im, shoulders, 0, 0, false, [90, 685, 1000, 632])
  const upper = piece(
    im,
    'M222 962 L403 820 L856 814 L947 977 L966 1233 L948 1370 L229 1360Z',
    0,
    0,
    true,
  )
  return (c, s) => {
    const p = clamp(s.prop)
    c.save()
    pivot(c, 590, 744, 0.006 * s.lookX + 0.009 * powSin(p) * sin(PI * p * 3), 0, powSin(p) * 23)
    stamp(c, upper)
    eyes(c, im, 1, s.gazeX, s.gazeY)
    c.restore()
    // She gently peeks above the card; the card and fingers move as a single prop.
    const lift = powSin(p) * 4 + Math.sin(s.time * 2) * 2
    c.save()
    pivot(c, 561, 1034, 0.008 * s.lookX + 0.014 * powSin(p) * sin(PI * p * 3), 0, -lift)
    stamp(c, sign)
    c.restore()
  }
}
const powSin = (x: number) => sin(PI * x) ** 2
function puzzle(im: Source): Pose {
  // Pass each piece, with its hand, over the sleeve on its own elbow pivot.
  const left = piece(
    im,
    'M303 1029 Q287 948 365 940 Q399 919 446 931 L448 904 L586 876 L582 937 Q643 947 629 1009 L586 1025 L590 1084 L449 1103 Q401 1138 314 1085Z',
    0,
    0,
    false,
    [268, 845, 408, 318],
  )
  const right = piece(
    im,
    'M615 1076 L637 997 Q702 1038 692 965 Q682 929 639 951 L654 878 L805 896 L807 930 Q899 932 922 1010 L895 1080 Q826 1169 774 1104Z',
    0,
    0,
    false,
    [587, 840, 384, 355],
  )
  return (c, s) => {
    c.drawImage(im, 0, 0)
    eyes(c, im, 3, s.gazeX, s.gazeY)
    const close = powSin(clamp(s.prop))
    if (!close) return
    c.save()
    pivot(c, 344, 1072, 0.048 * close, 10 * close, -7 * close)
    stamp(c, left)
    c.restore()
    c.save()
    pivot(c, 926, 1084, -0.045 * close, -10 * close, -6 * close)
    stamp(c, right)
    c.restore()
  }
}

function fitness(im: Source): Pose {
  // Move the rigid weight, grip and wrist together. The cuff covers the
  // sleeve seam throughout the curl, including the raised position.
  const outline =
    'M87 897 Q90 803 158 757 Q178 738 213 750 L252 758 Q278 764 283 815 Q314 814 329 830 Q346 829 353 845 Q368 844 372 866 Q381 832 418 802 Q430 790 450 794 L496 804 Q523 812 532 866 Q538 889 514 976 Q510 999 458 1034 Q444 1041 374 1019 Q362 1015 357 991 Q350 1018 316 1010 Q287 1032 255 1007 Q222 1013 211 980 L213 960 Q192 984 162 977 L117 965 Q96 957 87 897Z'
  const hand = piece(im, outline, 1, 0, false, [76, 730, 480, 330])
  const under = layer(480, 330)
  under.translate(-76, -730)
  under.clip(new Path2D(outline))
  const hair = under.createLinearGradient(104, 842, 222, 970)
  hair.addColorStop(0, '#d78146')
  hair.addColorStop(0.55, '#783720')
  hair.addColorStop(1, '#41201b')
  under.fillStyle = hair
  under.fillRect(75, 726, 500, 340)
  const hood = under.createLinearGradient(465, 1012, 520, 1027)
  hood.addColorStop(0, '#7e3a11')
  hood.addColorStop(1, '#ffc35b')
  under.fillStyle = hood
  under.fill(new Path2D('M420 846 L544 840 V1044 H405Z'))
  under.fillStyle = '#f4dccc'
  under.fill(new Path2D('M168 1030 Q224 918 315 931 Q383 952 414 1033 H162Z'))
  under.fillStyle = '#ad8e87'
  under.fill(new Path2D('M213 961 Q245 1025 358 980 L403 1021 Q310 1086 213 986Z'))
  return (c, s) => {
    c.drawImage(im, 0, 0)
    eyes(c, im, 4, s.gazeX, s.gazeY)
    if (s.prop <= 0 || s.prop >= 1) return
    const lift = powSin(s.prop)
    c.drawImage(under.canvas, 76, 730)
    c.save()
    pivot(c, 326, 1196, 0.082 * lift, 0, -32 * lift)
    stamp(c, hand)
    c.restore()
  }
}

export function createActor(
  canvas: HTMLCanvasElement,
  images: HTMLImageElement[],
  compact = false,
  smile?: HTMLImageElement,
) {
  const ctx = canvas.getContext('2d', { alpha: true })!
  const poses: Pose[] = []
  // Horizontal centre, top and height on the 936 × 940 cover stage.
  // Width follows the original cel, including the slightly taller cue card.
  const placement = [
    [504, 72, 808],
    [500, 66, 835],
    [468, 58, 704],
    [464, 70, 810],
    [494, 63, 790],
  ]
  let currentWidth = 0
  function resize() {
    const css = canvas.getBoundingClientRect()
    const w = Math.round(
      min(
        1440,
        Math.ceil(
          (css.width * min(max(css.width < 600 ? 1.6 : 1.12, devicePixelRatio || 1), 1.85)) / 32,
        ) * 32,
      ),
    )
    if (!w || currentWidth === w) return
    currentWidth = w
    canvas.width = w
    canvas.height = Math.round((w * 940) / 936)
  }
  resize()
  function paint(s: Frame) {
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    const im = images[s.pose]
    if (!im) return
    const factories = [download, prompter, photographer, puzzle, fitness]
    poses[s.pose] ??= factories[s.pose](im, smile ?? im)
    const [center, top, height] = placement[s.pose]
    const scale = compact ? 800 / im.width : height / im.height
    const x = compact ? 68 : center - (im.width * scale) / 2
    const y = compact ? 919 - im.height * scale : top
    ctx.save()
    ctx.scale(canvas.width / 936, canvas.height / 940)
    ctx.translate(x, y)
    ctx.scale(scale, scale)
    const density = im.height
    const drift = s.pose === 2 ? 0 : 4 * sin(s.time * 1.78)
    pivot(
      ctx,
      im.width / 2,
      density * 0.93,
      0.011 * s.lookX + 0.019 * s.jump,
      7 * s.lookX,
      drift + 28 * s.jump,
    )
    poses[s.pose](ctx, s)
    ctx.restore()
  }
  return { paint, resize }
}

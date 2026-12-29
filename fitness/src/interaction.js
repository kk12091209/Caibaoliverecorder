const $ = (id) => document.getElementById(id)
const stage = $('stage'),
  box = $('bodyBox'),
  male = $('male'),
  female = $('female'),
  slider = $('shape'),
  controls = $('customize')
const sizes = [40, 40]
let profile = 0,
  adjusting = false,
  settleId = 0
const reduce = matchMedia('(prefers-reduced-motion: reduce)')
const lean =
  (navigator.hardwareConcurrency || 8) <= 4 ||
  (navigator.deviceMemory || 8) <= 4 ||
  !!navigator.connection?.saveData
box.tabIndex = 0
box.setAttribute('role', 'group')
box.setAttribute('aria-label', '肌群模型，方向键左右旋转，上下切换肌群，Esc 取消选择')
box.insertAdjacentHTML(
  'beforeend',
  '<div class="shadow"></div><div class="foot"></div><div class="foot"></div>',
)
const feet = [...box.querySelectorAll('.foot')]
box.append(imagePlane)
stage.insertAdjacentHTML(
  'beforeend',
  '<svg id="lead" aria-hidden="true"><path fill="none" stroke="#ea9c09" stroke-width="1.65" stroke-linejoin="round"/><circle fill="#fbb917" r="5.1" stroke="#fffdf4" stroke-width="2.1"/></svg><div id="annotation" role="status"></div><div id="spark" aria-hidden="true"></div>',
)
const lead = $('lead'),
  tag = $('annotation'),
  spark = $('spark')
const pi = Math.PI
let angle = 0,
  selected = 0,
  hover = 0,
  side = 1
let rect,
  stageRect,
  drag = null,
  tween = null,
  raf = 0,
  fullSize,
  motionSizes,
  qualityLevel = 0,
  overBudget = 0,
  spareFrames = 0,
  pauseTimer = 0,
  burst = false

// Use full detail on ordinary devices and start one step below on low-memory
// phones. Require sustained pressure or headroom before changing resolution.
function tuneQuality(elapsed) {
  overBudget = elapsed > 22 ? overBudget + 1 : 0
  spareFrames = elapsed < 13 ? spareFrames + 1 : 0
  if (overBudget >= 3 && qualityLevel < motionSizes.length - 1) {
    qualityLevel++
    overBudget = 0
  } else if (spareFrames >= 8 && qualityLevel > 0) {
    qualityLevel--
    spareFrames = 0
  }
}
function pauseRotation() {
  if (!drag?.moved) return
  drag.paused = true
  if (h !== fullSize || labelsEnabled || selected) request()
}
function resize() {
  const next = box.getBoundingClientRect()
  if (
    rect &&
    rect.width === next.width &&
    rect.height === next.height &&
    rect.left === next.left &&
    rect.top === next.top &&
    stage.clientWidth === stageRect.width
  )
    return
  rect = next
  stageRect = stage.getBoundingClientRect()
  const nextSize = Math.max(64, Math.round(Math.min(lean ? 1080 : 1728, rect.height * 2)))
  if (fullSize !== nextSize) {
    fullSize = nextSize
    motionSizes = [fullSize, Math.round(fullSize * 0.82), Math.round(fullSize * 0.67)]
    qualityLevel = lean && fullSize > 840 ? 1 : 0
    overBudget = spareFrames = 0
  }
  request()
}
function locate(id, sign) {
  // Average visible samples of the selected side. Project the leader's endpoint
  // back to the nearest visible pixel so it never points through a limb.
  const step = Math.max(2, h >> 9)
  let mx = 0,
    my = 0,
    n = 0
  for (let j = 0; j < h; j += step)
    for (let i = sign > 0 ? w >> 1 : 0; i < (sign > 0 ? w : w >> 1); i += step) {
      if (ids[j * w + i] === id) {
        mx += i
        my += j
        n++
      }
    }
  if (n < Math.max(12, (w * h * 0.00055) / (step * step))) return null
  mx /= n
  my /= n
  const x = mx + sign * (id === 1 ? 0.023 : 0) * h
  let best = Infinity,
    ix,
    iy
  for (let j = 0; j < h; j += step)
    for (let i = sign > 0 ? w >> 1 : 0; i < (sign > 0 ? w : w >> 1); i += step) {
      if (ids[j * w + i] !== id) continue
      const v = (i - x) ** 2 + (j - my) ** 2
      if (v < best) {
        best = v
        ix = i
        iy = j
      }
    }
  return [
    rect.left - stageRect.left + (ix / w) * rect.width,
    rect.top - stageRect.top + (iy / h) * rect.height,
    sign,
  ]
}
function annotate() {
  const p = selected && (locate(selected, side) || locate(selected, -side))
  if (!p) {
    tag.textContent = ''
    lead.style.display = 'none'
    return
  }
  const [x, y, sign] = p
  lead.style.display = ''
  tag.textContent = names[selected]
  const W = stageRect.width,
    H = rect.height,
    small = W < 600
  const toolbar = controls.getBoundingClientRect()
  const width = tag.offsetWidth,
    height = tag.offsetHeight
  const edge = Math.min(
    W / 2 - (small ? 10 : 26),
    Math.max(H * 0.402, Math.abs(x - W * 0.5) + width + H * 0.083),
  )
  const end = W / 2 + edge * sign
  let labelY = Math.max(height + 10, Math.min(stageRect.height - 110, y - (small ? 0.088 : 0.106) * H))
  // On narrow screens, keep the word entirely outside the silhouette.
  if (small) {
    const margin = (edge - width - 11) / rect.width
    const x0 = Math.max(0, Math.min(w, Math.floor(w * (0.5 + sign * margin))))
    const overlaps = (Y) => {
      const lo = Math.max(0, Math.floor(((Y - height - 6 - rect.top + stageRect.top) / H) * h))
      const hi = Math.min(h, Math.ceil(((Y + 2 - rect.top + stageRect.top) / H) * h))
      for (let j = lo; j < hi; j += 2)
        for (let i = sign > 0 ? x0 : 0; i < (sign > 0 ? w : x0); i += 2) if (pixels[j * w + i]) return true
      return false
    }
    while (labelY > height + 18 && overlaps(labelY)) labelY -= 8
  }
  if (Math.min(end, end - sign * width) < toolbar.right && Math.max(end, end - sign * width) > toolbar.left)
    labelY = Math.max(labelY, toolbar.bottom - stageRect.top + height + 10)
  tag.style.left = (sign > 0 ? end - width - 4 : end + 4) + 'px'
  tag.style.top = labelY - height - 5 + 'px'
  const bend = end - sign * Math.min(Math.max(0, Math.abs(end - x) - 10), width + H * 0.068)
  lead.firstChild.setAttribute('d', 'M' + x + ' ' + y + ' L' + bend + ' ' + labelY + ' H' + end)
  const dot = lead.lastChild
  dot.setAttribute('cx', x)
  dot.setAttribute('cy', y)
  dot.setAttribute('r', small ? '3.5' : '5.1')
  if (burst && !lean && !reduce.matches) {
    const fragment = document.createDocumentFragment()
    for (let i = 0; i < 16; i++) {
      const t = i * 2.4,
        r = 18 + 8 * (i % 4),
        el = document.createElement('i')
      const size = 2 + (i % 3)
      el.style.cssText =
        'left:' +
        x +
        'px;top:' +
        y +
        'px;width:' +
        size +
        'px;height:' +
        size +
        'px;--dx:' +
        r * Math.cos(t) +
        'px;--dy:' +
        r * Math.sin(t) +
        'px'
      fragment.append(el)
    }
    spark.replaceChildren(fragment)
  }
}
spark.addEventListener('animationend', (e) => e.target.remove())
function request() {
  if (!raf) raf = requestAnimationFrame(draw)
}
function draw(t) {
  raf = 0
  if (tween) {
    const s = Math.max(0, Math.min(1, (t - tween.at) / tween.duration))
    angle = tween.start + tween.delta * s * s * (3 - 2 * s)
    if (s >= 1) tween = null
    else request()
  }
  const moving = !!((drag?.moved && !drag.paused) || tween || adjusting)
  const start = performance.now()
  viewport(moving ? motionSizes[qualityLevel] : fullSize)
  updateShape(profile, sizes[profile])
  render(angle, selected, hover)
  if (moving) tuneQuality(performance.now() - start)
  else overBudget = spareFrames = 0
  const s = Math.sin(angle),
    c = Math.cos(angle)
  feet.forEach((foot, i) => {
    const shift = i ? 1 : -1
    foot.style.left = 37 + (((shift * 1.67 * c + s * 0.48) / modelHeight) * 100) / 0.53 + '%'
    foot.style.bottom = -0.57 + (0.87 + shift * 1.54 * s - c * 0.48) * 0.86 + '%'
  })
  if (!moving && !labelsEnabled) {
    const key = [profile, sizes[profile], angle, selected, side, rect.width, rect.top, rect.left].join()
    if (tag.dataset.state !== key || burst) {
      annotate()
      tag.dataset.state = key
    }
  } else {
    lead.style.display = 'none'
    tag.textContent = ''
    tag.dataset.state = ''
  }
  updateLabels(moving)
  burst = false
}
// Use the same painted silhouette for rotation ownership and the host swipe boundary.
function overFigure(clientX, clientY) {
  if (!layers || !rect || !rect.height) return true
  // Include clothes, head and hands, not only clickable muscle IDs. Use a
  // fingertip margin and the same display coordinates as the viewer's pick().
  const x = Math.round(((clientX - rect.left) * w) / rect.width)
  const y = Math.round(((clientY - rect.top) * h) / rect.height)
  const pad = Math.ceil((13 * h) / rect.height)
  if (x < -pad || x >= w + pad || y < -pad || y >= h + pad) return false
  for (let row = Math.max(0, y - pad); row <= Math.min(h - 1, y + pad); row++) {
    const span = Math.floor(Math.sqrt(pad * pad - (row - y) ** 2))
    const end = Math.min(w - 1, x + span)
    for (let col = Math.max(0, x - span); col <= end; col++) {
      if (layers[row * w + col]) return true
    }
  }
  return false
}

function pick(X, Y, pad = 0) {
  if (!ids || !rect) return 0
  if (stage.dataset.lift && Y < stageRect.top + controls.offsetTop + controls.offsetHeight + 9) return 0
  const px = Math.floor(((X - rect.left) * w) / rect.width),
    py = Math.floor(((Y - rect.top) * h) / rect.height)
  if (px < 0 || px >= w || py < 0 || py >= h) return 0
  if (ids[py * w + px] || !pad) return ids[py * w + px]
  const span = Math.round((pad * h) / rect.height)
  let choice = 0,
    near = span * span
  for (let j = Math.max(0, py - span); j <= Math.min(h - 1, py + span); j++)
    for (let i = Math.max(0, px - span); i <= Math.min(w - 1, px + span); i++) {
      const id = ids[j * w + i],
        d = (i - px) ** 2 + (j - py) ** 2
      if (id && d < near) {
        near = d
        choice = id
      }
    }
  return choice
}
function clearHover() {
  hoverLabel(0)
  if (hover) {
    hover = 0
    request()
  }
  stage.style.cursor = ''
}
function rotate(to) {
  clearHover()
  const delta = Math.atan2(Math.sin(to - angle), Math.cos(to - angle))
  if (reduce.matches || Math.abs(delta) < 0.03) {
    angle = to
    tween = null
  } else
    tween = {
      start: angle,
      delta,
      at: performance.now(),
      duration: Math.min(425, Math.abs(delta) * 160 + 86),
    }
  request()
}
function choose(id) {
  selected = id
  syncTraining(id)
  burst = !!id
  clearHover()
  request()
}
// Body taps are committed on pointerup. Suppress the compatibility mouse
// click so a newly exposed sheet button cannot receive the same gesture.
stage.addEventListener(
  'touchend',
  (e) => {
    if (
      e.cancelable &&
      e.changedTouches.length === 1 &&
      !e.touches.length &&
      !e.target.closest('#customize,.muscle-labels,#openFamilies')
    )
      e.preventDefault()
  },
  { passive: false },
)
stage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !e.isPrimary || e.target.closest('#customize,.muscle-labels,#openFamilies')) return
  tween = null
  stage.setPointerCapture(e.pointerId)
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, start: angle, moved: false }
  if (viewerHost && e.pointerType === 'touch' && training.hidden)
    drag.fromSpace = !overFigure(e.clientX, e.clientY)
  clearHover()
  stage.style.cursor = 'grabbing'
})
stage.addEventListener('pointermove', (e) => {
  if (drag && drag.id === e.pointerId) {
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y
    if (!drag.moved && dx * dx + dy * dy < 36) return
    // On the website an empty-space swipe to the right belongs to navigation.
    // Keep a leftward turn available for one-handed access to the back.
    if (drag.fromSpace) {
      if (dx >= -Math.abs(dy)) return release({ pointerId: e.pointerId, type: 'pointercancel' })
      drag.fromSpace = false
    }
    drag.moved = true
    drag.paused = false
    clearTimeout(pauseTimer)
    pauseTimer = setTimeout(pauseRotation, 105)
    angle = drag.start + (dx * pi) / Math.min(rect.height * 0.48, stageRect.width * 0.62)
    request()
  } else if (!drag && !tween && e.pointerType === 'mouse') {
    const id = e.target.closest('#customize,.muscle-labels,#openFamilies') ? 0 : pick(e.clientX, e.clientY)
    hoverLabel(id, e.clientX, e.clientY)
    stage.style.cursor = id ? 'pointer' : ''
    const next = lean || id === selected ? 0 : id
    if (next !== hover) {
      hover = next
      request()
    }
  }
})
function release(e) {
  if (!drag || drag.id !== e.pointerId) return
  const tap = !drag.moved && e.type === 'pointerup' && Math.hypot(drag.x - e.clientX, drag.y - e.clientY) < 6
  clearTimeout(pauseTimer)
  drag = null
  clearHover()
  if (tap) {
    const id = pick(e.clientX, e.clientY, e.pointerType === 'touch' ? 9 : 4)
    side = e.clientX >= rect.left + rect.width * 0.5 ? 1 : -1
    choose(id === selected ? 0 : id)
  }
  angle %= 2 * pi
  request()
}
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'])
  stage.addEventListener(event, release)
stage.addEventListener('pointerleave', () => {
  if (!drag) clearHover()
})
function reflectProfile() {
  male.setAttribute('aria-pressed', String(profile === 0))
  female.setAttribute('aria-pressed', String(profile === 1))
  const name = profile ? '女性' : '男性'
  stage.setAttribute('aria-label', name + '肌群模型')
  slider.value = sizes[profile]
  slider.style.setProperty('--fill', slider.value + '%')
  slider.setAttribute('aria-valuetext', slider.value + '%，从纤细到健壮')
}
function settled() {
  clearTimeout(settleId)
  if (adjusting) {
    adjusting = false
    request()
    refreshCrops()
  }
}
function switchProfile(next) {
  if (next === profile) return
  settled()
  clearHover()
  profile = next
  reflectProfile()
  refreshFigures()
  request()
}
male.onclick = () => switchProfile(0)
female.onclick = () => switchProfile(1)
slider.addEventListener('input', () => {
  clearTimeout(settleId)
  sizes[profile] = slider.valueAsNumber
  adjusting = true
  reflectProfile()
  clearHover()
  request()
  settleId = setTimeout(settled, 130)
})
for (const evt of ['change', 'pointerup', 'pointercancel', 'blur']) slider.addEventListener(evt, settled)
reflectProfile()
$('reset').onclick = () => {
  settled()
  sizes[profile] = 40
  reflectProfile()
  side = 1
  choose(0)
  rotate(0)
}
box.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && training.hidden) choose(0)
  else if (e.key === 'Escape') return
  else if (['ArrowLeft', 'ArrowRight'].includes(e.key))
    rotate(angle + ((e.key === 'ArrowRight' ? 1 : -1) * pi) / 12)
  else if (['ArrowUp', 'ArrowDown'].includes(e.key)) {
    const visible = names.map((_, id) => id).filter((id) => id && (locate(id, 1) || locate(id, -1)))
    const down = e.key === 'ArrowDown'
    const index = visible.indexOf(selected)
    if (visible.length)
      choose(
        visible[
          index < 0
            ? down
              ? 0
              : visible.length - 1
            : (index + visible.length + (down ? 1 : -1)) % visible.length
        ],
      )
  } else return
  e.preventDefault()
})
const observer = new ResizeObserver(resize)
observer.observe(box)
observer.observe(stage)
window.addEventListener('resize', resize)
resize()

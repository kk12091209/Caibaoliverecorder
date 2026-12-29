let labelsEnabled = false

const { updateLabels, hoverLabel } = (() => {
  const toggle = $('labelToggle')
  const root = document.createElement('div')
  root.id = 'muscleLabels'
  root.className = 'muscle-labels'
  root.hidden = true
  root.innerHTML = '<svg aria-hidden="true"></svg>'
  const lines = root.firstChild
  const tip = document.createElement('div')
  tip.id = 'muscleTip'
  tip.hidden = true
  tip.setAttribute('aria-hidden', 'true')
  stage.append(root, tip)

  // Preferred side and height for each name. Actual anchors are taken from
  // the visible muscle map, so a label never points at an occluding limb.
  const slots = [
    0, 0.205, 0.32, -0.38, -0.165, -0.28, -0.285, 0.412, 0.66, -0.647, 0.825, -0.14, 0.336, -0.41, -0.635, 0.66,
    -0.8, 0.25, 0.506,
  ]
  const entries = names.map((name, id) => {
    if (!id) return null
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'g')
    line.innerHTML = '<path/><circle r="3"/>'
    lines.append(line)
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = name
    button.dataset.muscle = id
    button.setAttribute('aria-label', name)
    button.addEventListener('click', () => {
      side = item.sign
      choose(id === selected ? 0 : id)
    })
    root.append(button)
    const item = { id, name, line, button }
    return item
  })

  let key = '',
    pointed = 0
  function hoverLabel(id, clientX, clientY) {
    if (pointed !== id) {
      entries[pointed]?.button.classList.remove('pointed')
      pointed = id
      if (labelsEnabled) entries[id]?.button.classList.add('pointed')
    }
    tip.hidden = !id || id === selected || labelsEnabled || !stageRect
    if (tip.hidden) return
    const name = names[id]
    if (tip.textContent !== name) tip.textContent = name
    const x = clientX - stageRect.left,
      y = clientY - stageRect.top
    const width = name.length * 14 + 24
    const left = x + width + 14 > stageRect.width ? x - width - 12 : x + 14
    tip.style.transform = 'translate(' + Math.round(left) + 'px,' + Math.round(y > 43 ? y - 41 : y + 12) + 'px)'
  }

  toggle?.setAttribute('aria-controls', root.id)
  toggle?.setAttribute('aria-pressed', 'false')
  toggle?.addEventListener('click', () => {
    // The full-height drawer covers the figure on phones. The same header
    // button takes the user straight back to the labelled figure there.
    const covered = stage.inert
    if (covered) choose(0)
    labelsEnabled = covered || !labelsEnabled
    toggle.setAttribute('aria-pressed', String(labelsEnabled))
    root.hidden = !labelsEnabled
    key = tag.dataset.state = ''
    hoverLabel(0)
    request()
  })

  // Sample all muscles together. Restrict the scan to a coarse grid even on
  // high-DPI displays, and reject slivers without interior pixels.
  function samples(moving) {
    const step = Math.max(1, Math.floor(h / (moving ? 160 : 240)))
    const outline = [new Uint16Array(h), new Uint16Array(h)]
    const map = Array.from({ length: entries.length * 2 }, () => ({
      n: 0,
      x: 0,
      y: 0,
      distance: Infinity,
    }))
    for (let pass = 0; pass < 2; pass++) {
      for (let y = step; y < h - step; y += step) {
        for (let x = step; x < w - step; x += step) {
          const index = y * w + x,
            id = ids[index]
          if (!pass && layers[index]) {
            const edge = outline[+(x >= w / 2)]
            edge[y] = Math.max(edge[y], Math.abs(x - w / 2))
          }
          // Retain the narrow outer hip strip when seen from the front.
          const inset = id === 18 ? Math.max(1, step >> 1) : step
          if (
            !id ||
            ids[index - inset] !== id ||
            ids[index + inset] !== id ||
            ids[index - w * inset] !== id ||
            ids[index + w * inset] !== id
          )
            continue
          const point = map[id * 2 + (x >= w / 2)]
          if (!pass) {
            point.n++
            point.x += x
            point.y += y
          } else {
            const d = (x - point.x / point.n) ** 2 + (y - point.y / point.n) ** 2
            if (d < point.distance) {
              point.distance = d
              point.px = x
              point.py = y
            }
          }
        }
      }
    }
    return { map, outline, step, min: 0.00055 * (h / step) ** 2 }
  }

  function updateLabels(moving) {
    if (!labelsEnabled) return
    const W = stageRect.width,
      H = rect.height
    const next = [profile, sizes[profile], angle, selected, W, H, rect.top, rect.left, moving].join()
    if (next === key) return
    key = next
    root.classList.toggle('moving', moving)
    const { map, outline, step, min } = samples(moving)
    const top = rect.top - stageRect.top,
      cx = rect.left - stageRect.left + rect.width / 2
    const font = Math.max(12, Math.min(17, Math.floor(W * 0.034), Math.round(H * 0.021 + 2)))
    const gap = Math.max(26, Math.min(42, H * 0.08))
    root.style.fontSize = font + 'px'
    root.style.setProperty('--hit', Math.min(40, gap) + 'px')
    const columns = [[], []]
    for (const item of entries) {
      if (!item) continue
      const { id, button, line } = item
      const left = map[id * 2],
        right = map[id * 2 + 1]
      const slot = id === 4 && Math.cos(angle) < 0 ? 0.13 : slots[id]
      let sign = Math.sign(slot)
      if (left.n > right.n * 2.3 || (right.n < min && left.n >= min)) sign = -1
      if (right.n > left.n * 2.3 || (left.n < min && right.n >= min)) sign = 1
      const p = sign < 0 ? left : right
      button.hidden = true
      line.style.display = 'none'
      if (p.n < (selected === id ? 1 : id === 18 ? min * 0.36 : min)) continue
      item.sign = sign
      item.mass = id === selected ? Infinity : p.n
      item.x = cx + (p.px / w - 0.5) * rect.width
      item.y = top + (p.py / h) * H
      item.preferred = top + Math.abs(slot) * H
      if (stage.dataset.lift) {
        const lo = controls.offsetTop + controls.offsetHeight + 9 + gap / 2
        const hi = stageRect.height - training.offsetHeight - gap / 2
        if (item.y < lo - gap / 2 || item.y > hi + gap / 2) continue
        item.preferred = Math.max(lo, Math.min(hi, item.preferred))
      }
      columns[+(sign > 0)].push(item)
    }

    const low = stage.dataset.lift ? controls.offsetTop + controls.offsetHeight + 9 + gap / 2 : top + H * 0.09,
      high = stage.dataset.lift ? stageRect.height - training.offsetHeight - gap / 2 : top + H * 0.88
    const limit = Math.max(1, Math.floor((high - low) / gap) + 1)
    for (let column of columns) {
      if (column.length > limit) {
        column.sort((a, b) => b.mass - a.mass)
        column = column.slice(0, limit)
      }
      column.sort((a, b) => a.y - b.y)
      let last = low - gap
      column.forEach(({ id, name, button, line, x, y, sign, preferred }, i) => {
        const label = id === 9 && W < 500 ? '内收肌群' : id === 7 && W < 360 ? '前臂' : name
        const width = Math.max(40, label.length * font + 10)
        const radius = Math.min(H * 0.304 + 20, W / 2 - width - 5)
        const inner = cx + sign * radius

        const lo = last + gap,
          hi = high - (column.length - i - 1) * gap
        let Y = Math.max(lo, Math.min(preferred, hi))
        // Where space is tight, move the entire touch target clear of the
        // current silhouette, especially around the wrists on tall phones.
        if (radius < rect.width / 2) {
          const boundary = ((radius - 2) * w) / rect.width - step
          const edge = outline[+(sign > 0)]
          const fits = (row) => {
            if (row < lo || row > hi) return false
            const first = Math.floor(((row - top - gap / 2) * h) / H / step) * step
            const end = ((row - top + gap / 2) * h) / H + step
            for (let k = first; k <= end; k += step) if (edge[k] > boundary) return false
            return true
          }
          if (!fits(Y)) {
            let offset = 4
            while (Y - offset >= lo || Y + offset <= hi) {
              if (fits(Y - offset)) {
                Y -= offset
                break
              }
              if (fits(Y + offset)) {
                Y += offset
                break
              }
              offset += 4
            }
          }
        }
        last = Y
        const bend = inner - sign * Math.max(0, Math.min(H * 0.062, Math.abs(inner - x) * 0.45))
        const active = selected === id
        if (button.textContent !== label) button.textContent = label
        button.hidden = false
        button.style.width = width + 'px'
        button.style.left = Math.round(inner - (sign > 0 ? 0 : width)) + 'px'
        button.style.top = Math.round(Y) + 'px'
        button.setAttribute('aria-pressed', String(active))
        line.style.display = ''
        line.classList.toggle('active', active)
        line.firstChild.setAttribute('d', 'M' + x + ' ' + y + ' L' + bend + ' ' + Y + ' H' + inner)
        line.lastChild.setAttribute('cx', x)
        line.lastChild.setAttribute('cy', y)
      })
    }
  }
  return { updateLabels, hoverLabel }
})()

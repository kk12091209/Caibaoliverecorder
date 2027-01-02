// Local, versioned content only. No third-party player runs inside the viewer.
// The build injects lessons and machinePictures from the two verified catalogs.
const training = $('training'),
  catalog = $('catalog'),
  lesson = $('lesson')
const gymTab = $('gymTab'),
  bodyTab = $('bodyTab'),
  grip = $('sheetGrip')
const zoom = $('photoZoom')
const glyphs = {
  right: 'M9 5l7 7-7 7',
  left: 'M15 5l-7 7 7 7',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  external: 'M14 4h6v6M20 4l-9 9M10 6H5v13h13v-5',
  view: 'M3 9V4h6M15 4h6v5M21 15v5h-6M9 20H3v-5',
  play: 'M7 5v14l12-7Z',
  stop: 'M6 6h12v12H6z',
  book: 'M12 6q-5-3-10-1v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  tv: 'M5 7h14a2 2 0 0 1 2 2v10H3V9a2 2 0 0 1 2-2ZM8 2l4 5 4-5m-8 10v-3m8 3v-3',
}
const svgIcon = (k) =>
  '<svg class="ti" viewBox="0 0 24 24" aria-hidden="true"><path d="' + glyphs[k] + '"/></svg>'
const escapeText = (str) =>
  str.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
let activeKey = '',
  currentStep = 0,
  frameToken = 0
let sheetExpanded = false,
  startGrip = null,
  restoreTo = null
let route = null
let linkedEntry = false
const trail = []
const guide = $('openGuide'),
  tabs = $('trainingTabs'),
  heading = $('trainingTitle'),
  back = $('toList')
const stacked = matchMedia('(max-width: 920px), (max-aspect-ratio: 1/1)')
// In a short bottom-sheet preview, bring the chosen area above the sheet.
// Keep the mesh, projected labels and pointer picking in the same coordinates.
const poseCenter = {
  1: 0.268,
  4: 0.255,
  11: 0.244,
  17: 0.245,
  2: 0.376,
  3: 0.361,
  5: 0.322,
  6: 0.322,
  7: 0.431,
  8: 0.614,
  9: 0.596,
  10: 0.812,
  12: 0.35,
  13: 0.397,
  14: 0.497,
  15: 0.61,
  16: 0.793,
  18: 0.48,
}
function frameSelection(compact) {
  const center = compact && route?.kind === 'muscle' ? poseCenter[route.id] : 0
  const old = stage.dataset.lift || ''
  let shift = 0
  const oldHeight = stage.style.getPropertyValue('--focus-height')
  // Keep the entire face visible for the upper-body landmarks. For lower
  // limbs move the original view vertically so the target stays legible.
  const portrait = center && [1, 4, 5, 6, 11, 17].includes(route.id)
  if (portrait) {
    const headroom =
      training.offsetTop - stage.getBoundingClientRect().top - controls.offsetTop - controls.offsetHeight - 12
    const height = Math.round(
      Math.min(stage.clientHeight * 0.87, stage.clientWidth * 1.6, Math.max(140, headroom / (center + 0.062))),
    )
    stage.style.setProperty('--focus-height', height + 'px')
    stage.dataset.portrait = 'true'
  } else if (oldHeight) {
    stage.style.removeProperty('--focus-height')
    delete stage.dataset.portrait
  }
  if (center && !portrait) {
    const topEdge = controls.offsetTop + controls.offsetHeight + 9
    const end =
      training.offsetTop -
      stage.offsetTop -
      (training.offsetParent === null ? stage.getBoundingClientRect().top : 0)
    const anchor = box.offsetTop + box.offsetHeight * center
    shift = Math.max(0, Math.round(anchor - Math.max(topEdge + 12, end - Math.min(68, (end - topEdge) * 0.36))))
    if (shift > 0) {
      stage.dataset.lift = String(shift)
      stage.style.setProperty('--lift', shift + 'px')
      stage.style.setProperty('--cut', Math.max(0, topEdge - box.offsetTop + shift) + 'px')
      const labels = $('muscleLabels')
      labels.style.clipPath = 'inset(' + topEdge + 'px 0 ' + training.offsetHeight + 'px)'
    }
  }
  if (!shift && old) {
    delete stage.dataset.lift
    $('muscleLabels').style.clipPath = ''
  }
  if ((stage.dataset.lift || '') !== old || stage.style.getPropertyValue('--focus-height') !== oldHeight)
    resize()
}
function paintSheet() {
  const expanded = !!activeKey || sheetExpanded || innerHeight <= 550
  training.classList.toggle('tall', expanded)
  updateModal(stacked.matches)
  grip.setAttribute('aria-expanded', String(expanded))
  grip.setAttribute('aria-label', expanded ? '收起面板' : '展开面板')
  grip.hidden = !!activeKey || innerHeight <= 550
  frameSelection(!expanded && stacked.matches)
}
function routeTitle(r) {
  if (r.kind === 'families') return '动作库'
  if (r.kind === 'family') return familyTitles[r.family] + '变式'
  if (r.kind === 'floor') return '徒手动作'
  if (r.kind === 'series') return machines[r.m].name + '动作'
  if (r.key) return lessons[r.key].title
  if (r.m) return machines[r.m].name + (r.id ? ' · ' + names[r.id] : '')
  if (r.id) return r.id === 1 ? '胸部训练' : names[r.id] + '训练'
  return '器械图鉴'
}
const openInsets = () => Array.from(catalog.querySelectorAll('details[open]'), (x) => x.dataset.inset)
function savePosition(source) {
  if (!route) return
  route.top = ($('lessonContent') || catalog).scrollTop
  route.expanded = sheetExpanded
  route.yaw = tween ? tween.start + tween.delta : angle
  route.side = side
  route.step = currentStep
  if (route.kind === 'muscle') route.insets = openInsets()
  if (source) {
    const attr = [
      'data-machine',
      'data-exercise',
      'data-target',
      'data-parts',
      'data-alt',
      'data-involved',
      'data-free-list',
      'data-series',
      'data-family',
      'data-library',
    ].find((k) => source.hasAttribute(k))
    if (attr) route.returnFocus = '[' + attr + '="' + source.getAttribute(attr) + '"]'
  }
}
function jump(next, source) {
  savePosition(source)
  trail.push(route)
  // Following a related action back to an earlier lesson should not make a loop.
  const earlier = next.key ? trail.findIndex((r) => r.key === next.key) : -1
  if (earlier >= 0) {
    const prev = trail[earlier]
    trail.length = earlier
    display(prev)
  } else display(next)
}
function goBack() {
  if (trail.length) display(trail.pop())
  else choose(0)
}
function openRoot(next, source, linked = false) {
  linkedEntry = linked
  restoreTo = source
  trail.length = 0
  sheetExpanded = next.kind === 'guide'
  training.hidden = false
  document.body.classList.add('training-open')
  display(next)
  resize()
}
function syncTraining(id) {
  if (regions.has(id)) {
    openRoot(
      {
        kind: 'muscle',
        id,
        body: !matchingMachines(id).length,
        yaw: id === 18 && Math.cos(angle) > 0.5 ? pi : angle,
        side,
      },
      box,
    )
    return
  }
  if (training.hidden) return
  sampleObserver?.disconnect()
  const restore = training.contains(document.activeElement)
  stopMotion()
  if (zoom.open) zoom.close()
  training.hidden = true
  frameSelection(false)
  updateModal(false)
  $('headerCrop').replaceChildren()
  document.body.classList.remove('training-open')
  guide.setAttribute('aria-expanded', 'false')
  const linked = linkedEntry
  linkedEntry = false
  setTrainingLink(null, null)
  route = null
  trail.length = 0
  activeKey = ''
  catalog.replaceChildren()
  lesson.replaceChildren()
  refreshCrops()
  if (restore && restoreTo) restoreTo.focus({ preventScroll: true })
  resize()
  publishNavigation()
  if (linked) viewerHost?.closeLink()
}
function showTarget(r) {
  const id = r.id || 0
  clearHover()
  side = r.side || 1
  selected = id
  if (r.yaw !== undefined) rotate(r.yaw)
  else if (id) {
    const rear = [6, 11, 12, 13, 14, 15, 16, 17, 18].includes(id) || rearDelt.has(r.key)
    const yaw = rear
      ? pi
      : id === 3
        ? 0.18
        : ['lateral', 'dblateral', 'lateralpress'].includes(r.key)
          ? 0.85
          : 0
    if (Math.cos(angle - yaw) < 0.92 || tween) rotate(yaw)
  }
  request()
}
// Grouping uses each movement's primary target. Filtering by a broad
// region leaves the full set of options on a multi-use machine available.
const filterBar = $('equipmentFilter')
for (const name of Object.keys(library.filters)) {
  const button = document.createElement('button')
  button.type = 'button'
  button.dataset.filter = name
  button.textContent = name
  button.addEventListener('click', () => {
    if (
      !route ||
      !['floor', 'guide'].includes(route.kind) ||
      (name === route.filter && !route.query && !route.gearType)
    )
      return
    display({ kind: route.kind, filter: name, top: 0 }, true)
  })
  filterBar.append(button)
}
catalog.addEventListener('change', (e) => {
  if (e.target.id !== 'gearType' || route?.kind !== 'guide') return
  display({ kind: 'guide', filter: route.filter, gearType: e.target.value, top: 0 }, true)
  $('gearType')?.focus({ preventScroll: true })
})
function configureChooser(r) {
  const rootMuscle = r.kind === 'muscle'
  const matches = rootMuscle ? matchingMachines(r.id).length : 0
  const free = rootMuscle ? freeFor(r.id).length : 0
  const both = matches > 0 && free > 0
  filterBar.hidden = !['guide', 'floor'].includes(r.kind)
  $('searchBox').hidden = r.kind !== 'guide' && r.kind !== 'families'
  if (!$('searchBox').hidden) {
    guideSearch.placeholder = r.kind === 'families' ? '搜索动作或肌群' : '搜索器械或动作'
    guideSearch.setAttribute('aria-label', guideSearch.placeholder)
    if (guideSearch.value !== (r.query || '')) guideSearch.value = r.query || ''
  }
  filterBar.querySelector('[data-filter="有氧"]').hidden = r.kind === 'floor'
  filterBar.setAttribute('aria-label', r.kind === 'floor' ? '按训练部位筛选徒手动作' : '按训练部位筛选器械')
  if (!filterBar.hidden) {
    for (const button of filterBar.children)
      button.setAttribute('aria-pressed', String(button.dataset.filter === (r.filter || '全部')))
  }
  tabs.hidden = $('switchRow').hidden = !both
  catalog.setAttribute('role', both ? 'tabpanel' : 'region')
  catalog.setAttribute('aria-labelledby', both ? (r.body ? 'bodyTab' : 'gymTab') : 'trainingTitle')
  if (both) {
    for (const [tab, count] of [
      [gymTab, matches],
      [bodyTab, free],
    ]) {
      const on = tab === (r.body ? bodyTab : gymTab)
      tab.setAttribute('aria-selected', String(on))
      tab.tabIndex = on ? 0 : -1
      tab.querySelector('small').textContent = count
    }
    $('swapTraining').innerHTML =
      (r.body
        ? '想换种方式练？<strong>查看健身房器械</strong>'
        : '没有合适的器械？<strong>查看徒手动作</strong>') + svgIcon('arrow')
  }
}
function display(next, keepFocus = false) {
  stopMotion()
  route = next
  showTarget(next)
  const fromGuide = (trail[0] || route).kind === 'guide'
  guide.setAttribute('aria-expanded', String(fromGuide))
  const isRoot = !trail.length
  activeKey = route.key || ''
  setTrainingLink(activeKey, ['lesson', 'actions', 'parts'].includes(route.kind) ? route.m : null)
  sheetExpanded = route.expanded ?? sheetExpanded
  training.dataset.page = route.kind
  training.dataset.group = route.kind === 'muscle' ? String(route.id) : ''
  heading.hidden = !isRoot
  updateSheetTitle()
  if (isRoot && linkedEntry && route.kind !== 'guide')
    heading.textContent = activeKey ? '动作详情' : '器械详情'
  back.hidden = isRoot
  back.querySelector('span').textContent = isRoot ? '返回' : '返回' + routeTitle(trail[trail.length - 1])
  configureChooser(route)
  paintSheet()
  catalog.hidden = !!activeKey
  lesson.hidden = !activeKey
  catalog.replaceChildren()
  lesson.replaceChildren()
  training.setAttribute('aria-label', routeTitle(route))
  if (activeKey) {
    detailView(activeKey)
    if (route.step) showStep(route.step)
  } else if (route.kind === 'parts') catalog.innerHTML = targetGrid(route.m, trail[0]?.filter)
  else if (route.kind === 'actions') catalog.innerHTML = exerciseList(route.m, route.id)
  else if (route.kind === 'floor' || route.kind === 'series')
    catalog.innerHTML = movementLibrary(route.filter || '全部', route.m)
  else if (route.kind === 'families') catalog.innerHTML = familyGallery(route.query)
  else if (route.kind === 'family') catalog.innerHTML = familyPage(route)
  else if (route.kind === 'guide') catalog.innerHTML = guideResults(route)
  else catalog.innerHTML = muscleContent(route.id, route.body)
  if (route.kind === 'muscle' && route.insets)
    for (const inset of catalog.querySelectorAll('[data-inset]'))
      inset.open = route.insets.includes(inset.dataset.inset)
  if (route.invalidLink) {
    const message = document.createElement('p')
    message.setAttribute('role', 'status')
    message.className = 'unavailable-link'
    message.textContent = '链接中的动作或器械不可用，请重新搜索。'
    catalog.prepend(message)
  }
  observeSamples()
  refreshCrops()
  const content = $('lessonContent') || catalog
  content.scrollTop = route.top || 0
  const dest =
    (route.returnFocus && content.querySelector(route.returnFocus)) ||
    (isRoot ? heading : content.querySelector('h2'))
  if (!keepFocus && (stacked.matches || !(document.activeElement === box && isRoot)))
    dest?.focus({ preventScroll: true })
  publishNavigation()
}
guide.onclick = () => {
  if (route?.kind === 'guide') choose(0)
  else openRoot({ kind: 'guide', filter: '全部' }, guide)
}
$('closeTraining').onclick = () => choose(0)
back.onclick = goBack
function changeCategory(body) {
  if (!route || !!route.body === body) return
  const old = catalog.scrollTop
  display(
    {
      ...route,
      body,
      top: route.otherTop || 0,
      otherTop: old,
      insets: route.otherInsets,
      otherInsets: openInsets(),
      returnFocus: null,
    },
    true,
  )
  ;(body ? bodyTab : gymTab).focus({ preventScroll: true })
}
gymTab.onclick = () => changeCategory(false)
bodyTab.onclick = () => changeCategory(true)
$('swapTraining').onclick = () => changeCategory(!route.body)
tabs.onkeydown = (e) => {
  if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return
  e.preventDefault()
  changeCategory(e.key === 'End' || (e.key !== 'Home' && !route.body))
}
function openAction(key, trigger, from = route?.m) {
  jump(lessonRoute(key, from), trigger)
}
function openMachine(m, id, trigger) {
  jump(machineRoute(m, id), trigger)
}
function refreshFigures() {
  if (!route) return
  if (activeKey) {
    stopMotion()
    showStep(currentStep)
  } else if (route.m === 'adductor' && route.kind === 'parts') {
    for (const preview of catalog.querySelectorAll('[data-direction]'))
      preview.innerHTML = chestDiagram(preview.dataset.direction, 0.4, false, true)
  } else if (route.kind === 'floor' || catalog.querySelector('[data-preview]')) {
    for (const node of catalog.querySelectorAll('[data-preview]')) node.replaceChildren()
    observeSamples()
  } else if (route.kind === 'guide' && route.query) {
    for (const preview of catalog.querySelectorAll('[data-exercise] .visual'))
      preview.innerHTML = previewDiagram(preview.parentNode.dataset.exercise)
  } else if (catalog.querySelector('[data-sample]')) {
    const sample = catalog.querySelector('[data-sample]')
    sample.innerHTML = previewDiagram(sample.dataset.sample)
  } else if (route.body || route.kind === 'actions') {
    const list = catalog.querySelector('.choices')
    const keys = route.body ? freeFor(route.id) : actionsFor(route.m, route.id)
    list.outerHTML = exerciseChoices(keys, route.body)
  }
  refreshCrops()
}
grip.onclick = () => {
  sheetExpanded = !sheetExpanded
  paintSheet()
}
grip.onpointerdown = (e) => {
  startGrip = e.clientY
  grip.setPointerCapture(e.pointerId)
}
grip.onpointercancel = () => {
  startGrip = null
}
grip.onpointerup = (e) => {
  if (startGrip === null) return
  const delta = e.clientY - startGrip
  startGrip = null
  if (Math.abs(delta) < 12) return
  if (delta > 0 && !sheetExpanded) {
    choose(0)
    return
  }
  // A completed pointer capture on the button also sends a click.
  sheetExpanded = delta < 0
  paintSheet()
  const skip = (event) => {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  grip.addEventListener('click', skip, { capture: true, once: true })
  setTimeout(() => grip.removeEventListener('click', skip, true), 120)
}
window.addEventListener('resize', () => {
  if (!training.hidden) paintSheet()
})
function detailView(key) {
  const info = lessons[key],
    m = route.m,
    gym = !!m,
    video = info.video
  const parts =
    gym && m !== 'adductor' && regionsOf(m).length > 1 && !trail.some((r) => r.kind === 'parts' && r.m === m)
  const alternative = machines[m]?.alternatives?.[key]
  const cue =
    '<p class="recognize">' + (alternative ? machines[m].name + ' · ' + alternative : info.identify) + '</p>'
  const intro = gym
    ? '<div class="equipment-intro">' +
      inspectButton(m) +
      focusStrip(key) +
      '<div class="equipment-copy">' +
      cue +
      (alternative ? '' : pairedGear(key, m)) +
      (parts ? otherRegions(m) : '') +
      '</div></div>'
    : cue + focusStrip(key)
  const steps = info.steps
    .map(
      ([label], i) =>
        '<button type="button" data-step="' +
        i +
        '" aria-controls="motion stepText" aria-pressed="false"><span>' +
        (i + 1) +
        '</span>' +
        label +
        '</button>',
    )
    .join('')
  const also = info.also
    .map(
      (alt) =>
        '<button type="button" data-alt="' + alt + '">' + lessons[alt].name + svgIcon('right') + '</button>',
    )
    .join('')
  const view = movementView(key)
  lesson.innerHTML =
    '<div id="lessonContent" class="panel-scroll"><div class="how-to"><h2 tabindex="-1">' +
    info.title +
    '</h2>' +
    machineModeButtons(m, key) +
    intro +
    '<div class="prep"><h3>' +
    (gym && !machines[m].free ? '器械调节' : '开始前') +
    '</h3><p>' +
    (m === 'inclinerack'
      ? '让同伴在头端保护。检查挂钩和安全挡，先用轻杆在架内试出杠和回架位置。'
      : info.prepare) +
    '</p></div>' +
    '</div><div class="watch"><div class="walkthrough"><div class="figure-title"><h3>动作图解</h3><span>' +
    view +
    '</span><button type="button" id="playSteps"></button></div>' +
    '<div id="motion" role="img"></div>' +
    '<div class="phases" role="group" aria-label="分步查看">' +
    steps +
    '</div></div>' +
    '<p id="stepText" aria-live="polite"></p><p class="caution"><b>留意</b>' +
    info.check +
    '</p></div>' +
    (also ? '<div class="alternatives"><h3>相关动作</h3><div>' + also + '</div></div>' : '') +
    familyBacklink(key) +
    '<div class="sources"><a class="reference" href="' +
    info.ref +
    '" target="_blank" rel="noopener noreferrer">' +
    svgIcon('book') +
    info.refName +
    svgIcon('external') +
    '</a>' +
    '<p>' +
    (gym && !machines[m].free ? '器械结构可能不同，调节方式以现场铭牌为准。' : '在舒适范围内练习。') +
    '如有疼痛请停止。</p></div></div>' +
    '<div class="lesson-foot"><a class="video" href="https://www.bilibili.com/video/' +
    video.bvid +
    '/' +
    (video.page ? '?p=' + video.page : '') +
    '" target="_blank" rel="noopener noreferrer">' +
    svgIcon('tv') +
    '<span><strong>' +
    (video.related ? 'B 站 · 同部位训练参考' : key === 'walltoe' ? '去 B 站看动作参考' : '去 B 站看教学') +
    '</strong><small>' +
    escapeText(video.up) +
    (video.page ? ' · P' + video.page : '') +
    ' · ' +
    video.duration +
    '</small></span>' +
    svgIcon('external') +
    '</a></div>'
  $('lessonContent').scrollTop = 0
  const link = lesson.querySelector('a.video')
  const clipName =
    (video.related ? '同部位训练参考 · ' : '') + (key === 'walltoe' ? '靠墙抬脚尖动作参考' : video.title)
  link.title = clipName
  link.setAttribute(
    'aria-label',
    '去哔哩哔哩看「' + clipName + '」，' + video.up + '，' + video.duration + '，新窗口打开',
  )
  showStep(0)
  playLabel(false)
}
function playLabel(running) {
  if ($('playSteps'))
    $('playSteps').innerHTML = svgIcon(running ? 'stop' : 'play') + (running ? '停止' : '连续演示')
}
function stopMotion() {
  if (frameToken) cancelAnimationFrame(frameToken)
  frameToken = 0
  playLabel(false)
}
function showStep(index, paint = true) {
  currentStep = index
  const info = lessons[activeKey],
    step = info.steps[index]
  for (const btn of lesson.querySelectorAll('button[data-step]'))
    btn.setAttribute('aria-pressed', String(+btn.dataset.step === index))
  $('stepText').textContent = step[1]
  $('motion').setAttribute('aria-label', info.title + '，' + step[0] + '。' + step[1])
  if (paint) $('motion').innerHTML = chestDiagram(activeKey, index === 1 ? 1 : 0, index === 2)
}
function revealSteps() {
  const panel = $('lessonContent')
  const diagram = lesson.querySelector('.walkthrough').getBoundingClientRect()
  const copy = $('stepText').getBoundingClientRect()
  const area = panel.getBoundingClientRect()
  const delta = diagram.top - area.top - 8
  if (delta < 0 || copy.bottom > area.bottom - 8) {
    panel.scrollBy({ top: delta, behavior: reduce.matches ? 'instant' : 'smooth' })
  }
}
function playMotion() {
  if (frameToken) {
    stopMotion()
    showStep(currentStep)
    return
  }
  revealSteps()
  const then = performance.now()
  let last = -1e4,
    lastPosition = 0
  showStep(0)
  playLabel(true)
  function update(now) {
    const elapsed = now - then
    if (elapsed >= 5600) {
      stopMotion()
      showStep(2)
      return
    }
    const phase = elapsed < 1200 ? 0 : elapsed < 3450 ? 1 : 2
    if (currentStep !== phase) showStep(phase, reduce.matches)
    if (!reduce.matches && now - last >= (lean ? 90 : 50)) {
      const turn = phase === 0 ? 0 : phase === 1 ? ramp(1200, 2660, elapsed) : 1 - ramp(3450, 5040, elapsed)
      const cardioPhase = [
        'dbcarry',
        'kbcarry',
        'heelwalk',
        'walktoe',
        'treadwalk',
        'cycle',
        'elliptical',
        'stairs',
        'ropes',
        'medicine',
        'sled',
        'step',
        'ropejump',
        'spin',
        'recumbent',
        'airfan',
      ].includes(activeKey)
        ? Math.min(3, Math.max(0, ((elapsed - 200) / 5200) * 3))
        : undefined
      if (cardioPhase !== undefined || turn !== lastPosition) {
        $('motion').innerHTML = chestDiagram(activeKey, turn, phase === 2, true, cardioPhase)
        lastPosition = turn
      }
      last = now
    }
    frameToken = requestAnimationFrame(update)
  }
  frameToken = requestAnimationFrame(update)
}
training.addEventListener('click', (e) => {
  const btn = e.target.closest('button')
  if (!btn || !route) return
  const d = btn.dataset
  if (d.library) showFamilies(btn)
  else if (d.family !== undefined) visitFamily(+d.family, btn)
  else if (d.scope) {
    if (route.scope !== d.scope) {
      display({ ...route, scope: d.scope, top: 0, returnFocus: null }, true)
      catalog.querySelector('[data-scope="' + d.scope + '"]')?.focus({ preventScroll: true })
    }
  } else if (d.freeList) enterFloor(btn)
  else if (d.series) jump({ kind: 'series', m: d.series, expanded: true }, btn)
  else if (d.involved) openAction(d.involved, btn)
  else if (d.match) openAction(d.match, btn, d.machine)
  else if (d.machine) openMachine(d.machine, route.id, btn)
  else if (d.target) openMachine(route.m, +d.target, btn)
  else if (d.mode && machines[route.m]?.keys.includes(d.mode) && activeKey !== d.mode) {
    display(lessonRoute(d.mode, route.m), true)
    lesson.querySelector('[data-mode="' + d.mode + '"]')?.focus({ preventScroll: true })
  } else if (btn.id === 'clearGuide') {
    updateQuery('')
    guideSearch.focus({ preventScroll: true })
  } else if (d.parts) {
    const prev = trail.map((r) => r.kind === 'parts' && r.m).lastIndexOf(d.parts)
    if (prev >= 0) {
      const to = trail[prev]
      trail.length = prev
      display(to)
    } else jump({ kind: 'parts', m: d.parts, expanded: true }, btn)
  } else if (d.exercise || d.alt) openAction(d.exercise || d.alt, btn)
  else if (d.step !== undefined) {
    stopMotion()
    showStep(+d.step)
    const area = $('lessonContent')
    if (area.clientHeight > lesson.querySelector('.walkthrough').offsetHeight + 30) revealSteps()
  } else if (btn.id === 'playSteps') playMotion()
  else if (d.photo) {
    stopMotion()
    if (activeKey) showStep(currentStep)
    const m = d.photo
    setPhotoLink(null, m)
    $('photoCaption').textContent = machines[m].name
    $('bigImage').innerHTML =
      machinePicture(m, true) + '<p>AI 器械示意图 · 实际结构和调节方式以现场铭牌为准</p>'
    zoom.showModal()
    publishNavigation()
  }
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !zoom.open && !training.hidden && !e.defaultPrevented) {
    e.preventDefault()
    if ((route?.kind === 'guide' || route?.kind === 'families') && route.query) {
      updateQuery('')
      guideSearch.focus({ preventScroll: true })
    } else goBack()
  }
})
$('closePhoto').onclick = () => zoom.close()
zoom.addEventListener('close', () => {
  if (!zoom.open) {
    setPhotoLink(null, null)
    $('bigImage').replaceChildren()
  }
  publishNavigation()
})
zoom.addEventListener('click', (e) => {
  if (e.target === zoom) {
    const r = zoom.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) zoom.close()
  }
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden && frameToken) {
    stopMotion()
    showStep(currentStep)
  }
})

// Links from the optional visual index open the same navigation stack as a tap.
function routeHash() {
  return viewerHost ? viewerHost.readHash() : location.hash
}
function openGearLink() {
  const hash = routeHash()
  if (hash === '#families' || hash.startsWith('#family=')) {
    showFamilies()
    if (hash !== '#families') {
      const i = Number(new URLSearchParams(hash.slice(1)).get('family'))
      if (familyTitles[i]) visitFamily(i, catalog.querySelector('[data-family="' + i + '"]'))
    }
    return
  }
  if (hash === '#free') {
    openRoot({ kind: 'guide', filter: '全部' }, guide)
    enterFloor(catalog.querySelector('[data-free-list]'))
    return
  }
  const initial = resolveTrainingLink(hash)
  if (initial) openRoot(initial, guide, true)
}
// The viewer owns the stack and announces changes explicitly. The adapter
// can read its depth without inspecting the rendered page or observing mutations.
function navigationDepth() {
  // A shared URL is already a browser entry. Only subsequent selections
  // should add steps before the visitor can return to the referring app.
  return (training.hidden ? 0 : trail.length + Number(!linkedEntry)) + Number(zoom.open)
}
function publishNavigation() {
  if (!viewerHost) return
  catalog.toggleAttribute('data-no-back', route?.kind === 'muscle')
  viewerHost.changed()
}
if (viewerHost) {
  for (const control of [controls, grip, tabs, filterBar, $('searchBox'), $('muscleLabels'), $('openFamilies')])
    control.setAttribute('data-no-back', '')
  viewerHost.connect({
    depth: navigationDepth,
    back() {
      if (zoom.open) zoom.close()
      else if (!training.hidden) goBack()
    },
    canSwipe(target, x, y) {
      if (target.closest('[data-no-back]') || window.visualViewport?.scale > 1.05) return false
      if (zoom.open) return zoom.contains(target)
      if (!training.hidden) return training.contains(target) || target === sheetShade
      return !stage.contains(target) || !overFigure(x, y)
    },
  })
  publishNavigation()
}
initSheet()
$('openFamilies').onclick = () => showFamilies()
window.addEventListener('hashchange', openGearLink)
if (routeHash()) openGearLink()

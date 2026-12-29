// A modal on small screens, a persistent split view with a live model on desktop.
const sheetShade = $('sheetShade')
const pageHeader = document.querySelector('body > header')
let gestureStart = null
function updateModal(on) {
  sheetShade.hidden = !on
  stage.inert = on
  pageHeader.inert = on
  if (on) {
    training.setAttribute('role', 'dialog')
    training.setAttribute('aria-modal', 'true')
  } else {
    training.removeAttribute('role')
    training.removeAttribute('aria-modal')
  }
}
function updateSheetTitle() {
  if (!route) return
  const mobile = stacked.matches && route.kind === 'muscle'
  const thumb = $('headerCrop')
  thumb.hidden = !mobile
  if (!mobile) {
    thumb.replaceChildren()
    heading.textContent = routeTitle(route)
    return
  }
  const id = route.id
  const subtitle = [
    '',
    '胸部',
    '腹部',
    '侧腹',
    '肩部',
    '上臂前侧',
    '上臂后侧',
    '前臂',
    '大腿前侧',
    '大腿内侧',
    '小腿前侧',
    '上背',
    '背部',
    '下背',
    '臀部',
    '大腿后侧',
    '小腿后侧',
    '肩部',
    '臀部外侧',
  ][id]
  heading.innerHTML = names[id] + '<small>' + subtitle + '训练</small>'
  thumb.innerHTML = cropMarkup(id)
}
function initSheet() {
  // The background consumes the entire tap. Never pass it through to another muscle.
  sheetShade.addEventListener('click', () => {
    if (!training.hidden && !zoom.open) choose(0)
  })
  training.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || !stacked.matches || zoom.open) return
    const stops = [...training.querySelectorAll('button,input,select,a[href],summary,[tabindex]')].filter(
      (n) => n.tabIndex >= 0 && !n.disabled && n.getClientRects().length,
    )
    if (!stops.length) return
    const current = stops.indexOf(document.activeElement)
    if (current < 0 || (e.shiftKey ? current === 0 : current === stops.length - 1)) {
      e.preventDefault()
      stops[e.shiftKey ? stops.length - 1 : 0].focus()
    }
  })
  // A deliberate horizontal swipe on the list switches modes. Keep all
  // scrolling native and leave operating-system edge gestures alone.
  catalog.addEventListener(
    'touchstart',
    (e) => {
      const p = e.touches[0]
      gestureStart =
        stacked.matches &&
        route?.kind === 'muscle' &&
        e.touches.length === 1 &&
        p.clientX > 22 &&
        p.clientX < innerWidth - 22
          ? { x: p.clientX, y: p.clientY, top: catalog.scrollTop, start: performance.now(), route }
          : null
    },
    { passive: true },
  )
  catalog.addEventListener('touchcancel', () => {
    gestureStart = null
  })
  catalog.addEventListener(
    'touchend',
    (e) => {
      const s = gestureStart
      gestureStart = null
      if (
        !s ||
        s.route !== route ||
        e.touches.length ||
        performance.now() - s.start > 900 ||
        Math.abs(catalog.scrollTop - s.top) > 8
      )
        return
      const p = e.changedTouches[0],
        dx = p.clientX - s.x,
        dy = p.clientY - s.y
      if (Math.abs(dx) > Math.max(58, Math.abs(dy) * 1.7)) {
        if (e.cancelable) e.preventDefault()
        changeCategory(dx < 0)
      }
    },
    { passive: false },
  )
  stacked.addEventListener('change', () => {
    if (training.hidden) return
    updateSheetTitle()
    paintSheet()
    refreshCrops()
    if (stacked.matches && !training.contains(document.activeElement))
      $('closeTraining').focus({ preventScroll: true })
  })
  const vv = window.visualViewport
  if (vv) {
    const adjustViewport = () => {
      if (!stacked.matches || training.hidden || vv.scale > 1.05 || innerHeight - vv.height < 100) {
        training.style.removeProperty('--visible-screen')
        training.style.removeProperty('--keyboard-height')
        return
      }
      training.style.setProperty('--visible-screen', vv.height + 'px')
      training.style.setProperty(
        '--keyboard-height',
        Math.max(0, innerHeight - vv.height - vv.offsetTop) + 'px',
      )
    }
    vv.addEventListener('resize', adjustViewport)
    vv.addEventListener('scroll', adjustViewport)
  }
}

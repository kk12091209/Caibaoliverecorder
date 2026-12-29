import { createActor } from './cels'
import { pictures, smile } from './pictures'
const { exp, sin, cos, max, min, abs } = Math
const clamp = (x: number) => min(1, max(0, x))
const ease = (x: number) => {
  const y = clamp(x)
  return y * y * (3 - 2 * y)
}
const load = (url: string) => {
  const img = new Image()
  img.src = url
  return img.decode().then(() => img)
}
export type StudioGesture = 'watch' | 'tuft' | 'lens' | 'pause' | 'wake'
// A work page only decodes its own illustration. No camera, file or microphone access.
export function startStudio(stage: HTMLElement, initialPose?: number) {
  const compact = initialPose !== undefined
  const directed = stage.hasAttribute('data-gesture')
  let gestureAt = -Infinity
  let gesture = stage.dataset.gesture
  const canvas = stage.querySelector('canvas')!
  const button = compact ? stage : stage.querySelector<HTMLElement>('.mascot')!
  const box = stage.querySelector<HTMLElement>('.reticle')
  const scope = stage.closest<HTMLElement>(compact ? '#root' : '.page') ?? stage
  const images: HTMLImageElement[] = []
  let actor: ReturnType<typeof createActor> | undefined
  let location: DOMRect, art: DOMRect
  let lastReaction = -Infinity
  const resumed = !compact && stage.hasAttribute('data-resumed')
  const start = initialPose ?? Number(stage.dataset.pose ?? 2)
  const media = matchMedia('(prefers-reduced-motion: reduce)')
  const touch = matchMedia('(hover: none) and (pointer:coarse)')
  const aborter = new AbortController()
  const opts = { signal: aborter.signal, passive: true }
  let alive = true,
    visible = true,
    tid = 0,
    frame = 0,
    twinkle = 0,
    rest = 0,
    previous = 0
  let target = start,
    current = start,
    entered = -3000,
    shot = -2000,
    turn = -3000,
    focusAt = -2000
  let lastMove = -2000,
    linger = -2000,
    nextBlink = 4200,
    manual = false,
    blinking = false
  let fx = 0,
    fy = 0,
    lx = 0,
    ly = 0,
    gx = 0,
    gy = 0,
    hair = 0,
    retX = 0,
    retY = 0
  let px = 0,
    py = 0,
    inside = false,
    wide = true
  let shutter = 0,
    opacity = 0,
    first = true
  const t0 = performance.now()
  let initial = t0
  function drawSoon(ms = 840) {
    if (gesture === 'pause') return
    rest = max(rest, performance.now() + ms)
    if (!frame && alive && visible && !document.hidden && actor) frame = requestAnimationFrame(tick)
  }
  function snap(now: number) {
    focusAt = now
    shot = now + 180
    drawSoon(1600)
  }
  function choose(index: number, immediate = false) {
    if (!alive) return
    clearTimeout(tid)
    const now = performance.now()
    stage.dataset.active = String(index)
    if (index === target) {
      if (!immediate) return
      if (index !== 2) {
        turn = now
        drawSoon(1200)
      } else snap(now)
      return
    }
    const change = () => {
      if (!alive) return
      target = index
      entered = performance.now() - (immediate ? 100 : 0)
      if (index === 2) snap(entered + 50)
      drawSoon(1600)
    }
    if (immediate || media.matches) change()
    else tid = window.setTimeout(change, 112)
  }
  function home() {
    inside = false
    fx = 0
    fy = 0
    choose(2, true)
    snap(performance.now())
  }
  function poseAction() {
    const now = performance.now()
    if (target !== 2) choose(2, true)
    snap(now)
    manual = true
  }
  // On a portrait, follow the visitor but only act out the selected gesture.
  function perform() {
    if (!directed) return
    gesture = stage.dataset.gesture
    gestureAt = performance.now()
    if (gesture === 'pause') return stop()
    if (gesture === 'lens' && !media.matches) return poseAction()
    if (gesture !== 'watch') {
      manual = false
      shot = -2000
      focusAt = -2000
    }
    drawSoon(1650)
  }
  function resize() {
    location = stage.getBoundingClientRect()
    art = button.getBoundingClientRect()
    wide = location.width / location.height > 1.2
    actor?.resize()
    if (!inside) {
      retX = location.width * 0.642
      retY = location.height * 0.813
    }
    drawSoon()
  }
  function move(e: PointerEvent) {
    if (
      !visible ||
      !actor ||
      media.matches ||
      e.pointerType === 'touch' ||
      (e.target as Element).closest('dialog')
    )
      return
    const now = performance.now()
    const dx = e.clientX - location.x,
      dy = e.clientY - location.y
    if (inside && Math.hypot(dx - px, dy - py) < 0.8) return
    px = dx
    py = dy
    const eyeX = art.x + art.width * 0.39,
      eyeY = art.y + art.height * 0.54
    fx = Math.tanh((e.clientX - eyeX) / max(compact ? 270 : 50, art.width * 0.39))
    fy = Math.tanh((e.clientY - eyeY) / max(compact ? 240 : 50, art.height * 0.44))
    if (!inside) {
      retX = dx
      retY = dy
    }
    if (now - shot > 850) manual = false
    inside = true
    lastMove = now
    linger = now
    drawSoon(2000)
  }
  function leave() {
    if (!alive) return
    inside = false
    fx = 0
    fy = 0
    clearTimeout(tid)
    if (!compact && (target !== 2 || stage.dataset.active !== '2'))
      tid = window.setTimeout(() => {
        if (!inside) choose(2, true)
      }, 680)
    drawSoon(1200)
  }
  function tick(now: number) {
    frame = 0
    if (!alive || !visible || document.hidden || !actor) return
    const dt = min(0.053, max(0.001, (now - previous) / 1000))
    previous = now
    const seconds = (now - t0) / 1000
    const still = media.matches
    const since = now - entered
    if (current !== target && (since > 87 || still)) {
      current = target
      stage.dataset.pose = String(current)
      turn = now
      if (current !== 2) manual = false
    }
    if (
      !compact &&
      !still &&
      inside &&
      current === 2 &&
      target === 2 &&
      now - linger > 330 &&
      now - lastMove > 320 &&
      now - shot > 1100 &&
      lastMove > shot &&
      lastMove > focusAt &&
      now - lastMove < 600 &&
      py > location.height * 0.12
    ) {
      snap(now - 120)
      linger = now
    }
    let fade = now - shot
    if (manual && fade > 1020) manual = false
    const settling = inside && now - lastMove > 255 && now - lastMove < 1800
    const lock =
      current === 2 &&
      ((fade > -180 && fade < 740) ||
        (py > location.height * 0.12 && settling && now - lastMove < 690))
    if (!still && current === 2 && now - initial > nextBlink && !blinking) {
      blinking = true
    }
    if (blinking && now - initial > nextBlink + 123) {
      blinking = false
      nextBlink = now - initial + 3900 + Math.random() * 1800
    }
    const follow = (rate: number) => (still ? 1 : 1 - exp(-rate * dt))
    const elapsed = now - gestureAt
    const tuft = gesture === 'tuft' && elapsed < 1320 && !still
    const lift = tuft ? ease(elapsed / 125) * (1 - ease((elapsed - 760) / 460)) : 0
    const old = lx
    lx += (fx - lx) * follow(9)
    ly += ((tuft ? -1 : fy) - ly) * follow(9)
    gx += (fx - gx) * follow(29)
    gy += ((tuft ? -1 : fy) - gy) * follow(29)
    hair += (lx - hair) * follow(5)
    shutter += ((lock && !still ? 1 : 0) - shutter) * follow(lock ? 16 : 8)
    const jump = still
      ? 0
      : since < 100
        ? ease(since / 100)
        : exp(-(since - 100) / 85) * cos((since - 100) * 0.024)
    const smileNow = fade >= -6 && fade < 900 && (manual || now - lastMove > 140 || !inside)
    const high =
      still ||
      (!resumed && now - initial < 90) ||
      smileNow ||
      (gesture === 'wake' && elapsed < 1050)
    const blink = !still && !high && blinking
    const prop = still ? -1 : (now - turn) / 1020
    const bounce = still ? 0 : fade < 0 ? 0 : exp(-fade / 152) * sin(fade * 0.024)
    const bob = still ? 0 : 3.7 * sin(seconds * 1.64) + bounce * 14 - 4.1 * shutter
    const expose = still ? 0 : fade < 0 ? 0 : exp(-fade / 61)
    actor.paint({
      pose: current,
      curl: tuft ? lift * (0.29 + 0.18 * exp(-elapsed / 320) * sin(elapsed / 46)) : 0,
      lookX: still ? 0 : lx,
      lookY: still ? 0 : ly,
      tilt: still ? 0 : hair - lx + (old - lx) * 0.75,
      wait: bounce,
      locked: shutter,
      expose,
      jump,
      prop,
      time: still ? 0 : seconds,
      gazeX: still ? 0 : gx,
      gazeY: still ? 0 : gy,
      smiling: high,
      blink,
      bob,
    })
    if (first) {
      button.classList.add('ready')
      first = false
    }
    const anchor = !inside || touch.matches
    const targetX = anchor ? location.width * 0.642 : px
    const targetY = anchor ? location.height * 0.81 : py
    retX += (targetX - retX) * follow(18)
    retY += (targetY - retY) * follow(18)
    const show =
      !compact &&
      !still &&
      wide &&
      target === 2 &&
      current === 2 &&
      (anchor
        ? fade < 940 || now - initial < 1060
        : py >= location.height * 0.132 && now - lastMove < 1700)
    opacity += ((show ? 1 : 0) - opacity) * follow(show ? 18 : 11)
    const z = anchor ? 1 : 0.64 - 0.2 * shutter + 0.08 * bounce
    if (box) {
      box.style.transform =
        'translate3d(' +
        retX.toFixed(2) +
        'px,' +
        retY.toFixed(2) +
        'px,0) translate(-50%,-50%) scale(' +
        z.toFixed(3) +
        ')'
      box.style.opacity = opacity.toFixed(3)
    }
    const emotion =
      current === 2
        ? high
          ? 'wink'
          : blink
            ? 'blink'
            : 'watch'
        : current === 1
          ? 'cue'
          : current === 3
            ? 'puzzle'
            : current === 4
              ? 'lift'
              : 'catch'
    if (stage.dataset.expression !== emotion) stage.dataset.expression = emotion
    if (!still) {
      if (
        now < rest ||
        blinking ||
        abs(opacity - (show ? 1 : 0)) > 0.009 ||
        abs(lx - fx) + abs(ly - fy) > 0.01
      )
        frame = requestAnimationFrame(tick)
      else if (current === 2) {
        // On a resting page wake only for a blink.
        clearTimeout(twinkle)
        twinkle = window.setTimeout(
          () => drawSoon(290),
          max(30, initial + nextBlink - performance.now() + 12),
        )
      }
    }
  }
  function stop() {
    cancelAnimationFrame(frame)
    frame = 0
    clearTimeout(twinkle)
    previous = 0
  }
  function visibility() {
    if (document.hidden || !visible) stop()
    else drawSoon()
  }
  function preferences() {
    stop()
    shutter = 0
    blinking = false
    drawSoon(320)
  }
  function resume() {
    if (!alive) return
    initial = performance.now()
    if (compact) turn = initial + 20
    if (!directed && !resumed) shot = initial + 100
    resize()
    drawSoon(2340)
    // A resize clears the canvas. Repaint in this task so a restored cover
    // never shows an empty character between the cached still and live art.
    if (resumed && frame) {
      cancelAnimationFrame(frame)
      tick(initial)
    }
  }
  const observer = new ResizeObserver(resize)
  observer.observe(stage)
  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    visibility()
  })
  intersection.observe(stage)
  scope.addEventListener('pointermove', move, opts)
  stage.querySelector('header')?.addEventListener(
    'pointerenter',
    (e) => {
      if (e.pointerType !== 'touch' && target !== 2) choose(2)
    },
    opts,
  )
  scope.addEventListener(
    'pointerleave',
    (event) => {
      // Lifting a finger also emits pointerleave. Keep the chosen preview on touch.
      if (event.pointerType !== 'touch') leave()
    },
    opts,
  )
  window.addEventListener('resize', resize, opts)
  window.addEventListener('scroll', resize, opts)
  document.addEventListener('visibilitychange', visibility, opts)
  media.addEventListener('change', preferences, opts)
  resize()
  // React to a newly entered control only, never to movement between its children.
  function reactTo(e: PointerEvent | FocusEvent) {
    if (!visible || !actor || media.matches || !(e.target instanceof Element)) return
    if ('pointerType' in e && e.pointerType === 'touch' && e.type !== 'pointerdown') return
    const node = e.target.closest<HTMLElement>(
      'a, button:enabled, input:enabled, textarea, summary, [data-response]',
    )
    if (
      !node ||
      node.closest('dialog') ||
      (e.relatedTarget instanceof Node && node.contains(e.relatedTarget))
    )
      return
    const now = performance.now()
    if (now - lastReaction < 145) return
    lastReaction = now
    if (e.type === 'focusin') {
      const rect = node.getBoundingClientRect()
      fx = Math.tanh((rect.x + rect.width / 2 - art.x - art.width / 2) / art.width)
      fy = Math.tanh((rect.y + rect.height / 2 - art.y - art.height / 2) / art.height)
    }
    if (current === 2) {
      snap(now)
      manual = true
    } else {
      turn = now
      drawSoon(1170)
    }
  }
  if (compact && !directed) {
    scope.addEventListener('pointerover', reactTo, opts)
    scope.addEventListener('focusin', reactTo, opts)
    scope.addEventListener(
      'pointerdown',
      (e) => {
        if (e.pointerType === 'touch') reactTo(e)
      },
      opts,
    )
    stage.addEventListener('pointerenter', reactTo, opts)
  }
  const needed = compact ? [start] : [0, 1, 2, 4]
  Promise.all([
    needed.includes(2) ? load(smile) : undefined,
    ...needed.map(async (i) => {
      images[i] = await load(pictures[i])
    }),
  ])
    .then(([grin]) => {
      if (!alive) return
      actor = createActor(canvas, images, compact, grin)
      resume()
    })
    .catch(() => {
      if (alive) button.classList.add('static')
    })
  return {
    choose,
    home,
    poseAction,
    perform,
    destroy() {
      alive = false
      aborter.abort()
      stop()
      clearTimeout(tid)
      observer.disconnect()
      intersection.disconnect()
    },
  }
}

const reduce = matchMedia('(prefers-reduced-motion: reduce)')
const pages = new Map<string, { body: HTMLElement; offset: number; width: number }>()

export function previousPage(id: string) {
  return pages.get(id)
}
export function discardPages() {
  pages.clear()
}

export function homeStill(id: string) {
  // "回到工具箱" creates a fresh entry. Reuse the last public cover there too.
  const stage =
    pages.get(id)?.body.querySelector<HTMLElement>('[data-home-stage]') ??
    Array.from(pages.values())
      .reverse()
      .find((p) => p.body.querySelector('[data-home-stage]'))
      ?.body.querySelector<HTMLElement>('[data-home-stage]')
  const canvas = stage?.querySelector<HTMLCanvasElement>('[data-home-portrait].ready canvas')
  if (!stage || !canvas) return
  return { pose: Number(stage.dataset.pose ?? 2), canvas }
}

// Only public pages can be underlays. Never clone a draft, private result,
// source dialog or a live iframe; the inert previews never run React effects.
export function rememberPage(id: string, path: string) {
  const root = document.getElementById('root')
  if (!root || path.startsWith('/tools/') || reduce.matches) return
  const copy = root.cloneNode(true) as HTMLElement
  // A quick tap can leave the paper one frame ahead of the canvas.
  const stage = copy.querySelector<HTMLElement>('[data-home-stage]')
  if (stage) stage.dataset.active = stage.dataset.pose ?? '2'
  copy.removeAttribute('id')
  copy.inert = true
  copy.className = 'cb-page-copy'
  const originals = root.querySelectorAll('canvas')
  copy.querySelectorAll('canvas').forEach((item, i) => {
    const source = originals[i]
    if (!source.width || !source.height) return
    const ratio = Math.min(1, 640 / source.width)
    item.width = Math.round(source.width * ratio)
    item.height = Math.round(source.height * ratio)
    item.getContext('2d')?.drawImage(source, 0, 0, item.width, item.height)
  })
  copy
    .querySelectorAll('dialog,iframe,video,audio,script,[data-skip-snapshot]')
    .forEach((el) => el.remove())
  copy.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'))
  copy.querySelectorAll('input,textarea').forEach((n) => n.remove())
  pages.set(id, { body: copy, offset: scrollY, width: innerWidth })
  if (pages.size > 3) pages.delete(pages.keys().next().value!)
}
export function forgetPage(id: string) {
  pages.delete(id)
}

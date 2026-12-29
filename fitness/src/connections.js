// Direct training, supporting work and aerobic activity have separate entry points.
// A second piece of required equipment does not turn one lesson into two.
const cardioFor = (id) => Object.keys(library.cardioAreas).filter((k) => library.cardioAreas[k].includes(id))
const assistsFor = (id, body) =>
  Object.keys(assistantMuscles).filter(
    (k) =>
      assistantMuscles[k].includes(id) && freeKeys.includes(k) === body && !library.additional[id]?.includes(k),
  )
function involvedList(id, body) {
  const roles = [[assistsFor(id, body), '辅助参与', '目标部位以橙色标出，辅助部位用浅黄色标出。']]
  if (!body)
    roles.unshift([cardioFor(id), '相关有氧', '这些有氧动作也会用到' + names[id] + '，单独列出供你参考。'])
  return roles
    .filter(([keys]) => keys.length)
    .map(([keys, label, hint]) => {
      const rows = keys
        .map((k) => {
          const m = machineOf(k)
          const subtitle = primary[k] ? '侧重' + targetTitle(k) : machines[m].name
          return (
            '<button type="button" data-involved="' +
            k +
            '"><span>' +
            lessons[k].title +
            '</span><small>' +
            subtitle +
            '</small>' +
            svgIcon('right') +
            '</button>'
          )
        })
        .join('')
      return (
        '<details class="involved" data-inset="' +
        label +
        '"><summary>' +
        label +
        '<small>' +
        keys.length +
        ' 个动作</small>' +
        svgIcon('right') +
        '</summary><p>' +
        hint +
        '</p>' +
        rows +
        '</details>'
      )
    })
    .join('')
}
function pairedGear(key, m) {
  const link = library.combinations[key]?.find((other) => other !== m)
  if (!link) return ''
  return (
    '<button type="button" class="paired-gear" data-photo="' +
    link +
    '" aria-label="查看搭配器材' +
    machines[link].name +
    '的图片">' +
    '<span>搭配器材</span>' +
    machinePicture(link) +
    '<b>' +
    machines[link].name +
    '</b>' +
    svgIcon('view') +
    '</button>'
  )
}
function movementLibrary(filter, m) {
  const pool = m ? machines[m].keys : freeKeys
  const title = m ? machines[m].name + '动作' : '徒手动作'
  const allowed = library.filters[filter]
  const ids = Object.keys(locationTips)
    .map(Number)
    .filter((id) => !allowed.length || allowed.includes(id))
  const total = pool.filter((k) => ids.includes(primary[k])).length
  return (
    '<div class="floor-header"><h2 tabindex="-1">' +
    title +
    '</h2><span>' +
    total +
    ' 个动作</span>' +
    (m ? '' : '<button type="button" data-library="all">按动作找' + svgIcon('right') + '</button>') +
    '</div>' +
    ids
      .map((id) => {
        const keys = pool.filter((k) => primary[k] === id)
        if (!keys.length) return ''
        return (
          '<section class="floor-block"><h3 class="section-title">' +
          names[id] +
          '</h3>' +
          exerciseChoices(keys, true, true) +
          '</section>'
        )
      })
      .join('')
  )
}
// Keep longer collections cheap on mobile. Only create SVG nodes
// near the visible part of the panel. Short, per-muscle lists render immediately.
let sampleObserver
function observeSamples() {
  sampleObserver?.disconnect()
  const nodes = catalog.querySelectorAll('[data-preview]')
  if (!nodes.length) return
  const paint = (node) => {
    node.innerHTML = previewDiagram(node.dataset.preview)
  }
  if (!window.IntersectionObserver) {
    nodes.forEach(paint)
    return
  }
  sampleObserver = new IntersectionObserver(
    (entries, observer) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !target.isConnected) continue
        paint(target)
        observer.unobserve(target)
      }
    },
    { root: catalog, rootMargin: lean ? '130px' : '350px' },
  )
  for (const node of nodes) sampleObserver.observe(node)
}
function enterFloor(source) {
  const filter = route?.kind === 'guide' && route.filter !== '有氧' ? route.filter : '全部'
  jump({ kind: 'floor', filter, expanded: true }, source)
}

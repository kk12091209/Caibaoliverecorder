// Families cut across muscle boundaries. Keys point at existing lessons so a
// new route never forks a tutorial or its Bilibili link.
const familyTitles = Object.keys(library.families)
const familyLevels = ['基础', '进阶', '挑战']
const familyExamples = [
  'push',
  'airsquat',
  'revlunge',
  'floorcrunch',
  'plank',
  'sideplank',
  'bridge',
  'sideleg',
  'calfraise',
  'birddog',
  'selfcurl',
  'climber',
  'bench',
  'dbcurl',
  'lowrow',
  'rdl',
]
const familyByZone = {
  1: 0,
  2: 3,
  3: 5,
  4: 10,
  5: 10,
  6: 0,
  7: 10,
  8: 1,
  9: 7,
  10: 8,
  11: 9,
  12: 9,
  13: 9,
  14: 6,
  15: 6,
  16: 8,
  17: 10,
  18: 7,
}
function familyKeys(i) {
  return library.families[familyTitles[i]].flat()
}
function familyLink(i) {
  const name = familyTitles[i]
  if (!name) return ''
  return (
    '<button class="family-link" type="button" data-family="' +
    i +
    '"><b>' +
    name +
    '变式</b><span>查看全部 ' +
    familyKeys(i).length +
    ' 种' +
    svgIcon('right') +
    '</span></button>'
  )
}
const exerciseGear = {}
for (const [m, station] of Object.entries(machines)) {
  for (const k of station.keys) (exerciseGear[k] ??= []).push(m)
}
function familyRow(k) {
  const gear = machineOf(k)
  const equip = gear ? machines[gear].name : '徒手'
  return (
    '<button class="family-move" type="button" data-exercise="' +
    k +
    '"><span class="visual" data-preview="' +
    k +
    '"></span><span class="family-copy"><b>' +
    lessons[k].title +
    '</b><span>' +
    (targetTitle(k) || '有氧') +
    ' · ' +
    equip +
    '</span><small>' +
    lessons[k].hint +
    '</small></span>' +
    svgIcon('right') +
    '</button>'
  )
}
function familyGallery(query = '') {
  const term = foldTerm(query)
  if (term) {
    const family = familyForTerm(term)
    const variants = family >= 0 ? familyKeys(family) : []
    const hits = Object.keys(lessons).filter(
      (k) =>
        actionTerms[k].some((v) => v.includes(term)) ||
        (exerciseGear[k] || []).some((m) => foldTerm(machines[m].name).includes(term)),
    )
    const matched = [...new Set([...variants, ...hits])]
    if (!matched.length)
      return '<div class="none-found"><b>没有找到匹配的动作</b><p>试试「俯卧撑」「深蹲」或「哑铃」</p><button type="button" id="clearGuide">查看动作库</button></div>'
    return (
      familyLink(family) +
      '<div class="family-intro" role="status">找到 ' +
      matched.length +
      ' 个动作</div>' +
      matched.map(familyRow).join('')
    )
  }
  return (
    (trail.length ? '<h2 tabindex="-1" class="family-heading">动作库</h2>' : '') +
    '<p class="family-intro">选一个动作，比较不同练法的难度、部位和器材。</p><div class="family-gallery">' +
    familyTitles
      .map((name, i) => {
        const count = familyKeys(i).length
        return (
          '<button type="button" data-family="' +
          i +
          '"><span class="visual" data-preview="' +
          familyExamples[i] +
          '"></span><span class="caption"><b>' +
          name +
          '</b>' +
          svgIcon('right') +
          '</span><span class="clue">' +
          count +
          ' 种练法</span></button>'
        )
      })
      .join('') +
    '</div>'
  )
}
function familyPage(r) {
  const title = familyTitles[r.family],
    group = library.families[title],
    keys = group.flat()
  const mode = r.scope || '全部'
  const fits = (k) => mode === '全部' || freeKeys.includes(k) === (mode === '徒手')
  const count = keys.filter(fits).length
  const controls = ['全部', '徒手', '需器材'].filter(
    (t) => t === '全部' || keys.some((k) => freeKeys.includes(k) === (t === '徒手')),
  )
  const switcher =
    controls.length > 2
      ? '<div class="family-scope" role="group" aria-label="按器材筛选">' +
        controls
          .map(
            (t) =>
              '<button type="button" data-scope="' +
              t +
              '" aria-pressed="' +
              (t === mode) +
              '">' +
              t +
              '</button>',
          )
          .join('') +
        '</div>'
      : ''
  return (
    '<div class="family-bar"><h2 tabindex="-1">' +
    title +
    '</h2><span>' +
    count +
    ' 种练法</span>' +
    switcher +
    '</div>' +
    group
      .map((set, j) => {
        const hits = set.filter(fits)
        if (!hits.length) return ''
        return (
          '<section class="level-group"><h3 class="section-title">' +
          familyLevels[j] +
          '<small>' +
          hits.length +
          '</small></h3>' +
          hits.map(familyRow).join('') +
          '</section>'
        )
      })
      .join('') +
    '<p class="ai-note">难度为相对分组，可根据自身情况选择。</p>'
  )
}
function showFamilies(source) {
  if (route && source?.closest('#training')) jump({ kind: 'families', expanded: true }, source)
  else openRoot({ kind: 'families', expanded: true }, source || $('openFamilies'))
}
function visitFamily(i, source) {
  jump({ kind: 'family', family: i, expanded: true }, source)
}
function familyForTerm(term) {
  return familyTitles.findIndex((name) => foldTerm(name) === term)
}
function familyBacklink(k) {
  const index = familyTitles.findIndex((_, i) => familyKeys(i).includes(k))
  if (index < 0 || trail.some((x) => x.kind === 'family')) return ''
  return familyLink(index)
}
function machineModeButtons(m, k) {
  if (hipModes[k]) return hipSelector(k)
  const modes = machines[m]?.modes
  if (!modes || !(k in modes)) return ''
  return (
    '<div class="hip-directions device-modes" role="group" aria-label="训练模式">' +
    Object.entries(modes)
      .map(
        ([id, label]) =>
          '<button type="button" data-mode="' +
          id +
          '" aria-pressed="' +
          (id === k) +
          '">' +
          label +
          '</button>',
      )
      .join('') +
    '</div>'
  )
}

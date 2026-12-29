// Search over local display names, common gym nicknames and movement names.
// A station name opens that whole station. A unique action match can open its lesson directly.
const guideSearch = $('guideSearch')
const variantChars = {
  鑽: '钻',
  擊: '击',
  牆: '墙',
  負: '负',
  離: '离',
  難: '难',
  頓: '顿',
  繫: '系',
  髖: '髋',
  錘: '锤',
  鎚: '锤',
  護: '护',
  換: '换',
  斂: '敛',
  鐶: '环',
  蓋: '盖',
  測: '测',
  儀: '仪',
  間: '间',
  獨: '独',
  夥: '伙',
  聯: '联',
  勢: '势',
  緊: '紧',
  態: '态',
  與: '与',
  線: '线',
  務: '务',
  簡: '简',
  無: '无',
  滾: '滚',
  導: '导',
  槳: '桨',
  鋼: '钢',
  戰: '战',
  託: '托',
  騎: '骑',
  勁: '劲',
  藥: '药',
  閘: '闸',
  環: '环',
  齊: '齐',
  盪: '荡',
  壘: '垒',
  餅: '饼',
  軍: '军',
  橫: '横',
  風: '风',
  盤: '盘',
  擴: '扩',
  軀: '躯',
  幹: '干',
  鐵: '铁',
  後: '后',
  蹺: '跷',
  長: '长',
  針: '针',
  銷: '销',
  剛: '刚',
  車: '车',
  內: '内',
  機: '机',
  鈴: '铃',
  寬: '宽',
  輕: '轻',
  繞: '绕',
  墊: '垫',
  頸: '颈',
  處: '处',
  腳: '脚',
  夾: '夹',
  單: '单',
  啞: '哑',
  槓: '杠',
  繩: '绳',
  訓: '训',
  練: '练',
  頭: '头',
  臥: '卧',
  懸: '悬',
  掛: '挂',
  開: '开',
  彎: '弯',
  舉: '举',
  體: '体',
  側: '侧',
  闊: '阔',
  劃: '划',
  龍: '龙',
  門: '门',
  輪: '轮',
  帶: '带',
  彈: '弹',
  啟: '启',
  雙: '双',
  捲: '卷',
  輔: '辅',
  撐: '撑',
  壺: '壶',
  動: '动',
  飛: '飞',
  鳥: '鸟',
  轉: '转',
  設: '设',
  備: '备',
  壓: '压',
  軸: '轴',
  樓: '楼',
  橢: '椭',
  圓: '圆',
  強: '强',
  撥: '拨',
  擺: '摆',
  氣: '气',
  階: '阶',
  撲: '扑',
}
const foldTerm = (text) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}]/gu, '')
    .replace(/./gu, (c) => variantChars[c] || c)
    .replace(/伏地挺身|pushups?/g, '俯卧撑')
const searchFields = (...fields) => fields.filter(Boolean).map(foldTerm)
const actionTerms = Object.fromEntries(
  Object.entries(lessons).map(([k, item]) => [
    k,
    searchFields(
      item.title,
      item.name,
      ...(freeKeys.includes(k) ? ['徒手', '无需器械', '无器械', '自重'] : []),
      names[primary[k]],
      locationTips[primary[k]]?.[0],
      ...(library.aliases[k] || []),
      ...Object.keys(library.additional)
        .filter((i) => library.additional[i].includes(k))
        .map((i) => names[i]),
    ),
  ]),
)
const stationTerms = Object.fromEntries(
  Object.entries(machines).map(([m, item]) => [
    m,
    searchFields(
      item.name,
      item.summary,
      Object.keys(library.types).find((t) => library.types[t].includes(m)),
      ...(item.aliases || []),
    ),
  ]),
)
function guideResults(r) {
  const term = foldTerm(r.query || '')
  if (!term) return machineList(0, r.filter, null, r.gearType)
  const matches = (fields) => fields.some((field) => field.includes(term))
  const equipment = [],
    byAction = [],
    actionHits = {}
  for (const [m, item] of Object.entries(machines)) {
    if (matches(stationTerms[m])) {
      equipment.push(m)
      continue
    }
    const hits = item.keys.filter((k) => matches(actionTerms[k]))
    if (!hits.length) continue
    byAction.push(m)
    if (hits.length === 1) actionHits[m] = hits[0]
  }
  equipment.push(...byAction)
  // A shared exercise has one result when searching for the movement by name.
  const seenKeys = new Set()
  const results = equipment.filter((m) => {
    const k = actionHits[m]
    if (!k) return true
    if (seenKeys.has(k)) return false
    if (equipment.includes(machineOf(k)) && m !== machineOf(k) && actionHits[machineOf(k)] === k) return false
    seenKeys.add(k)
    return true
  })
  const body = freeKeys.filter((key) => matches(actionTerms[key]))
  const variant = familyForTerm(term)
  if (!body.length && !equipment.length && variant < 0)
    return '<div class="none-found"><b>没有找到匹配的器械或动作</b><p>试试「夹腿」「登山跑」或「腹直肌」</p><button id="clearGuide" type="button">查看全部器械</button></div>'
  return (
    '<div class="search-results">' +
    familyLink(variant) +
    (body.length
      ? '<p class="intro">无需器械 · ' +
        body.length +
        ' 个动作</p>' +
        exerciseChoices(body, true, body.length > 9)
      : '') +
    (equipment.length ? machineList(0, '全部', results, '', actionHits) : '') +
    '</div>'
  )
}
function updateQuery(value) {
  if (!['guide', 'families'].includes(route?.kind) || (value === route.query && guideSearch.value === value))
    return
  route = { kind: route.kind, filter: '全部', query: value }
  configureChooser(route)
  catalog.innerHTML = route.kind === 'families' ? familyGallery(value) : guideResults(route)
  observeSamples()
  catalog.scrollTop = 0
}
guideSearch.addEventListener('input', (e) => {
  if (!e.isComposing) updateQuery(guideSearch.value)
})
guideSearch.addEventListener('compositionend', () => {
  if (guideSearch.value !== route?.query) updateQuery(guideSearch.value)
})
guideSearch.addEventListener('keydown', (e) => {
  if (e.isComposing) {
    e.stopPropagation()
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    const hits = catalog.querySelectorAll('[data-exercise],[data-machine]')
    if (hits.length === 1) hits[0].click()
    else guideSearch.blur()
  }
})

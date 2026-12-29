// Movement is the link between an apparatus and a training target. Secondary
// muscles never create a misleading extra route through the atlas.
const { machines, freeKeys, primary, secondary: assistantMuscles } = library
const regions = new Set(Object.values(primary).filter(Boolean))
const regionsOf = (machine) => [...new Set(machines[machine].keys.map((k) => primary[k]))]
// Each lesson has a stable default station. A user who came from a paired
// station stays on that station, with the other piece shown as a companion.
const defaultStation = Object.fromEntries(
  Object.entries(machines).flatMap(([m, item]) =>
    item.keys.filter((k) => !item.alternatives?.[k]).map((k) => [k, library.combinations[k]?.[0] || m]),
  ),
)
const machineOf = (key, from) => (machines[from]?.keys.includes(key) ? from : defaultStation[key])
const actionsFor = (m, id) => machines[m].keys.filter((k) => primary[k] === id)
// Order is a display preference, never an allowlist. New matches always
// appear even when a preferred order was written before the new lesson.
function matchingMachines(id) {
  const pinned = library.priority[id] || []
  const other = Object.keys(machines).filter((m) => !pinned.includes(m) && (!id || regionsOf(m).includes(id)))
  return pinned.concat(other)
}
const freeFor = (id) => freeKeys.filter((k) => primary[k] === id || library.additional[id]?.includes(k))
const locationTips = {
  1: ['胸部', '推胸和夹胸都能用到胸大肌，动作的区别可以看手肘的轨迹。'],
  2: ['腹部正面', '空中自行车让头背贴地，交替蹬腿。自行车卷腹还要转动上身。'],
  3: ['腰腹两侧', '可以侧屈身体，也可以抵抗侧向拉力，让躯干保持稳定。'],
  4: ['肩膀外侧', '侧平举、推举和反向飞鸟会分别侧重不同的肌束。'],
  5: ['上臂前侧', '稳住上臂，弯曲手肘，把重量带向肩前。'],
  6: ['上臂后侧', '下压和颈后臂屈伸的方向不同，都靠伸肘发力。'],
  7: ['手肘到手腕之间', '握力器和悬垂练抓握，腕弯举练屈伸，反向弯举会用到前臂拇指侧。'],
  8: ['大腿前侧', '伸直膝盖时发力。腿屈伸主要动膝盖，腿举和深蹲还会动髋部。'],
  9: ['大腿内侧', '把腿向身体中线靠拢。用器械时垫子应抵住大腿内侧。'],
  10: ['小腿前侧', '脚跟留在地面，脚尖往小腿方向抬。注意和踮脚提踵的区别。'],
  11: ['颈后和上背', '耸肩侧重上部，俯卧 Y 字上举侧重下部。'],
  12: ['背部两侧', '下拉和划船的方向不同，都需要让上臂向躯干靠近。'],
  13: ['脊柱两侧', '在背伸和鸟狗式中帮助稳定躯干。保持背部自然，避免过度后仰。'],
  14: ['臀部后侧', '臀桥在地面完成，杠铃臀推用凳子支撑上背。两者都靠伸髋抬起骨盆。'],
  15: ['大腿后侧', '腿弯举时弯曲膝盖，罗马尼亚硬拉时髋部向后移动。'],
  16: ['小腿后侧', '前脚掌着地，抬高脚跟后缓慢落下。可以先扶墙练习。'],
  18: ['臀部上外侧', '把腿向外打开。使用外展机时，腿垫抵住大腿外侧。'],
  17: ['肩关节周围', '可选弹力带、哑铃或龙门架。保持上臂贴近体侧，先从轻阻力开始。'],
}
const rearDelt = new Set(['reverse', 'dbrear', 'bbrear', 'cface', 'crear', 'bandpull'])
const frontDelt = new Set([
  'ohp',
  'shoulderpress',
  'plateshoulder',
  'landmine',
  'plateweight',
  'dbfront',
  'dbshoulder',
  'bbseated',
  'cfront',
  'smithohp',
  'kbpress',
])
const bodyTips = {
  2: '先选择躺姿或支撑。空中自行车的头背贴地，自行车卷腹还要转动上身。',
  4: '屈体俯卧撑用双手撑地，臀部抬高。先在能控制的范围内练习。',
  5: '用另一只手提供阻力，练习主动屈肘。可随时减小手上的压力。',
  6: '先试靠墙臂屈伸。想增加负荷，可以选择地面窄距俯卧撑。',
  7: '不用握力器也可以用另一只手提供阻力，练习屈腕。',
  11: '俯卧时把手臂抬成 Y 形或 T 形，两种方向的侧重不同。',
  12: '俯卧下拉练习控制肩胛和上臂。没有外部负重，适合先熟悉动作。',
  14: '可以仰卧做臀桥，也可以跪撑后踢。选择适合自己的支撑方式。',
  15: '可以仰卧用脚跟支撑，也可以站姿练习屈髋。',
  17: '用另一只手提供阻力。肘部贴近体侧，轻轻向外发力并保持姿势。',
  18: '可选侧卧或四点跪姿。抬腿时保持骨盆稳定。',
}
const motionViews = {
  腹侧仰视: ['crossclimb'],
  背面示意: ['dbrear'],
  斜后方示意: ['firehydrant', 'pronet'],
  正面示意: [
    'diamond',
    'tapush',
    'archerpush',
    'clappush',
    'wallslide',
    'sidedip',
    'sidethread',
    'sumofree',
    'narrowleg',
    'sidelunge',
    'curtsy',
    'wallabduct',
    'abstand',
    'dbshoulder',
    'dbconcentration',
    'dbtwist',
    'bbseated',
    'bbrear',
    'selfer',
    'kneeside',
    'smithohp',
    'smithshrug',
    'kbpress',
    'kbcarry',
    'bandtri',
    'chinup',
    'clowfly',
    'chighfly',
    'cwood',
    'cside',
    'lateral',
    'dblateral',
    'ohp',
    'platepull',
    'plateshoulder',
    'shrugger',
    'multiout',
    'multiin',
    'medicine',
    'hipadduct',
    'hipabduct',
    'cableabduct',
    'bandwalk',
    'sideleg',
    'clamshell',
    'assistpull',
    'lateralpress',
    'sideadduct',
    'sideplank',
    'shrug',
    'bandcurl',
    'sidebend',
    'shoulderpress',
    'bbshrug',
    'pullup',
    'hang',
    'cableadduct',
  ],
  斜侧面示意: ['tpush', 'dbfront', 'dbinclinecurl', 'dbbentrow', 'dbcarry', 'bandbridge', 'hangingknee'],
  俯视示意: [
    'staggerpush',
    'spiderpush',
    'onepush',
    'pronew',
    'snowangel',
    'crosscrunch',
    'kneeroll',
    'tapplank',
    'plankjack',
    'floorlat',
    'narrowpush',
    'bandpull',
    'cface',
    'crear',
    'cinternal',
    'rotary',
    'pecdeck',
    'bicycle',
    'fly',
    'cable',
    'wide',
    'reverse',
    'cablepress',
    'row',
    'pallof',
    'heeltap',
    'cableer',
    'bandpress',
    'bander',
  ],
  脚端视角: ['dbfloor', 'dbsqueeze', 'dbpress', 'dbfly'],
  斜俯视示意: ['frogbridge', 'kneeabduct', 'proney'],
  侧前方示意: ['dber'],
  斜前方示意: [
    'twistfloor',
    'trapbar',
    'plateweight',
    'adjustable',
    'roller',
    'hammer',
    'pulldown',
    'ezcurl',
    'ezreverse',
    'ropehammer',
    'cableshrug',
  ],
}
const movementView = (key) => Object.keys(motionViews).find((v) => motionViews[v].includes(key)) || '侧面示意'
function regionIntro(id, body = false) {
  const [name, text] = locationTips[id]
  return (
    '<div class="region-intro"><div class="crop">' +
    cropMarkup(id) +
    '</div><div><b>' +
    name +
    '</b><p>' +
    ((body && bodyTips[id]) || text) +
    '</p></div></div>'
  )
}
function muscleContent(id, body) {
  const keys = freeFor(id)
  if (body) {
    const top = id === 1 ? '' : regionIntro(id, true)
    return (
      familyLink(familyByZone[id]) + top + exerciseChoices(keys, true, keys.length > 8) + involvedList(id, true)
    )
  }
  return machineList(id) + involvedList(id, false)
}
const targetTitle = (key) =>
  rearDelt.has(key)
    ? '三角肌后束'
    : frontDelt.has(key)
      ? '三角肌前束'
      : {
          scapglide: '前锯肌 · 胸侧示意',
          multiflex: '髋屈肌群',
          elbowpress: '斜方肌中部',
          reverse: '三角肌后束',
          shrug: '斜方肌上部',
          cableshrug: '斜方肌上部',
          bbshrug: '斜方肌上部',
          shoulderpress: '三角肌前束',
          proney: '斜方肌下部',
          lateral: '三角肌中束',
          dblateral: '三角肌中束',
          lateralpress: '三角肌中束',
          ohp: '三角肌前束',
          bbincline: '胸大肌 · 偏上胸',
          incline: '胸大肌 · 偏上胸',
          adjustable: '胸大肌 · 偏上胸',
          plateshoulder: '三角肌前束',
          landmine: '三角肌前束',
          plateweight: '三角肌前束',
          shrugger: '斜方肌上部',
          smithshrug: '斜方肌上部',
          pronet: '斜方肌中部',
          clowfly: '胸大肌 · 偏上胸',
        }[key] || names[primary[key]]
function partCrop(key, assist = []) {
  return cropMarkup(
    primary[key],
    rearDelt.has(key) ? 'rear' : frontDelt.has(key) ? 'frontShoulder' : '',
    assist,
  )
}
function focusStrip(key) {
  if (primary[key] === 0)
    return (
      '<div class="cardio-key"><b>有氧训练</b><span>参与部位 · ' +
      library.cardioAreas[key].map((i) => names[i]).join('、') +
      '</span></div>'
    )
  const assist = assistantMuscles[key] || []
  const secondary = assist
    .map((i) =>
      i === 4
        ? ['pronet', 'pronew', 'snowangel', 'elbowpress'].includes(key)
          ? '三角肌后束'
          : '三角肌前束'
        : names[i],
    )
    .join('、')
  const label = ['kneeroll', 'wallslide', 'multiflex', 'sumofree', 'sidelunge'].includes(key)
    ? '参与'
    : [
          'legup',
          'flutter',
          'highplank',
          'kneeplank',
          'tapplank',
          'plankup',
          'plankjack',
          'bearhold',
          'slowdog',
          'hollow',
          'kneeside',
          'wallsit',
          'superalt',
          'kbcarry',
          'bbroll',
          'bosu',
          'deadbug',
          'airbike',
          'plank',
          'climber',
          'abwheel',
          'backextend',
          'birddog',
          'goodmorning',
        ].includes(key)
      ? '稳定'
      : ['ezreverse', 'ropehammer', 'bbreverse', 'chinup'].includes(key)
        ? '侧重'
        : '主练'
  const role = ['backextend', 'goodmorning'].includes(key)
    ? '伸髋'
    : ['ezreverse', 'ropehammer', 'bbreverse', 'chinup'].includes(key)
      ? '参与'
      : '辅助'
  const detail =
    key === 'multiflex'
      ? '<span class="assist">大腿前侧 · 股直肌参与</span>'
      : secondary
        ? '<span class="assist"><i></i>' + role + '　' + secondary + '</span>'
        : '<span class="assist">' + locationTips[primary[key]][0] + '</span>'
  return (
    '<div class="focus-strip"><div class="crop">' +
    partCrop(key, assist) +
    '</div><div class="key-parts"><strong><i></i>' +
    label +
    '　' +
    targetTitle(key) +
    '</strong>' +
    detail +
    '</div></div>'
  )
}
function machinePicture(m, full = false, lazy = false) {
  return (
    '<img ' +
    (lazy ? 'loading="lazy" ' : '') +
    'src="' +
    machinePictures[m][full ? 'full' : 'small'] +
    '" alt="" decoding="async">'
  )
}
function inspectButton(m) {
  return (
    '<button id="inspectPhoto" data-photo="' +
    m +
    '" type="button" aria-label="放大' +
    machines[m].name +
    '示意图">' +
    machinePicture(m) +
    '<span>' +
    svgIcon('view') +
    '放大</span></button>'
  )
}
function oneExercise(m, key) {
  const title = machines[m].name
  const info = lessons[key]
  return (
    '<button type="button" class="machine-row featured" data-machine="' +
    m +
    '">' +
    '<span class="feature-visual"><span class="apparatus">' +
    machinePicture(m) +
    '</span><span class="motion-sample" data-sample="' +
    key +
    '">' +
    previewDiagram(key) +
    '</span></span><span class="caption"><b>' +
    (info.title.startsWith(title) ? info.title : title + ' · ' + info.title) +
    '</b>' +
    svgIcon('right') +
    '</span><span class="clue">' +
    info.hint +
    '</span></button>'
  )
}
// A filter changes the caption too. A user looking for arm equipment
// should see which part of the arm a multi-purpose station covers.
function matchingParts(item, allowed) {
  if (!allowed.length || item.cardio) return item.summary
  const targets = allowed.filter((t) => item.keys.some((key) => primary[key] === t))
  if (targets.length === 1) return names[targets[0]].replace('大腿内收肌群', '大腿内侧')
  const short = [
    '',
    '胸部',
    '腹肌',
    '侧腹',
    '肩部',
    '二头',
    '三头',
    '前臂',
    '大腿前侧',
    '大腿内侧',
    '胫骨前肌',
    '斜方肌',
    '背阔肌',
    '下背',
    '臀部',
    '大腿后侧',
    '小腿',
    '肩袖',
    '臀外侧',
  ]
  return targets.map((i) => short[i]).join('、')
}
function gearTypeChooser(available, current, count, allowed) {
  const freeCount =
    !allowed.length || allowed.includes(0)
      ? freeKeys.length
      : freeKeys.filter((k) => allowed.includes(primary[k])).length
  const options = Object.entries(library.types)
    .map(([type, keys]) => {
      const n = available.filter((m) => keys.includes(m)).length
      if (!n) return ''
      return (
        '<option value="' +
        type +
        '" ' +
        (type === current ? 'selected' : '') +
        '>' +
        type +
        ' · ' +
        n +
        '</option>'
      )
    })
    .join('')
  return (
    '<div class="type-row"><p class="intro" role="status">按外观找器材 · ' +
    count +
    ' 种</p>' +
    '<button type="button" class="open-floor" data-free-list="all">徒手 · ' +
    freeCount +
    svgIcon('right') +
    '</button>' +
    '<label class="gear-select"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h5m4 0h9M3 17h10m4 0h4"/><circle cx="10" cy="7" r="2.3"/><circle cx="15" cy="17" r="2.3"/></svg>' +
    (current || '全部类型') +
    '<select id="gearType" aria-label="按器材类型筛选"><option value="">全部类型 · ' +
    available.length +
    '</option>' +
    options +
    '</select>' +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></label></div>'
  )
}
function machineList(id, filter = '全部', results = null, type = '', actionHits = {}) {
  const allowed = library.filters[filter]
  const available = (results || matchingMachines(id)).filter(
    (m) => !allowed.length || regionsOf(m).some((t) => allowed.includes(t)),
  )
  const matching = type ? available.filter((m) => library.types[type].includes(m)) : available
  if (!id && allowed.length) {
    // Stations dedicated to this region appear before multi-use equipment.
    const specific = (m) => regionsOf(m).every((t) => allowed.includes(t))
    matching.sort((a, b) => Number(specific(b)) - Number(specific(a)))
  }
  const grid = matching.length > 3 || results !== null
  const only = id && matching.length === 1 && actionsFor(matching[0], id).length === 1
  const rows = matching
    .map((m) => {
      const item = machines[m]
      const keys = actionsFor(m, id)
      if (only) return oneExercise(m, keys[0])
      const match = actionHits[m]
      const summary = match
        ? lessons[match].title
        : !id
          ? matchingParts(item, allowed)
          : keys.length > 1
            ? item.pairNames[id] + ' · ' + keys.length + ' 个动作'
            : lessons[keys[0]].title
      return (
        '<button type="button" class="machine-row' +
        (keys.length > 1 ? ' has-many' : '') +
        '" data-machine="' +
        m +
        (match ? '" data-match="' + match : '') +
        '">' +
        '<span class="apparatus">' +
        machinePicture(m, false, matching.length > 12) +
        '</span>' +
        '<span class="machine-info"><b>' +
        item.name.replace('／', '／<wbr>') +
        '</b><span>' +
        item.clue +
        '</span>' +
        '<strong>' +
        summary +
        '</strong></span>' +
        svgIcon('right') +
        '</button>'
      )
    })
    .join('')
  const hint =
    id && matching.length <= 3
      ? regionIntro(id)
      : '<p class="intro">' +
        (id
          ? locationTips[id][0] +
            ' · ' +
            matching.length +
            ' 种器械 · ' +
            new Set(matching.flatMap((m) => actionsFor(m, id))).size +
            ' 个动作'
          : (results ? '匹配器械 · ' : '按外观找器械 · ') + matching.length + ' 种器械') +
        '</p>'
  const nearby =
    id === 8 || id === 14
      ? '<div class="leg-hint">' +
        hint +
        '<button class="nearby" type="button" data-parts="adductor"><span>找夹腿或开腿？</span>髋内收／外展机' +
        svgIcon('right') +
        '</button></div>'
      : hint
  return (
    (!id && !results ? gearTypeChooser(available, type, matching.length, allowed) : nearby) +
    '<div class="machine-list' +
    (grid ? ' machine-grid' : only ? ' single-machine' : '') +
    '" style="--rows:' +
    Math.ceil(matching.length / 2) +
    ';--count:' +
    matching.length +
    '">' +
    rows +
    '</div>' +
    '<p class="ai-note">AI 器械示意图 · 调节方式以现场铭牌为准</p>'
  )
}
const hipModes = {
  hipadduct: { label: '内收', direction: '向内夹', pad: '腿垫贴大腿内侧' },
  hipabduct: { label: '外展', direction: '向外打开', pad: '腿垫贴大腿外侧' },
}
function hipSelector(key) {
  return (
    '<div class="hip-directions" role="group" aria-label="切换训练方向">' +
    Object.entries(hipModes)
      .map(
        ([k, mode]) =>
          '<button type="button" data-mode="' +
          k +
          '" aria-pressed="' +
          (key === k) +
          '">' +
          mode.label +
          ' · ' +
          mode.direction +
          '</button>',
      )
      .join('') +
    '</div>'
  )
}
function hipChoices() {
  return Object.entries(hipModes)
    .map(
      ([key, mode]) =>
        '<button type="button" data-target="' +
        primary[key] +
        '"><span class="hip-demonstration" data-direction="' +
        key +
        '">' +
        chestDiagram(key, 0.4, false, true) +
        '</span>' +
        '<span class="caption"><b>' +
        mode.label +
        ' · ' +
        mode.direction +
        '</b>' +
        svgIcon('right') +
        '</span>' +
        '<span class="clue">' +
        mode.pad +
        '</span><span class="hip-region"><span class="crop">' +
        partCrop(key) +
        '</span>' +
        targetTitle(key) +
        '</span></button>',
    )
    .join('')
}
function targetGrid(m, filter) {
  const item = machines[m]
  const targets = regionsOf(m)
  const focus = library.filters[filter]
  if (focus?.length) targets.sort((a, b) => Number(focus.includes(b)) - Number(focus.includes(a)))
  const hip = m === 'adductor'
  const cards = hip
    ? hipChoices()
    : targets
        .map((id) => {
          const keys = actionsFor(m, id)
          const key = keys[0]
          const subtitle =
            keys.length > 1 ? item.pairNames[id] + ' · ' + keys.length + ' 个动作' : lessons[key].title
          return (
            '<button type="button" data-target="' +
            id +
            '"><span class="crop">' +
            (keys.length > 1 ? cropMarkup(id) : partCrop(key)) +
            '</span><span class="caption"><b>' +
            (keys.length > 1 ? names[id] : targetTitle(key)) +
            '</b>' +
            svgIcon('right') +
            '</span><span class="clue">' +
            subtitle +
            '</span></button>'
          )
        })
        .join('')
  return (
    '<div class="machine-heading">' +
    inspectButton(m) +
    '<div><h2 tabindex="-1">' +
    item.name +
    '</h2><p>' +
    item.note +
    '</p></div></div>' +
    '<div class="station-choices"><h3 class="section-title">' +
    (hip ? '选择训练方向' : '选择训练部位') +
    (hip ? '' : '<small class="station-total">' + targets.length + ' 个部位</small>') +
    '</h3>' +
    (item.keys.length > 2
      ? '<button class="all-moves" type="button" data-series="' +
        m +
        '">全部 ' +
        item.keys.length +
        ' 个动作' +
        svgIcon('right') +
        '</button>'
      : '') +
    '</div><div class="target-grid ' +
    (hip ? 'hip-grid ' : '') +
    (targets.length > 6 ? 'multi extended' : targets.length > 2 ? 'multi' : 'pair') +
    '">' +
    cards +
    '</div>'
  )
}
function previewDiagram(key) {
  if (key === 'tapush' || key === 'tpush') return chestDiagram(key, 0, true, false)
  return chestDiagram(
    key,
    {
      wall: 0.74,
      knees: 0.32,
      push: 0,
      wide: 0.44,
      cable: 0.26,
      cablepress: 0.18,
      dbpress: 0.92,
      dbfly: 0.86,
      bench: 0.82,
      bbincline: 0.82,
      legpress: 0.26,
      legextend: 0.62,
      legcurl: 0.82,
      handhigh: 0.5,
      feethigh: 0.48,
      diamond: 0.42,
      negativepush: 0.8,
      scapglide: 0.8,
      staggerpush: 0.67,
      spiderpush: 0.93,
      archerpush: 0.96,
      powerpush: 0.99,
      clappush: 1,
      onepush: 0.5,
      releasepush: 1,
      kneeclose: 0.5,
      pronew: 0.97,
      snowangel: 0.6,
      wallslide: 0.55,
      elbowpress: 0.86,
      kneepike: 0.7,
      curlreach: 0.95,
      toetouch: 0.98,
      tuckup: 0.85,
      vup: 0.88,
      legup: 0.6,
      flutter: 0.95,
      crosscrunch: 0.93,
      twistfloor: 0.86,
      kneeroll: 0.94,
      highplank: 1,
      kneeplank: 1,
      tapplank: 1,
      plankup: 0.68,
      plankjack: 0.95,
      bearhold: 1,
      sidedip: 0.76,
      sidethread: 0.9,
      crossclimb: 0.95,
      slowdog: 0.84,
      sumofree: 0.82,
      pausesquat: 1,
      squatjump: 1,
      narrowleg: 0.86,
      squatcalf: 1,
      frontlunge: 0.94,
      sidelunge: 0.94,
      walklunge: 0.82,
      curtsy: 0.9,
      glutemarch: 0.93,
      frogbridge: 0.96,
      bridgeout: 0.88,
      hingeone: 0.92,
      wallhinge: 0.88,
      kneeabduct: 0.88,
      wallabduct: 0.94,
      kneecalf: 0.93,
      heelwalk: 1,
      walktoe: 1,
      legswapout: 0.61,
      legswapin: 0.7,
      dualpull: 0.82,
      dualrow: 0.7,
      multipress: 0.77,
      multipush: 0.67,
      bipress: 0.68,
      tristretch: 0.61,
      dualabs: 0.82,
      dualback: 0.56,
      multiflex: 0.78,
      multiext: 0.95,
      pendulum: 0.7,
      legvertical: 0.53,
      kneelingcurl: 0.75,
      calfpress: 0.83,
      abstand: 0.86,
      glutehyper: 0.87,
      ghd: 0.65,
      tibbar: 0.91,
      sealrow: 0.67,
      chestlever: 0.6,
      lowlever: 0.74,
      cablecolumn: 0.65,
      dipbelt: 0.65,
      bbdecline: 0.66,
      dbfloor: 0.96,
      dbsqueeze: 0.6,
      dbshoulder: 0.68,
      dbfront: 0.94,
      dbrear: 0.86,
      dbinclinecurl: 0.61,
      dbconcentration: 0.62,
      dbkick: 0.83,
      dbskull: 0.82,
      dbcarry: 0.93,
      dblunge: 0.86,
      dbsplit: 0.66,
      dbbridge: 1,
      dbsingle: 0.86,
      dbtwist: 0.9,
      dbbentrow: 0.61,
      bbfloor: 0.57,
      bbroll: 0.72,
      bbseated: 0.94,
      bbrear: 0.88,
      bbdrag: 0.65,
      bbskull: 0.74,
      bbext: 0.8,
      bbreverse: 0.56,
      bblunge: 0.82,
      bbsplit: 0.5,
      bbunder: 0.72,
      bbdead: 0.19,
      bbglute: 0.82,
      bbstiff: 0.76,
      bbcalf: 0.93,
      clowfly: 0.62,
      chighfly: 0.65,
      cwood: 0.72,
      cside: 0.85,
      cface: 0.76,
      crear: 0.68,
      cfront: 0.77,
      cbayes: 0.66,
      coverhead: 0.55,
      ckick: 0.8,
      cwrist: 1,
      csquat: 0.74,
      cpulldown: 0.58,
      cstraight: 0.53,
      cpullthrough: 0.76,
      clegcurl: 0.8,
      cinternal: 0.72,
      pikepush: 0.55,
      selfcurl: 0.58,
      narrowpush: 0.68,
      wallext: 0.75,
      selfwrist: 0.86,
      floorlat: 0.83,
      heelbridge: 0.95,
      selfer: 1,
      hollow: 1,
      kneeside: 0.93,
      superalt: 1,
      pronet: 1,
      wallsit: 1,
      bwstep: 0.94,
      singlebridge: 0.95,
      donkey: 0.96,
      onecalf: 0.92,
      firehydrant: 0.94,
      bwgood: 0.92,
      scappush: 0.72,
      smithohp: 0.67,
      smithrow: 0.8,
      smithrdl: 0.77,
      smithshrug: 0.9,
      kbrow: 0.75,
      kbpress: 0.7,
      kbcarry: 0.7,
      bandrow: 0.9,
      bandpull: 0.85,
      bandtri: 0.9,
      bandsquat: 0.76,
      bandbridge: 0.94,
      chinup: 0.75,
      trxcurl: 0.73,
      trxtri: 0.6,
      rack: 0.74,
      flatbench: 0.66,
      adjustable: 0.52,
      decline: 0.86,
      preacherbench: 0.63,
      dipbars: 0.6,
      trapbar: 0.28,
      landmine: 0.62,
      plateweight: 0.73,
      pushbars: 0.55,
      olympic: 0.45,
      standingcalf: 0.86,
      kickmachine: 0.86,
      standingcurl: 0.74,
      vsquat: 0.74,
      belt: 0.7,
      multiout: 0.89,
      multiin: 0.18,
      rotary: 0.81,
      box: 0.32,
      slide: 0.5,
      nordic: 0.82,
      declinepress: 0.64,
      highrow: 0.33,
      platepull: 0.5,
      platerow: 0.58,
      plateshoulder: 0.53,
      pullover: 0.42,
      triextend: 0.56,
      roller: 0.55,
      pecdeck: 0.38,
      shrugger: 0.66,
      ropes: 0.94,
      medicine: 0.83,
      sandbag: 0.86,
      sled: 0.86,
      bosu: 1,
      step: 0.45,
      rings: 0.76,
      ropejump: 0.63,
      spin: 0.68,
      recumbent: 0.68,
      airfan: 0.78,
      skierg: 0.78,
      hipadduct: 0.14,
      hipabduct: 0.75,
      climber: 1,
      airbike: 1,
      bicycle: 1,
      sideleg: 0.85,
      clamshell: 0.95,
      deadbug: 0.95,
      reversecrunch: 0.94,
      revlunge: 0.9,
      airsquat: 0.81,
      sideadduct: 0.9,
      smithcalf: 0.95,
      calfraise: 0.95,
      pallof: 0.9,
      sideplank: 1,
      heeltap: 1,
      floorcrunch: 0.95,
      backextend: 0.35,
      birddog: 1,
      bridge: 1,
      hipthrust: 1,
      wristcurl: 1,
      wristext: 1,
      shrug: 1,
      proney: 0.82,
      cableer: 0.88,
      dber: 0.82,
      pulldown: 0.88,
      walltoe: 1,
      seatedtoe: 1,
      preachercurl: 0.64,
      ezcurl: 0.76,
      bandcurl: 0.84,
      eztriceps: 0.78,
      dipmachine: 0.55,
      bbwrist: 1,
      ropehammer: 0.78,
      ezreverse: 0.76,
      grip: 0.36,
      hack: 0.62,
      cableadduct: 0.08,
      bandtoe: 0.84,
      goodmorning: 0.79,
      kickback: 0.94,
      smiththrust: 0.86,
      dbrdl: 0.82,
      pronecurl: 0.67,
      seatedcalf: 0.9,
      dbcalf: 0.95,
      bandpress: 0.72,
      abmachine: 0.7,
      dbcrunch: 0.9,
      sidebend: 0.94,
      shoulderpress: 0.55,
      bbshrug: 0.72,
      cableshrug: 0.72,
      pullup: 0.82,
      hang: 1,
      bander: 0.8,
    }[key] ?? 0.5,
    false,
    false,
  )
}
function exerciseChoices(keys, free, lazy = false) {
  const cards = keys.map((key) => {
    const item = lessons[key]
    const image = lazy
      ? '<span class="visual" data-preview="' + key + '"></span>'
      : '<span class="visual">' + previewDiagram(key) + '</span>'
    return (
      '<button type="button" data-exercise="' +
      key +
      '">' +
      image +
      '<span class="caption"><b>' +
      item.title +
      '</b>' +
      svgIcon('right') +
      '</span><span class="clue">' +
      item.hint +
      '</span></button>'
    )
  })
  return (
    '<div class="choices body ' +
    (free ? (keys.length === 1 && !lazy ? 'free single' : 'free') : 'cabled') +
    '">' +
    cards.join('') +
    '</div>'
  )
}
function otherRegions(m) {
  return (
    '<button type="button" class="other-parts" data-parts="' +
    m +
    '">查看' +
    machines[m].name +
    '的其他训练部位' +
    svgIcon('right') +
    '</button>'
  )
}
function exerciseList(m, id) {
  return (
    '<div class="machine-heading">' +
    inspectButton(m) +
    '<div><h2 tabindex="-1">' +
    machines[m].name +
    ' · ' +
    names[id] +
    '</h2>' +
    (regionsOf(m).length > 1 ? otherRegions(m) : '<p>' + machines[m].note + '</p>') +
    '</div></div><h3 class="section-title">选择动作<small class="station-total">共 ' +
    actionsFor(m, id).length +
    ' 个</small></h3>' +
    exerciseChoices(actionsFor(m, id), false)
  )
}

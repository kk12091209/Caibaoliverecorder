// Public URLs use catalog keys, never translated names or positions in a list.
function lessonRoute(key, from) {
  return { kind: 'lesson', id: primary[key], key, m: machineOf(key, from) }
}
function machineRoute(m, id) {
  const keys = id ? actionsFor(m, id) : machines[m].keys
  if (keys.length === 1) return lessonRoute(keys[0], m)
  if (id || regionsOf(m).length === 1)
    return { kind: 'actions', m, id: id || primary[keys[0]], expanded: true }
  return { kind: 'parts', m, expanded: true }
}
function resolveTrainingLink(hash) {
  const params = new URLSearchParams(hash.slice(1))
  if (!params.has('action') && !params.has('gear')) return null
  const action = params.get('action')
  const gear = params.get('gear')
  const invalid = { kind: 'guide', filter: '全部', invalidLink: true }
  if (params.getAll('action').length > 1 || params.getAll('gear').length > 1) return invalid
  if (gear !== null && !Object.prototype.hasOwnProperty.call(machines, gear)) return invalid
  if (action === null) return machineRoute(gear)
  if (!Object.prototype.hasOwnProperty.call(lessons, action)) return invalid
  if (gear !== null && !machines[gear].keys.includes(action)) return invalid
  return lessonRoute(action, gear)
}

function trainingUrl(key, m) {
  const params = new URLSearchParams()
  if (key) params.set('action', key)
  if (m) params.set('gear', m)
  const base = viewerHost ? viewerHost.linkBase() : 'https://caibao.media/tools/fitness'
  return base + '#' + params.toString()
}

// Reuse the same controls as the visitor moves between lessons. A pending
// clipboard promise must never update the next lesson's button.
function linkControl(button, fallback) {
  let reset
  return function configure(key, m) {
    clearTimeout(reset)
    fallback.hidden = true
    button.hidden = !key && !m
    button.onclick = null
    if (button.hidden) return
    const url = trainingUrl(key, m)
    const label = key ? '复制动作链接' : '复制器械链接'
    const caption = button.querySelector('span')
    const input = fallback.querySelector('input')
    button.title = label
    caption.textContent = label
    button.classList.remove('copied')
    button.onclick = async function copy() {
      try {
        await navigator.clipboard.writeText(url)
      } catch {
        if (button.onclick !== copy) return
        input.value = url
        fallback.hidden = false
        input.focus({ preventScroll: true })
        input.select()
        input.setSelectionRange(0, url.length)
        try {
          if (!document.execCommand('copy')) return
        } catch {
          return
        }
        fallback.hidden = true
        button.focus({ preventScroll: true })
      }
      if (button.onclick !== copy) return
      clearTimeout(reset)
      fallback.hidden = true
      caption.textContent = '链接已复制'
      button.classList.add('copied')
      reset = setTimeout(() => {
        caption.textContent = label
        button.classList.remove('copied')
      }, 1800)
    }
  }
}
const setTrainingLink = linkControl($('copyTrainingLink'), $('trainingLinkText'))
const setPhotoLink = linkControl($('copyPhotoLink'), $('photoLinkText'))

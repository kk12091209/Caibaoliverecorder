export type RecentDownload = {
  id: string
  kind: 'start' | 'job' | 'session'
  album?: boolean
  selected?: number[]
  title: string
  createdAt: number
  route: 'main' | 'xhs'
}

export const storageKey = 'caibao.downloader.recent.v1'
const ttl = 2 * 60 * 60 * 1000
let memory: RecentDownload[] = []
// If a write fails (e.g. quota), keep that update in this tab. A distinct
// storage value from another tab, including removal, still takes precedence.
let unsaved: { previous: string | null | undefined } | undefined

function normalize(values: unknown): RecentDownload[] {
  if (!Array.isArray(values)) return []
  const now = Date.now()
  const valid: RecentDownload[] = []
  for (const value of values) {
    if (!value || typeof value !== 'object') continue
    const { id, kind, route, title, createdAt } = value
    if (
      typeof id !== 'string' ||
      !/^[0-9a-f]{36}$/.test(id) ||
      (kind !== 'start' && kind !== 'job' && kind !== 'session') ||
      (route !== 'main' && route !== 'xhs') ||
      !Number.isSafeInteger(createdAt) ||
      createdAt > now ||
      createdAt <= now - ttl
    )
      continue
    // The caller supplies a display title only. Drop links in titles too,
    // since a share URL may contain session-specific query parameters.
    const name =
      typeof title === 'string'
        ? title
            .split(/https?\\?:/i)[0]
            .trim()
            .slice(0, 100)
        : ''
    const row: RecentDownload = { id, kind, route, title: name || '下载任务', createdAt }
    if (kind === 'job' && value.album === true) row.album = true
    if (kind === 'session' && Array.isArray(value.selected))
      row.selected = [
        ...new Set<number>(
          value.selected.filter(
            (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 10000,
          ),
        ),
      ].slice(0, 500)
    valid.push(row)
  }
  const seen = new Set<string>()
  return valid
    .sort((a, b) => b.createdAt - a.createdAt)
    .filter((row) => {
      const key = row.route + '/' + row.kind + '/' + row.id
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 6)
}

function persist(rows: RecentDownload[], previous: string | null | undefined) {
  memory = rows
  try {
    const serialized = rows.length ? JSON.stringify(rows) : null
    if (serialized !== null) localStorage.setItem(storageKey, serialized)
    else localStorage.removeItem(storageKey)
    unsaved = undefined
    return serialized
  } catch {
    unsaved = { previous }
    return previous
  }
}

function read(): { rows: RecentDownload[]; raw: string | null | undefined } {
  let raw: string | null | undefined
  try {
    raw = localStorage.getItem(storageKey)
  } catch {
    return { rows: normalize(memory), raw: undefined }
  }
  if (unsaved && (unsaved.previous === raw || unsaved.previous === undefined)) {
    const rows = normalize(memory)
    return { rows, raw: persist(rows, raw) }
  }
  let data: unknown
  try {
    data = raw && raw.length < 65536 ? JSON.parse(raw) : []
  } catch {
    data = []
  }
  const rows = normalize(data)
  if (raw !== (rows.length ? JSON.stringify(rows) : null)) raw = persist(rows, raw)
  else {
    memory = rows
    unsaved = undefined
  }
  return { rows, raw }
}

export function readRecentDownloads(): RecentDownload[] {
  return read().rows
}

export function updateRecentDownloads(
  update: (rows: RecentDownload[]) => RecentDownload[],
): RecentDownload[] {
  const { rows, raw } = read()
  const next = normalize(update(rows))
  persist(next, raw)
  return next
}

export function newStartId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

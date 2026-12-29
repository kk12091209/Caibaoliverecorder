import {
  MAX_SCRIPT_LENGTH,
  buildCues,
  formatTime,
  parseDraft,
  speechText,
  type Draft,
  type Segment,
} from './teleprompter.ts'

export const legacyDraftKey = 'caibao.teleprompter.opt-in.v1'
const prefix = 'caibao.teleprompter.draft.v2.'
export const isScriptKey = (key: string) => key === legacyDraftKey || key.startsWith(prefix)

export type DraftEntry = {
  key: string
  raw: string
  updated: number
  title: string
  count: number
  unreadable?: boolean
}

type StorageReader = Pick<Storage, 'getItem' | 'key' | 'length'>
type StorageWriter = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function draftName(draft: Draft) {
  return (
    draft.title.trim() ||
    Array.from(draft.source.trim().split('\n')[0]).slice(0, 24).join('') ||
    '口播台本'
  )
}

function readEntry(key: string, raw: string): DraftEntry {
  try {
    const { updated, ...fields } = JSON.parse(raw)
    const draft = key === legacyDraftKey ? fields : fields.draft
    if (draft.schema !== 1 || !Array.isArray(draft.segments)) throw new Error()
    return {
      key,
      raw,
      title: draftName(draft),
      updated: Number.isSafeInteger(updated) && updated > 0 ? updated : 0,
      count: buildCues(draft.segments).length,
    }
  } catch {
    // A damaged entry should neither hide valid ones nor be silently deleted.
    return { key, raw, title: '无法读取的草稿', count: 0, updated: 0, unreadable: true }
  }
}

export function listDrafts(storage: StorageReader) {
  const entries: DraftEntry[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (!key || !isScriptKey(key)) continue
    const raw = storage.getItem(key)
    if (raw !== null) entries.push(readEntry(key, raw))
  }
  return entries.sort((a, b) => b.updated - a.updated || a.key.localeCompare(b.key))
}

export class DraftConflict extends Error {
  constructor() {
    super('其他页面已更改或删除这份草稿。当前内容仍在本页，请另存为新草稿。')
  }
}

export class DraftInputError extends Error {}

function checkVersion(storage: Pick<Storage, 'getItem'>, entry: DraftEntry) {
  if (!isScriptKey(entry.key) || storage.getItem(entry.key) !== entry.raw) throw new DraftConflict()
}

export function openDraft(storage: Pick<Storage, 'getItem'>, entry: DraftEntry) {
  checkVersion(storage, entry)
  if (entry.key === legacyDraftKey) return parseDraft(entry.raw, { allowLegacyLength: true })
  return parseDraft(JSON.stringify(JSON.parse(entry.raw).draft))
}

export function writeDraft(storage: StorageWriter, draft: Draft, previous?: DraftEntry) {
  if (previous) checkVersion(storage, previous)
  if (draft.source.length > MAX_SCRIPT_LENGTH || draft.segments.length > 2000)
    throw new DraftInputError('台本超过 1 万字符或 2000 段，请先导出原文备份。')
  if (!draft.source.trim() && !draft.segments.length) throw new DraftInputError('请先填写台本。')
  const update = previous && previous.key !== legacyDraftKey
  const key = update ? previous.key : prefix + crypto.getRandomValues(new Uint32Array(4)).join('-')
  if (!update && storage.getItem(key) !== null) throw new DraftConflict()
  const raw = JSON.stringify({ updated: Date.now(), draft })
  storage.setItem(key, raw)
  return readEntry(key, raw)
}

export function removeDraft(storage: StorageWriter, entry: DraftEntry) {
  checkVersion(storage, entry)
  storage.removeItem(entry.key)
}

// Files are untrusted. Only carry the manuscript fields into the editor, and
// cap the total map size before the per-segment overlap checks in parseDraft.
export function importScriptFile(raw: string) {
  const { schema, title, source, rate, segments } = JSON.parse(raw)
  if (!Array.isArray(segments) || segments.length > 2000) throw new Error('草稿格式无效')
  let edited = 0
  const clean = segments.map((item: Segment) => {
    const { id, kind, start, end } = item
    if (kind === 'pause') return { id, kind, start, end, note: item.note }
    const { from, to, text, sourceMap } = item
    if (text !== undefined || sourceMap !== undefined) {
      if (typeof text !== 'string' || !Array.isArray(sourceMap) || sourceMap.length !== text.length)
        throw new Error('分段文字无效')
      edited += text.length
      if (edited > MAX_SCRIPT_LENGTH) throw new Error('台词超过 1 万字符。')
    }
    return { id, kind, start, end, from, to, text, sourceMap }
  })
  return parseDraft(JSON.stringify({ schema, title, source, rate, segments: clean }))
}

export function exportScript(draft: Draft, kind: 'source' | 'segments' | 'json') {
  const name = draftName(draft).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
  if (kind === 'json')
    return {
      name: name + '-口播草稿.json',
      text: JSON.stringify(draft, null, 2),
      mime: 'application/json',
    }
  if (kind === 'source') return { name: name + '-原文.txt', text: draft.source, mime: 'text/plain' }
  const text = buildCues(draft.segments)
    .map((cue) => {
      const range = '[' + formatTime(cue.start) + '-' + formatTime(cue.end) + ']'
      const content =
        cue.kind === 'speech' ? speechText(draft.source, cue) : '【停顿】' + (cue.note || '')
      return range + '\n' + content
    })
    .join('\n\n')
  return { name: name + '-分段.txt', text, mime: 'text/plain' }
}

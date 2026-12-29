import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DraftConflict,
  exportScript,
  importScriptFile,
  legacyDraftKey,
  listDrafts,
  openDraft,
  removeDraft,
  writeDraft,
} from '../../src/features/teleprompter/model/local-drafts.ts'
import { saveSpeechText } from '../../src/features/teleprompter/model/teleprompter.ts'

function memoryStore() {
  const entries = new Map()
  return {
    get length() {
      return entries.size
    },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key),
  }
}

const draft = {
  schema: 1,
  title: '门店/开场',
  rate: 220,
  source: '开场。\n未分段。',
  segments: [
    { id: 'a', kind: 'speech', start: 0, end: 5, from: 0, to: 3 },
    { id: 'b', kind: 'pause', start: 6, end: 9, note: '拿起产品' },
  ],
}

test('listing is read-only, same-name drafts coexist and updates affect one entry', () => {
  const storage = memoryStore()
  storage.setItem('unrelated', 'untouched')
  assert.deepEqual(listDrafts(storage), [])
  assert.equal(storage.length, 1)
  const first = writeDraft(storage, draft)
  assert.equal(first.count, 3) // Match the editor's automatic pause between segments
  const copy = writeDraft(storage, draft)
  assert.notEqual(first.key, copy.key)
  const updated = writeDraft(storage, { ...draft, rate: 110 }, copy)
  assert.equal(updated.key, copy.key)
  assert.equal(listDrafts(storage).length, 2)
  assert.equal(openDraft(storage, updated).rate, 110)
  assert.deepEqual(openDraft(storage, first), draft)
  removeDraft(storage, updated)
  assert.deepEqual(listDrafts(storage), [first])
  assert.equal(storage.getItem('unrelated'), 'untouched')
})

test('stale tabs cannot load, overwrite, delete or resurrect another tab’s draft', () => {
  const storage = memoryStore()
  const first = writeDraft(storage, draft)
  const updated = writeDraft(storage, { ...draft, rate: 110 }, first)
  assert.throws(() => openDraft(storage, first), DraftConflict)
  assert.throws(() => writeDraft(storage, draft, first), DraftConflict)
  assert.throws(() => removeDraft(storage, first), DraftConflict)
  assert.equal(openDraft(storage, updated).rate, 110)
  removeDraft(storage, updated)
  assert.throws(() => writeDraft(storage, draft, updated), DraftConflict)
  assert.deepEqual(listDrafts(storage), [])
})

test('old single drafts are readable and remain intact on edit', () => {
  const storage = memoryStore()
  const raw = JSON.stringify(draft)
  storage.setItem(legacyDraftKey, raw)
  const [legacy] = listDrafts(storage)
  assert.deepEqual(openDraft(storage, legacy), draft)
  const edited = writeDraft(storage, { ...draft, title: '新版' }, legacy)
  assert.notEqual(legacy.key, edited.key)
  assert.equal(storage.getItem(legacyDraftKey), raw)
  assert.deepEqual(listDrafts(storage), [edited, legacy])
})

test('bad records and quota errors do not remove other local work', () => {
  const storage = memoryStore()
  const first = writeDraft(storage, draft)
  storage.setItem(legacyDraftKey, '{')
  const [, broken] = listDrafts(storage)
  assert.equal(broken.unreadable, true)
  assert.throws(() => openDraft(storage, broken))
  removeDraft(storage, broken)
  storage.setItem = () => {
    throw new Error('quota')
  }
  assert.throws(() => writeDraft(storage, { ...draft, title: '失败' }, first), /quota/)
  assert.deepEqual(openDraft(storage, first), draft)
})

test('TXT exports distinguish manuscript, modified speech, automatic gaps and explicit notes', () => {
  const edited = saveSpeechText(draft, draft.segments[0], '欢迎光临。')
  assert.equal(exportScript(edited, 'source').text, draft.source)
  const timed = exportScript(edited, 'segments')
  assert.equal(timed.name, '门店_开场-分段.txt')
  assert.equal(
    timed.text,
    '[00:00-00:05]\n欢迎光临。\n\n[00:05-00:06]\n【停顿】\n\n[00:06-00:09]\n【停顿】拿起产品',
  )
  assert.deepEqual(importScriptFile(exportScript(edited, 'json').text), edited)
})

test('import strips unrelated fields and rejects incompatible or oversized files', () => {
  const source = JSON.stringify({
    ...draft,
    extra: 12,
    segments: draft.segments.map((s) => ({ ...s, extra: 9 })),
  })
  assert.deepEqual(importScriptFile(source), draft)
  for (const bad of [
    { ...draft, schema: 9 },
    { ...draft, source: '字'.repeat(10001) },
    { ...draft, segments: Array(2001).fill(draft.segments[0]) },
    { ...draft, segments: [{ ...draft.segments[0], text: '一', sourceMap: [] }] },
    {
      ...draft,
      segments: [
        { ...draft.segments[0], text: '一'.repeat(10001), sourceMap: Array(10001).fill(null) },
      ],
    },
  ])
    assert.throws(() => importScriptFile(JSON.stringify(bad)))
})

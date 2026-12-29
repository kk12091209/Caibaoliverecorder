import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCues, speechText } from '../../src/features/teleprompter/model/teleprompter.ts'
import { adjacentCue, applySegment } from '../../src/features/teleprompter/model/workspace.ts'

const first = Object.freeze({ id: 'a', kind: 'speech', start: 0, end: 2, from: 0, to: 2 })
const second = Object.freeze({ id: 'b', kind: 'speech', start: 4, end: 7, from: 2, to: 4 })
const draft = Object.freeze({
  schema: 1,
  title: '台本',
  source: '你好再见',
  rate: 220,
  segments: Object.freeze([first, second]),
})

test('口播上一段和下一段保留自动停顿及 0.1 秒的跳转容差', () => {
  const cues = Object.freeze(buildCues(draft.segments))
  assert.equal(adjacentCue(cues, 4, 'previous'), 2)
  assert.equal(adjacentCue(cues, 4.1, 'previous'), 2)
  assert.equal(adjacentCue(cues, 4.11, 'previous'), 4)
  assert.equal(adjacentCue(cues, 1.9, 'next'), 4)
  assert.equal(adjacentCue(cues, 1.89, 'next'), 2)
  assert.equal(adjacentCue(cues, 7, 'next'), 7)
  assert.equal(adjacentCue(cues, 0, 'previous'), 0)
  assert.equal(adjacentCue([], 0, 'next'), 0)
  assert.equal(adjacentCue([], 0, 'previous'), 0)
})

test('保存停顿按时间插入，再次编辑替换同一段且不改变原台本', () => {
  const pause = { id: 'pause', kind: 'pause', start: 2, end: 4, note: '换气' }
  const inserted = applySegment(draft, pause)
  assert.deepEqual(inserted.segments, [first, pause, second])
  assert.deepEqual(buildCues(inserted.segments), inserted.segments)
  const changed = { ...pause, note: '看镜头' }
  assert.deepEqual(applySegment(inserted, changed).segments, [first, changed, second])
  assert.equal(inserted.segments[1].note, '换气')
})

test('新写口播追加到原稿，编辑分段只改朗读内容，重复追加受保护', () => {
  const segment = { id: 'c', kind: 'speech', start: 7, end: 9, from: 0, to: 0 }
  const appended = applySegment(draft, segment, '下期见', true)
  assert.equal(appended.source, '你好再见\n\n下期见')
  const edited = applySegment(appended, first, '您好')
  assert.equal(edited.source, appended.source)
  assert.deepEqual(
    edited.segments.map((item) => speechText(edited.source, item)),
    ['您好', '再见', '下期见'],
  )
  assert.throws(() => applySegment(appended, segment, '重复', true), /已经存在/)
})

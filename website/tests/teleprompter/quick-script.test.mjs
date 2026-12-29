import test from 'node:test'
import assert from 'node:assert/strict'
import {
  quickScript,
  parseDraft,
  speechText,
} from '../../src/features/teleprompter/model/teleprompter.ts'

test('快速开始保留原文偏移，忽略空行并为短句分配至少一秒', () => {
  const script = quickScript('你好！\r\n\n🎤 开始了。\n好', 220)
  const draft = parseDraft(JSON.stringify({ schema: 1, title: '', rate: 220, ...script }))
  assert.deepEqual(
    draft.segments.map((s) => speechText(draft.source, s)),
    ['你好！', '🎤 开始了。', '好'],
  )
  assert.deepEqual(
    draft.segments.map((s) => [s.start, s.end]),
    [
      [0, 1],
      [1, 2],
      [2, 3],
    ],
  )
})

test('快速开始保留时间模板，不把无效输入转成可播放台本', () => {
  const script = quickScript('[00:05-00:14]\n开场', 220)
  assert.equal(script.segments[0].start, 5)
  assert.equal(script.segments[0].end, 14)
  assert.throws(() => quickScript('🎤！', 220), /至少/)
  assert.throws(() => quickScript('[00:60-01:00]\n开场', 220), /格式/)
})

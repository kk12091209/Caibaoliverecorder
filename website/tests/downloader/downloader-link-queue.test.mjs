import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bilibiliDynamicId,
  parseLinks,
  runLinks,
} from '../../src/features/downloader/lib/link-queue.ts'

test('Bilibili mobile, desktop and t links preserve the first dynamic link and exact long IDs', () => {
  const first = 'https://m.bilibili.com/opus/1282040754285314066?share=abc%2B123'
  const second = 'https://t.bilibili.com/1282040754285314067'
  const links = [
    first,
    'https://www.bilibili.com/dynamic/1282040754285314066/?p=3',
    'https://t.bilibili.com/1282040754285314066?from=share',
    'https://bilibili.com/opus/1282040754285314066',
    second,
    'https://t.bilibili.com/opus/1282040754285314067/',
    'https://m.bilibili.com/dynamic/1282040754285314067',
  ]
  assert.deepEqual(parseLinks(links.join('，')), [first, second])
  assert.deepEqual(parseLinks('分享动态 https://b23.tv/LYYP9Mv，我的收藏'), [
    'https://b23.tv/LYYP9Mv',
  ])
  assert.equal(bilibiliDynamicId(new URL('https://t.bilibili.com/dynamic/1')), '1')
  assert.equal(
    bilibiliDynamicId(new URL('https://www.bilibili.com/opus/12345678901234567890')),
    '12345678901234567890',
  )
})

test('Bilibili dynamic IDs are scoped to the supported routes and never inferred from unrelated links', () => {
  for (const path of [
    'www.bilibili.com/123',
    'www.bilibili.com/opus/0123',
    'm.bilibili.com/dynamic/123/other',
    't.bilibili.com/0',
    't.bilibili.com/123456789012345678901',
    't.bilibili.com.evil.test/opus/123',
    'www.douyin.com/dynamic/123',
    'b23.tv/123',
    'www.bilibili.com/video/BV12mpG6MEDL?p=2',
  ])
    assert.equal(bilibiliDynamicId(new URL('https://' + path)), undefined)
  assert.deepEqual(
    parseLinks('https://t.bilibili.com.evil.test/123 https://u@t.bilibili.com/123'),
    [],
  )
})

test('share text accepts escaped separators, de-duplicates short links and keeps signed values', () => {
  const red =
    'https://www.xiaohongshu.com/explore/123456789012345678901234?xsec_token=A%2F1+b%3D%3D&xsec_source=pc_share'
  const text = String.raw`分享 https\:\/\/v.douyin.com/\_abc-/ 复制打开
    http://V.douyin.com/_abc-?utm_source=test，${red}。${red}！https://b23.tv/xyz/,
    https://www.xhslink.cn/a/x,https://www.rednote.com/hello`
  assert.deepEqual(parseLinks(text), [
    'https://v.douyin.com/_abc-/',
    red,
    'https://b23.tv/xyz/',
    'https://www.xhslink.cn/a/x',
    'https://www.rednote.com/hello',
  ])
})

test('long video variants preserve the first share and distinguish explicitly linked Bilibili parts', () => {
  const first = 'https://m.bilibili.com/video/BV12mpG6MEDL/?p=1&ref=1'
  const second = 'https://www.bilibili.com/video/BV12mpG6MEDL?p=2'
  const original = 'https://bilibili.com/video/BV12mpG6MEDL/'
  const video = 'https://www.douyin.com/video/1234567890123456'
  assert.deepEqual(
    parseLinks(
      [
        first,
        second,
        original,
        original + '?p=1',
        video,
        'https://www.douyin.com/?modal_id=1234567890123456',
      ].join('\n'),
    ),
    [first, second, original, video],
  )
})

test('unrelated hosts, credentials, custom ports and broken addresses cannot enter the queue', () => {
  assert.deepEqual(
    parseLinks(
      [
        'https://v.douyin.com.example.org/123',
        'http://user@b23.tv/example',
        'https://xhslink.com:8080/a',
        'https://[broken/',
        'https://third.douyin.com/video/123',
        'ftp://www.bilibili.com/video/xyz',
        'https://b23.tv/id',
      ].join(' '),
    ),
    ['https://b23.tv/id'],
  )
})

test('links are requested serially and selection pauses the queue before the next URL', async () => {
  const states = []
  const called = []
  let pending = false
  await runLinks(
    ['first', 'gallery', 'last'],
    true,
    async (url, quick) => {
      called.push([url, quick, pending])
      pending = true
      await Promise.resolve()
      pending = false
      return url === 'gallery' ? 'select' : 'sent'
    },
    (...args) => states.push(args),
    new AbortController().signal,
  )
  assert.deepEqual(called, [
    ['first', true, false],
    ['gallery', true, false],
  ])
  assert.deepEqual(states, [
    ['first', 'running'],
    ['first', 'sent'],
    ['gallery', 'running'],
    ['gallery', 'select'],
  ])
})

test('pausing preserves an in-flight handoff and never initiates the next link', async () => {
  const states = []
  const controller = new AbortController()
  await runLinks(
    ['first', 'last'],
    true,
    async () => {
      controller.abort()
      return 'sent'
    },
    (...args) => states.push(args),
    controller.signal,
  )
  assert.deepEqual(states, [
    ['first', 'running'],
    ['first', 'sent'],
  ])
})

test('errors, cancellation and preview-only actions stop the queue', async () => {
  for (const [quick, outcome] of [
    [true, 'failed'],
    [true, 'cancelled'],
    [false, 'sent'],
  ]) {
    const states = []
    await runLinks(
      ['first', 'last'],
      quick,
      async () => {
        if (outcome === 'failed') throw new Error('request failed')
        return outcome
      },
      (...args) => states.push(args),
      new AbortController().signal,
    )
    assert.deepEqual(states, [
      ['first', 'running'],
      ['first', outcome],
    ])
  }
})

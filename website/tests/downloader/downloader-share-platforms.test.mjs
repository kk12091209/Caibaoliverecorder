import assert from 'node:assert/strict'
import test from 'node:test'
import { parseLinks } from '../../src/features/downloader/lib/link-queue.ts'
import { supportsDownloadStart } from '../../src/features/downloader/lib/media-downloader.ts'
import { containsXhsLink, platformHint } from '../../src/features/downloader/lib/share-platforms.ts'

test('share hosts retain their queue, label and downloader route', () => {
  const groups = [
    ['抖音', ['douyin.com', 'www.douyin.com', 'v.douyin.com']],
    ['', ['iesdouyin.com', 'www.iesdouyin.com']],
    ['B 站', ['bilibili.com', 'www.bilibili.com', 'm.bilibili.com', 't.bilibili.com', 'b23.tv']],
    [
      '小红书',
      [
        'xiaohongshu.com',
        'www.xiaohongshu.com',
        'rednote.com',
        'www.rednote.com',
        'xhslink.com',
        'www.xhslink.com',
        'xhslink.cn',
        'www.xhslink.cn',
      ],
    ],
  ]
  for (const [label, hosts] of groups) {
    for (const host of hosts) {
      const link = 'https://' + host + '/test'
      assert.deepEqual(parseLinks(link), [link], host)
      assert.equal(platformHint(link), label, host)
      assert.equal(containsXhsLink(link), label === '小红书', host)
      assert.equal(supportsDownloadStart(link), label !== '小红书', host)
    }
  }
})

test('a display hint never admits an unknown subdomain or selects the XHS service', () => {
  for (const [host, label] of [
    ['test.rednote.com', '小红书'],
    ['test.douyin.com', '抖音'],
    ['www.rednote.com.example.org', ''],
    ['notdouyin.com', ''],
  ]) {
    const link = 'https://' + host + '/test'
    assert.equal(platformHint(link), label)
    assert.deepEqual(parseLinks(link), [])
    assert.equal(supportsDownloadStart(link), true)
  }
})

test('dynamic labels and queue deduplication agree on long Bilibili IDs', () => {
  const id = '12345678901234567890'
  const links = [
    'https://t.bilibili.com/' + id,
    'https://www.bilibili.com/opus/' + id,
    'https://m.bilibili.com/dynamic/' + id,
  ]
  for (const link of links) assert.equal(platformHint(link), 'B 站动态')
  assert.deepEqual(parseLinks(links.join(' ')), [links[0]])
})

test('first link controls the label while any XHS link selects the independent API', () => {
  const text = '分享 https://v.douyin.com/test/ 和 https\\:\\/\\/xhslink.cn\\/a\\_b'
  assert.equal(platformHint(text), '抖音')
  assert.deepEqual(parseLinks(text), ['https://v.douyin.com/test/', 'https://xhslink.cn/a_b'])
  assert.equal(supportsDownloadStart(text), false)
})

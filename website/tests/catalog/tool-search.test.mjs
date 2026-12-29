import test from 'node:test'
import assert from 'node:assert/strict'
import { matchesToolSearch } from '../../src/features/catalog/lib/tool-search.ts'
import { browserPlugins } from '../../src/shared/data/browser-plugins.ts'

const sample = (slug, fields = {}) => ({
  slug,
  name: '',
  nameEn: '',
  description: '',
  summary: '',
  platforms: [],
  ...fields,
})

test('search accepts platform names, mixed width, spaces and common task names', () => {
  const downloader = sample('media-downloader', {
    name: '菜包下载助手',
    nameEn: 'Caibao Downloader',
    summary: '支持图集打包和分 P 下载',
    description: '下载短视频和图集，实况可存照片或视频',
  })
  for (const query of [
    '',
    '抖音',
    '抖音短视频',
    '抖音实况',
    '抖音图集',
    '小红书',
    '小红书下载',
    'B站分P',
    'Ｂ站',
    'b 站',
    '图集',
    '图片',
    'iPhone 实况',
    '实况',
    'Live Photo',
    'GIF',
    'WebP 动图',
    'LIVEPHOTO',
    '  XhS 图集  ',
    'DouYin 下载',
    '分P',
    '在线工具',
    '菜包下载',
    'caibaodownloader',
  ])
    assert.ok(matchesToolSearch(downloader, '在线工具', query), query)
  for (const query of ['同传', '盲盒', '小红书 同传', '录播机', '不存在的工具']) {
    assert.equal(matchesToolSearch(downloader, '在线工具', query), false, query)
  }
})

test('plugin names and tags come from the shared list', () => {
  const plugins = sample('browser-plugins')
  for (const query of [
    '盲盒',
    '同传',
    'B站同传',
    'B站盲盒',
    'Ｂ站直播同传',
    'chrome',
    '油猴',
    'ElevenLabs',
    'bilibili 字幕',
    ...browserPlugins.flatMap(({ name, tags }) => [name, ...tags]),
  ])
    assert.ok(matchesToolSearch(plugins, '浏览器插件', query), query)
})

test('other tools retain name, category, platform and alias matches', () => {
  const recorder = sample('caibo-recorder', {
    name: '菜播·录包机',
    platforms: [
      { id: 'macos', label: 'Mac' },
      { id: 'windows', label: 'Windows' },
    ],
  })
  for (const query of ['录播机', '抖音', 'B站', '菜播录包机', 'macOS', 'windows', '桌面软件']) {
    assert.ok(matchesToolSearch(recorder, '桌面软件', query), query)
  }
  for (const query of ['台本 提词器', '草稿', '台本导出', '导出台本', '分段'])
    assert.ok(matchesToolSearch(sample('teleprompter'), '在线工具', query), query)
})

test('fitness is discoverable by equipment, movements and traditional Chinese names', () => {
  const fitness = sample('fitness', { name: '菜包健身助手', nameEn: 'Caibao Fitness' })
  for (const query of [
    '在线工具 健身',
    '器械图鉴',
    '肌群 哑铃',
    '徒手 俯卧撑',
    '伏地挺身',
    '俯臥撐',
    '龍門架',
    '槓鈴 臥推',
    '啞鈴',
    '深蹲',
    'Ｆｉｔｎｅｓｓ',
    'push ups',
  ]) {
    assert.ok(matchesToolSearch(fitness, '在线工具', query), query)
  }
  for (const query of ['录直播', '桌面软件', '视频下载', '提词器', '浏览器插件']) {
    assert.equal(matchesToolSearch(fitness, '在线工具', query), false, query)
  }
})

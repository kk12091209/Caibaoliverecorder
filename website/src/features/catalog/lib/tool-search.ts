import type { ProductSlug } from '../../../shared/data/products'
import { browserPlugins } from '../../../shared/data/browser-plugins.ts'
import type { Work } from '../data/works'

type SearchTool = Pick<Work, 'slug' | 'name' | 'nameEn' | 'summary' | 'platforms'> & {
  description: string
}

const bilibili = ['B站', '哔哩哔哩', 'bilibili']
const douyin = ['抖音', 'douyin']
const aliases: Record<ProductSlug, string[]> = {
  'media-downloader': [
    ...douyin,
    ...bilibili,
    '小红书',
    'xiaohongshu',
    'xhs',
    '抖音短视频',
    '抖音下载',
    '抖音实况',
    '抖音图集',
    'B站下载',
    'B站分P',
    '小红书图集',
    '小红书下载',
    '图集打包',
    '图片',
    '动图',
    'GIF',
    '动态 WebP',
    '实况照片',
    'iPhone实况',
    'Live Photo',
    'MP4',
  ],
  'caibo-recorder': [...douyin, ...bilibili, '录播机', '直播录制', '录直播'],
  teleprompter: [
    '提词器',
    '提词机',
    '台本导出',
    '导出台本',
    '台本分段',
    '口播草稿',
    '录音',
    '口播录制',
  ],
  fitness: [
    '健身房',
    '健身器材',
    '健身器械',
    '肌群名称',
    '肌群名稱',
    '肌肉训练',
    '肌肉訓練',
    '人体模型',
    '人體模型',
    '动作库',
    '動作庫',
    '器械图鉴',
    '器械圖鑑',
    '徒手训练',
    '徒手訓練',
    '无器械',
    '無器械',
    '俯卧撑',
    '俯臥撐',
    '伏地挺身',
    '深蹲',
    '卷腹',
    '平板支撑',
    '平板支撐',
    '卧推',
    '臥推',
    '哑铃',
    '啞鈴',
    '杠铃',
    '槓鈴',
    '龙门架',
    '龍門架',
    'workout',
    'gym',
    'push-ups',
  ],
  'browser-plugins': [
    ...bilibili,
    'B站盲盒',
    'B站同传',
    'B站直播同传',
    'B站字幕',
    'Chrome',
    '用户脚本',
    'Tampermonkey',
    '油猴',
    '字幕翻译',
    'ElevenLabs',
    ...browserPlugins.flatMap((plugin) => [plugin.name, plugin.slug, ...plugin.tags]),
  ],
}

function normalize(text: string) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·_-]+/g, '')
}

export function matchesToolSearch(tool: SearchTool, group: string, query: string) {
  if (!query.trim()) return true
  const fields = [
    tool.name,
    tool.nameEn,
    tool.slug,
    tool.description,
    tool.summary,
    group,
    ...tool.platforms.flatMap(({ id, label }) => [id, label]),
    ...(aliases[tool.slug] ?? []),
  ].map(normalize)
  return query
    .trim()
    .split(/\s+/)
    .every((term) => {
      const keyword = normalize(term)
      return keyword && fields.some((field) => field.includes(keyword))
    })
}

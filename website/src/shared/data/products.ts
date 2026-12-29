// Ordered, serialisable product metadata. No components, large images or API clients here.
// Catalog details and lazy loaders are type-checked against these keys.
export const products = [
  {
    slug: 'media-downloader',
    name: '菜包下载助手',
    nameEn: 'Caibao Downloader',
    pose: 0,
    appPath: '/tools/downloader',
    home: {
      label: '下载助手',
      code: 'DOWNLOAD',
      description: '下载短视频和图集，实况可存照片或视频',
    },
  },
  {
    slug: 'teleprompter',
    name: '菜包口播助手',
    nameEn: 'Caibao Teleprompter',
    pose: 1,
    appPath: '/tools/teleprompter',
    home: { label: '口播助手', code: 'PROMPTER', description: '滚动提词，边读边录' },
  },
  {
    slug: 'fitness',
    name: '菜包健身助手',
    nameEn: 'Caibao Fitness',
    pose: 4,
    appPath: '/tools/fitness',
    home: {
      label: '健身助手',
      code: 'FITNESS',
      description: '按肌群找器械和徒手动作，跟着图解练习',
    },
  },
  {
    slug: 'caibo-recorder',
    name: '菜播·录包机',
    nameEn: 'Caibo Recorder',
    pose: 2,
    home: { label: '录包机', code: 'RECORDER', description: '自动录直播，边录边剪' },
  },
  { slug: 'browser-plugins', name: '浏览器插件合集', nameEn: 'Browser Tools', pose: 3 },
] as const

export type Product = (typeof products)[number]
export type ProductSlug = Product['slug']
type OnlineProduct = Extract<Product, { appPath: string }>
export type ToolSlug = OnlineProduct['slug']
const bySlug = new Map<string, Product>(products.map((product) => [product.slug, product]))

export function productFor(slug: string) {
  return bySlug.get(slug)
}

export const shortcuts = products.flatMap((product) => {
  if (!('home' in product)) return []
  return [
    {
      ...product.home,
      slug: product.slug,
      pose: product.pose,
      href: 'appPath' in product ? product.appPath : '/works/' + product.slug,
    },
  ]
})
const online = products.filter((p): p is OnlineProduct => 'appPath' in p)
export function matchTool(path: string) {
  const normalized = path.endsWith('/') ? path.slice(0, -1) : path
  return online.find((item) => item.appPath === normalized)
}

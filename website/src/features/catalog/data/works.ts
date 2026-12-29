import { products, type ProductSlug } from '../../../shared/data/products'
import { fitnessStats } from '../../../shared/data/fitness-stats.generated'
import { recorderImage, teleprompterImage } from './product-images'
import browserPluginsImage from '../../../assets/products/browser-plugins.svg'
import { browserPlugins } from '../../../shared/data/browser-plugins'

export type PlatformId = 'windows' | 'macos'

export type DownloadFile = {
  id: string
  platform: PlatformId
  label: string
  format: string
  size: string
  href: string
  name?: string
  sha256?: string
  primary?: boolean
  hint: string
}

export type WorkImage = {
  src: string
  srcSet?: string
  avifSrcSet?: string
  alt: string
  width: number
  height: number
}

export type Work = {
  slug: ProductSlug
  name: string
  nameEn: string
  tagline: string
  summary: string
  featured?: boolean
  kind?: 'collection'
  appPath?: string
  showcase?: { description?: string; meta?: string; image?: WorkImage }
  screenshots?: (WorkImage & { caption: string })[]
  status: 'released' | 'preview'
  version: string
  releasedAt: string
  category: string
  github?: string
  releaseUrl?: string
  sources?: { name: string; url: string }[]
  license: string
  platforms: { id: PlatformId; label: string; requirements: string[] }[]
  downloads: DownloadFile[]
  highlights: { index: string; title: string; body: string }[]
  updates: string[]
  steps: { title: string; body: string }[]
  notes: { title: string; body: string }[]
}

export { studio } from '../../../shared/data/studio'

type ProductDetails = Omit<Work, 'slug' | 'name' | 'nameEn' | 'appPath'>
const details: Record<ProductSlug, ProductDetails> = {
  'caibo-recorder': {
    tagline: '把一场直播，收成可以回看和剪辑的作品。',
    summary: '录制 B 站和抖音直播，边录边剪。录像和剪辑数据都留在本机。',
    featured: true,
    showcase: {
      description: 'B 站、抖音直播的本地录制、回看与剪辑。',
      meta: 'Windows / macOS',
      image: {
        ...recorderImage,
        alt: '菜播·录包机操作示例：在时间轴上选择两段素材，查看音频波形和弹幕，再导出选段；示例画面不含人物。',
      },
    },
    screenshots: [
      {
        ...recorderImage,
        alt: '菜播·录包机选段界面：两段已保存的选段、音频波形、弹幕列表和导出按钮。',
        caption: '查看波形、定位弹幕，把想留下的内容选成片段。',
      },
    ],
    status: 'released',
    version: '',
    releasedAt: '',
    category: '桌面工具',
    github: 'https://github.com/kk12091209/Caibaoliverecorder',
    license: 'GPL-3.0',
    platforms: [
      {
        id: 'windows',
        label: 'Windows',
        requirements: [
          'Windows 10 / 11，64 位',
          '.NET Framework 4.7.2 或更高',
          'Microsoft Edge WebView2',
        ],
      },
      {
        id: 'macos',
        label: 'Mac',
        requirements: ['Apple 芯片（M 系列）', 'macOS 14 或更新', '暂不支持 Intel Mac'],
      },
    ],
    downloads: [
      {
        id: 'win-setup',
        platform: 'windows',
        label: 'Windows 安装包',
        format: 'EXE',
        size: '',
        href: '',
        primary: true,
        hint: '推荐。安装后可在软件里检查更新。',
      },
      {
        id: 'win-portable',
        platform: 'windows',
        label: 'Windows 便携版',
        format: '7Z',
        size: '',
        href: '',
        hint: '解压即用。便携版需要手动覆盖来更新。',
      },
      {
        id: 'mac-dmg',
        platform: 'macos',
        label: 'Mac 安装镜像',
        format: 'DMG',
        size: '',
        href: '',
        primary: true,
        hint: '打开后把应用拖进“应用程序”。',
      },
      {
        id: 'mac-zip',
        platform: 'macos',
        label: 'Mac 压缩包',
        format: 'ZIP',
        size: '',
        href: '',
        hint: '完整解压后，把 .app 拖进“应用程序”。',
      },
    ],
    highlights: [
      {
        index: '01',
        title: '开播就录',
        body: '可同时监控多个直播间，开播后自动录制。',
      },
      {
        index: '02',
        title: '边录边看',
        body: '不用等到下播，回看时就能标记片段。',
      },
      {
        index: '03',
        title: '定位片段',
        body: '看波形和弹幕密度，或按关键词、时间查找。',
      },
      {
        index: '04',
        title: '选择弹幕样式',
        body: '每段可导出纯净版、弹幕版，或同时导出两版。',
      },
    ],
    updates: [],
    steps: [
      {
        title: '按系统下载',
        body: 'Windows 运行安装包或解压便携版。Mac 将应用拖入“应用程序”。',
      },
      {
        title: '添加直播间',
        body: '粘贴直播链接或房间号。遇到同号直播间，先确认主播。',
      },
      {
        title: '回看并选段',
        body: '打开素材，拖动起止标记，点“添加选段”。',
      },
      {
        title: '导出成片',
        body: '勾选片段和导出版本，完成后从任务列表打开文件夹。',
      },
    ],
    notes: [
      {
        title: '断流重连后，弹幕会怎样？',
        body: 'B 站直播重连后，工作台会按录到的画面重新校准弹幕。确认缺少画面的部分会隐藏对应弹幕，原始 XML 仍会保留。断网期间没有收到的弹幕可能无法补回。',
      },
      {
        title: '直播还没结束，能先导出吗？',
        body: '可以。回看已录好的内容，标记并保存选段，再选择纯净版、弹幕版或同时导出两版。导出时录制会继续。',
      },
      {
        title: '文件留在本机',
        body: 'Mac 默认把成片放到“影片/菜播·录包机”，内部数据在个人资源库。Windows 默认写在程序旁边的“导出视频默认路径”。设置里可以改导出位置。',
      },
      {
        title: 'Mac 第一次打开',
        body: '当前 Mac 版有临时签名，还没有经过 Apple 公证。若系统提示无法验证开发者，到“系统设置 → 隐私与安全性”里选择“仍要打开”。不需要关闭整台电脑的安全检查。',
      },
      {
        title: '安装包与源码',
        body: '日常使用选择下面的 Windows 或 Mac 安装包即可。源码链接供开发者查看，软件内也可以检查更新。',
      },
      {
        title: '许可与来源',
        body: '录制核心来自 BililiveRecorder，整体遵循 GPL-3.0。菜播·录包机是独立的录制与剪辑工作台，不是上游的官方发行版。',
      },
    ],
  },
  teleprompter: {
    tagline: '把想说的话，留给你的节奏。',
    summary: '粘贴台本即可滚动提词。电脑和手机都能录视频或音频。',
    status: 'released',
    version: '在线使用',
    releasedAt: '2026.10.16',
    category: '在线工具',
    license: '',
    platforms: [],
    downloads: [],
    updates: [],
    showcase: {
      description: '为台本分段、安排时间，在浏览器里从容提词。',
      meta: '网页 / 手机浏览器',
      image: {
        ...teleprompterImage,
        alt: '菜包口播助手操作案例：台本分段、逐字阅读进度与本地录制，摄像头关闭，不含人物。',
      },
    },
    screenshots: [
      {
        ...teleprompterImage,
        alt: '菜包口播助手桌面工作台，左侧安排分段，中间连贯显示台词和逐字高亮，下方实时调速及本地录制。',
        caption: '连贯阅读，逐字跟上；需要时，也把声音和画面留下。',
      },
    ],
    highlights: [
      {
        index: '01',
        title: '台本分段',
        body: '按换行自动分段，也可手动选取台词、设置时间。',
      },
      {
        index: '02',
        title: '估算时长',
        body: '根据语速估算朗读时间，给出每段建议字数。',
      },
      {
        index: '03',
        title: '停顿提示',
        body: '段间空档自动倒计时，还能添加“看镜头”等动作提示。',
      },
      {
        index: '04',
        title: '本地录制',
        body: '可单独录音，也可录制视频后分开导出画面和声音。',
      },
    ],
    steps: [
      {
        title: '放入台本',
        body: '粘贴全文或带时间标记的台本。',
      },
      {
        title: '选择分段方式',
        body: '点“开始提词”直接朗读，或选“手动分段”安排时间。',
      },
      {
        title: '调整节奏',
        body: '全屏时按空格暂停或继续，用 ↑ ↓ 调速。',
      },
    ],
    notes: [
      {
        title: '退出后会保留台本吗？',
        body: '默认不保留。点“在此浏览器保存草稿”可命名保存多份台本和分段。也可导出 TXT 或 JSON，录制需另行导出。',
      },
      {
        title: '录制与保存',
        body: '开启取景不会录制。点“开始录制”后需授权麦克风。结束后可分别保存画面和声音，或打包为 ZIP。格式取决于浏览器，单次上限 256 MB。',
      },
      {
        title: '切换页面时会怎样？',
        body: '离开前台或锁屏时会暂停口播。屏幕常亮需要浏览器支持，具体是否生效会在预览下方显示。',
      },
    ],
  },
  'media-downloader': {
    tagline: '把视频和图片，按需留在手边。',
    summary: '保存抖音、B 站和小红书的作品，支持图集打包和分 P 下载。',
    status: 'released',
    version: '在线使用',
    releasedAt: '2026.10.21',
    category: '在线工具',
    license: '',
    platforms: [],
    downloads: [],
    updates: [],
    showcase: { description: '保存抖音、B 站与小红书的视频和图片。', meta: '网页 / 在线使用' },
    highlights: [
      {
        index: '01',
        title: '识别分享链接',
        body: '可以粘贴短链接、分享文字或多条链接。多条自动去重，小红书请保留完整链接。',
      },
      {
        index: '02',
        title: '挑选图片',
        body: '点开大图预览，单张保存或多选打包。实况可选照片、MP4 视频或两者。选择“iPhone 实况”会将本次所选内容打包下载，其他任务的保存方式不变。',
      },
      {
        index: '03',
        title: '批量下载分 P',
        body: '粘贴任一分 P 链接，即可选择同一投稿的其他分 P。',
      },
    ],
    steps: [
      { title: '粘贴链接', body: '单个视频可点“立即下载”。' },
      {
        title: '预览内容',
        body: '需要挑选时，点“预览内容”再勾选图片或分 P。',
      },
      {
        title: '保存文件',
        body: '动图默认保留 GIF 和动态 WebP，也可转成 GIF 或 MP4。选择“iPhone 实况”后，在“文件”中解压 ZIP，保留同目录的“保存说明.jpg”。打开实况，点顶部文件名旁的箭头，选择保存到“照片”。',
      },
    ],
    notes: [
      {
        title: '画质和水印',
        body: '抖音和小红书优先使用无水印源，作者嵌入的水印会保留。图片保留原尺寸，透明图用 PNG。视频不放大，B 站自动选择免登录可用的最高画质。',
      },
      {
        title: '临时文件',
        body: '媒体在服务器临时准备，完成后请及时保存。在有效期内，可从“最近任务”继续选图、保存或补下失败的文件。',
      },
      {
        title: '单次下载额度',
        body: '单个文件及每次下载合计最多 4 GB，每位访客最多同时处理两个任务。服务器空间不足时会提示稍后重试；内容较大时可以分批保存。',
      },
    ],
  },
  fitness: {
    tagline: '点选肌群找动作，对照图片认器材。',
    summary: '想练哪里，就在人体模型上点一下。看看手边的器械怎么用，也可以切换到徒手训练。',
    status: 'released',
    version: '在线使用',
    releasedAt: '2026.12.29',
    category: '在线工具',
    license: '',
    platforms: [],
    downloads: [],
    updates: [],
    highlights: [
      {
        index: '01',
        title: '按肌群找动作',
        body: `左右拖动人物查看正面和背面。点选 ${fitnessStats.muscles} 个肌群中的一个，查看对应的器械和徒手动作。`,
      },
      {
        index: '02',
        title: '按外观认器材',
        body: `对照 ${fitnessStats.machines} 种器材和用具的示意图，了解座椅、腿垫和握把的位置。遇到一体机，还能切换训练模式。`,
      },
      {
        index: '03',
        title: '比较不同练法',
        body: `动作库收录 ${fitnessStats.lessons} 份教学，其中 ${fitnessStats.free} 份可以徒手练习。搜“俯卧撑”就能比较宽距、窄距等变式。`,
      },
    ],
    steps: [
      {
        title: '选一个部位',
        body: '点人物上的肌群。记不清名称时，打开“肌群名称”查看标注。',
      },
      {
        title: '选一种练法',
        body: '在手机浮窗里上下滑动浏览，左右滑动切换器械和徒手训练。点浮窗外即可重新选择部位。',
      },
      {
        title: '看动作图解',
        body: '先读准备要点，再逐步查看三幅图解。点“连续演示”看完整动作，也能打开 B 站视频。',
      },
    ],
    notes: [
      {
        title: '不知道器械叫什么，怎么找？',
        body: '打开“器械图鉴”，按部位和器材类型筛选，点图放大查看。器材图由 AI 生成，实际调节方式请以现场铭牌为准。',
      },
      {
        title: '同一台器械能练不同的部位吗？',
        body: '可以。比如在“器械图鉴”中选择龙门架，就能切换训练部位，查看对应动作和滑轮位置。',
      },
      {
        title: '视频和图解为什么有时不同？',
        body: '标有“同部位训练参考”的视频可能使用其他器材或姿势。图解和视频用于了解动作，首次使用器械时可请现场教练指导。',
      },
    ],
  },
  'browser-plugins': {
    kind: 'collection',
    tagline: '给浏览器，加一点顺手的功能。',
    summary: '一些在浏览器里使用的小工具。逐个了解功能，前往插件主页，或查看并复制完整源码。',
    status: 'released',
    version: `${browserPlugins.length} 个插件`,
    releasedAt: '',
    category: '浏览器工具',
    license: '',
    showcase: {
      description: '从评论防护到直播同传，收集顺手的浏览器小工具。',
      meta: '用户脚本 / 源码可复制',
      image: {
        src: browserPluginsImage,
        width: 1280,
        height: 880,
        alt: '浏览器插件合集功能示意：评论防护、三位跟车对象和源码入口，无人物照片。',
      },
    },
    platforms: [],
    downloads: [],
    highlights: [],
    updates: [],
    steps: [],
    notes: [],
  },
}

export const works: Work[] = products.map((product) => ({
  slug: product.slug,
  name: product.name,
  nameEn: product.nameEn,
  ...('appPath' in product ? { appPath: product.appPath } : {}),
  ...details[product.slug],
}))

import type {
  DownloadFile,
  DownloadJob,
  DownloadPosts,
  MediaAsset,
  MediaResult,
  StartLookup,
  StartResult,
} from './downloader-contract'
import { containsXhsLink } from './share-platforms.ts'
import type { galleryDelivery } from './download-plan'
export { galleryDelivery, jobDelivery, usesLivePhotoGuide } from './download-plan.ts'
export type * from './downloader-contract'

const mainApi = '/api/downloader'
const xhsApi = '/api/downloader-xhs-v2'
const tokens = new Map<string, Promise<string>>()
const sessionRoutes = new Map<string, string>()
const jobRoutes = new Map<string, string>()
function remember(routes: Map<string, string>, id: string, base: string) {
  routes.set(id, base)
  if (routes.size > 256) routes.delete(routes.keys().next().value!)
}

function shareApi(text: string) {
  return containsXhsLink(text) ? xhsApi : mainApi
}

// Bound metadata exchanges only. The resolver has a 45 s budget of its own.
// Browser file transfers and server-side preparation are never timed out here.
async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const resolving = url.endsWith('/resolve') || url.endsWith('/start')
  const controller = new AbortController()
  const abort = () => controller.abort(options.signal?.reason)
  options.signal?.throwIfAborted()
  options.signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(), options.method === 'POST' ? 60000 : 20000)
  try {
    const response = await fetch(url, { ...options, signal: controller.signal })
    if (!response.headers.get('content-type')?.includes('application/json'))
      throw new Error('下载服务暂时不可用，请稍后重试。')
    const value = await response.json()
    if (!response.ok)
      throw Object.assign(new Error(value.error || '操作失败，请重试。'), {
        status: response.status,
        code: value.code,
        rejected: value.state === 'failed',
      })
    return value as T
  } catch (error) {
    options.signal?.throwIfAborted()
    if (controller.signal.aborted)
      throw new Error(resolving ? '等待解析结果超时，已保留原链接。' : '服务响应超时，请稍后再试。')
    throw error
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
  }
}
// The independent Xiaohongshu service retains its original resolve/jobs API.
export const supportsDownloadStart = (text: string) => shareApi(text) === mainApi
function rememberStart(value: StartLookup) {
  if (value.state === 'ready' || value.state === 'selection') {
    remember(sessionRoutes, value.media.sessionId, mainApi)
    if (value.job) remember(jobRoutes, value.job.id, mainApi)
  }
}

export async function getDownloadStart(id: string, signal?: AbortSignal) {
  const result = await request<StartLookup>(mainApi + '/starts/' + id, { signal })
  rememberStart(result)
  return result
}

export function prepareDownloaderSession(base = mainApi): Promise<string> {
  let token = tokens.get(base)
  if (token) return token
  token = request<{ token: string }>(base + '/config')
    .then((value) => value.token)
    .catch((error) => {
      tokens.delete(base)
      // No request body can be sent without the initial configuration.
      if (error instanceof Error) throw Object.assign(error, { rejected: true })
      throw error
    })
  tokens.set(base, token)
  return token
}

export async function mediaPost<P extends keyof DownloadPosts>(
  path: P,
  value: DownloadPosts[P]['request'],
  signal?: AbortSignal,
): Promise<DownloadPosts[P]['response']> {
  const session = 'sessionId' in value ? value.sessionId : ''
  const base =
    path === 'resolve'
      ? shareApi('text' in value ? value.text : '')
      : sessionRoutes.get(session) || jobRoutes.get(path.split('/')[1]) || mainApi
  let csrf = await prepareDownloaderSession(base)
  signal?.throwIfAborted()
  const send = () =>
    request<DownloadPosts[P]['response']>(base + '/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Downloader-Token': csrf },
      body: JSON.stringify(value),
      signal,
    })
  let result: DownloadPosts[P]['response']
  try {
    result = await send()
  } catch (error) {
    // A fresh page can sit unused longer than its admission session. Only
    // retry resolution rejected before authorization, never job mutations or
    // a network-ambiguous operation that might already have been accepted.
    const failure = error as { status?: number; code?: string }
    if (
      (path !== 'resolve' && path !== 'start') ||
      !(
        failure.status === 401 ||
        (failure.status === 403 && failure.code === 'SESSION_TOKEN_MISMATCH')
      )
    )
      throw error
    const cached = tokens.get(base)
    if (cached && (await cached) === csrf && tokens.get(base) === cached) tokens.delete(base)
    csrf = await prepareDownloaderSession(base)
    signal?.throwIfAborted()
    result = await send()
  }
  if (path === 'resolve') remember(sessionRoutes, (result as MediaResult).sessionId, base)
  if (path === 'start') rememberStart(result as StartResult)
  if (path === 'jobs' || path.endsWith('/retry'))
    remember(jobRoutes, (result as DownloadJob).id, base)
  return result
}

export async function getMediaSession(id: string, route: 'main' | 'xhs', signal: AbortSignal) {
  const base = route === 'xhs' ? xhsApi : mainApi
  const media = await request<MediaResult>(base + '/sessions/' + id, { signal })
  remember(sessionRoutes, media.sessionId, base)
  return media
}

export async function getDownloadJob(id: string, signal?: AbortSignal, route?: 'main' | 'xhs') {
  const base = route ? (route === 'xhs' ? xhsApi : mainApi) : jobRoutes.get(id) || mainApi
  const job = await request<DownloadJob>(base + '/jobs/' + id, { signal })
  remember(jobRoutes, id, base)
  return job
}

export function livePhotoHint(
  platform: 'douyin' | 'bilibili',
  mode: 'photo' | 'video' | 'both',
  hasDouyinMusic?: boolean,
) {
  if (mode === 'photo')
    return platform === 'bilibili'
      ? '保存 B 站图文中的原图，不从视频截帧。'
      : '保存抖音提供的静态照片，优先原图，缺少原图时使用展示图。不会从视频截帧。'
  const sound =
    platform === 'bilibili'
      ? '保留实况片段原声。原片无声时，导出的视频也无声。'
      : hasDouyinMusic
        ? '优先保留片段原声。片段无声时，尝试加入这条作品的配乐。'
        : '保留片段原声。未取得作品配乐，静音片段将保存为无声视频。'
  return (mode === 'both' ? '照片和视频分开保存。' : '') + sound
}

export function gallerySummary(assets: MediaAsset[]) {
  const live = assets.filter((item) => item.type === 'livePhoto').length
  const uncertain = assets.filter((item) => item.motionStatus && !item.unavailable).length
  const missing = assets.filter((item) => item.unavailable).length
  const still = assets.length - live - uncertain - missing
  if (!live && !uncertain && !missing) return `${still} 张图片`
  return [
    `共 ${assets.length} 项`,
    live && `${live} 张实况`,
    still && `${still} 张图片`,
    uncertain && `${uncertain} 项动态待确认`,
    missing && `${missing} 项暂不可用`,
  ]
    .filter(Boolean)
    .join(' · ')
}

export function galleryActionLabel(
  delivery: ReturnType<typeof galleryDelivery>,
  count: number,
  livePreview = false,
) {
  if (delivery.liveMode === 'pvt') return '保存文件（ZIP）'
  if (delivery.liveMode === 'pair') return '下载配对 ZIP'
  if (delivery.mode === 'album') return '保存到相册'
  if (count > 1 || delivery.liveMode === 'both') return '打包下载'
  if (livePreview) return delivery.liveMode === 'photo' ? '下载照片' : '下载 MP4'
  return '下载所选'
}

const audioLabels = {
  music: '已加入作品配乐',
  original: '已保留片段原声',
  silent: '片段无声，未取得作品配乐',
  unavailable: '配乐处理失败，已保留原片段',
}

export function motionAudioSummary(files: DownloadFile[]) {
  const clips = files.filter((file) => file.role === 'motion')
  if (clips.some((clip) => clip.douyinAudio)) {
    const groups = new Map<string, number[]>()
    for (const clip of clips) {
      const label = clip.douyinAudio ? audioLabels[clip.douyinAudio] : '声音未确认'
      const indices = groups.get(label) || []
      indices.push(clip.index)
      groups.set(label, indices)
    }
    if (groups.size === 1) return [...groups.keys()][0]
    return [...groups]
      .map(
        ([label, indices]) =>
          (indices.length > 5 ? `${indices.length} 项` : `第 ${indices.join('、')} 项`) + label,
      )
      .join('，')
  }
  if (!clips.length || clips.some((clip) => typeof clip.hasAudio !== 'boolean')) return ''
  const silent = clips.filter((clip) => !clip.hasAudio)
  if (!silent.length || silent.length === clips.length)
    return '动态片段' + (clips.length > 1 ? '均' : '') + (silent.length ? '无音轨' : '含音轨')
  if (silent.length <= 5)
    return '第 ' + silent.map((clip) => clip.index).join('、') + ' 项无音轨，其他动态片段含音轨'
  return `共 ${clips.length} 个动态片段，其中 ${silent.length} 个无音轨`
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export function mediaDuration(seconds = 0) {
  const total = Math.floor(seconds)
  return total >= 3600
    ? `${Math.floor(total / 3600)}:${String(Math.floor(total / 60) % 60).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
    : `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

export function saveFile(url: string, name: string) {
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
}

import type { DownloadJob } from './downloader-contract'
import type { RecentDownload } from './recent-downloads'
import { formatBytes } from './media-downloader.ts'

export type ResolveRetry =
  { kind: 'resolve'; download: boolean } | { kind: 'receipt'; entry: RecentDownload }

// A dropped /start response may hide an accepted job. Check its receipt
// instead of ever blindly creating a second download.
export function resolveRetry(
  error: unknown,
  download: boolean,
  entry?: RecentDownload,
): ResolveRetry {
  const response = error as { status?: number; rejected?: boolean } | null
  if (
    entry &&
    !response?.rejected &&
    ![400, 401, 403, 404, 409, 410, 429].includes(response?.status ?? 0)
  )
    return { kind: 'receipt', entry }
  return { kind: 'resolve', download }
}

export function missingItems(job: DownloadJob) {
  return job.status === 'failed' && !!job.failedIndices?.length
}

export function partialNotice(job: DownloadJob) {
  if (job.archive?.url) return '已打包可用文件，未完成项见 ZIP 内清单。可在下方补下失败项。'
  if (job.files.length) return '部分文件未完成，可在下方保存已有文件并补下失败项。'
  return '文件准备失败，请在下方查看原因并重试。'
}

// Only a known video source size is comparable to the bytes fetched. A ZIP,
// a muxed file or the browser's transfer uses its own byte count.
export function serverProgress(job: DownloadJob) {
  const active = job.status === 'queued' || job.status === 'running'
  const elapsed = Math.floor((job.timings?.elapsedMs ?? 0) / 1000)
  const parts = []
  if (job.bytes > 0) {
    const total = job.total >= job.bytes && job.count === 1 ? ' / ' + formatBytes(job.total) : ''
    parts.push('服务器已获取 ' + formatBytes(job.bytes) + total)
  } else if (active) parts.push(job.status === 'queued' ? '等待处理' : '等待源文件响应')
  if (job.outputBytes) parts.push('已生成文件 ' + formatBytes(job.outputBytes))
  if (job.count > 1) parts.push('已准备 ' + job.files.length + '/' + job.count + ' 个文件')
  if (job.retries) parts.push('自动重试 ' + job.retries + ' 次')
  if (active && elapsed >= 3) parts.push('已用 ' + elapsed + ' 秒')
  return parts.join(' · ')
}

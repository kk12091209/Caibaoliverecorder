import { CheckIcon } from '@radix-ui/react-icons'
import { formatBytes, motionAudioSummary } from './lib/media-downloader'
import type { DownloadView } from './useMediaDownloader'
import { serverProgress } from './lib/transfer-feedback'
const formatMilliseconds = (ms: number) =>
  ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`

export function TransferStatus({
  transferJobs,
  guideJob,
  busy,
  pending,
  retryFailed,
}: DownloadView['transfers']) {
  if (!transferJobs.length) return null
  return (
    <div className="md-transfer-status" aria-label="下载任务状态" aria-live="polite">
      {transferJobs.map((job) => (
        <div key={job.id}>
          <strong>
            {job.title && <span>{job.title}</span>}
            {job.monitoringError ||
              (job.status === 'done' ? (
                <>
                  <CheckIcon /> 服务器文件已就绪
                </>
              ) : job.status === 'failed' ? (
                job.archive && job.failedIndices?.length ? (
                  '部分文件已打包'
                ) : (
                  `下载中断 · ${job.error || '请重新尝试'}`
                )
              ) : job.status === 'cancelled' ? (
                '任务已取消'
              ) : job.recovering ? (
                '连接波动，正在自动重试…'
              ) : (
                job.phase
              ))}
          </strong>
          <span>{serverProgress(job)}</span>
          {job.status === 'done' &&
            job.id !== guideJob &&
            job.files.some((file) => file.paired) && (
              <span>
                {job.files.some((file) => file.pvt)
                  ? '在“文件”中解压 ZIP，打开实况，点顶部文件名旁的箭头 → 保存到“照片”。若没有此项，请确认“保存说明.jpg”和实况在同一文件夹，关闭预览后从该文件夹重新打开实况。多张请逐张保存。'
                  : `已生成 ${job.files.filter((file) => file.paired && file.role === 'photo').length} 对实况文件。请保留同名 JPG 和 MOV，解压后成对导入。`}
              </span>
            )}
          {job.status === 'done' &&
            job.files.length > 1 &&
            job.files.some((file) => file.role === 'motion') && (
              <span>{motionAudioSummary(job.files)}</span>
            )}
          {job.status === 'done' && job.files.length === 1 && (
            <span>
              {[
                job.files[0].type.split('/').at(-1)?.toUpperCase(),
                job.files[0].animated && '动图',
                job.files[0].width &&
                  job.files[0].height &&
                  job.files[0].width + ' × ' + job.files[0].height,
                job.files[0].duration && job.files[0].duration.toFixed(2) + ' 秒',
                job.files[0].douyinAudio
                  ? motionAudioSummary(job.files)
                  : job.files[0].type === 'video/mp4' &&
                    typeof job.files[0].hasAudio === 'boolean' &&
                    (job.files[0].hasAudio ? '含音轨' : '无音轨'),
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          )}
          {job.status === 'failed' && !!job.failedIndices?.length && (
            <div className="md-recover">
              <span>
                未完成第 {job.failedIndices.join('、')} 项
                {job.archive && job.error ? ' · ' + job.error : ''}
              </span>
              {job.archive?.url && (
                <a href={job.archive.url} download={job.archive.name}>
                  保存已完成的 ZIP
                </a>
              )}
              <button disabled={busy || pending} onClick={() => void retryFailed(job)}>
                只补下失败的 {job.failedItems?.length || job.failedIndices.length} 个文件
                {job.animationLimits?.length ? '（超限动图保留原件）' : ''}
              </button>
              {job.count > 1 && job.files.length > 0 && (
                <button disabled={busy || pending} onClick={() => void retryFailed(job, 'zip')}>
                  {job.animationLimits?.length
                    ? '保留超限动图原件，补齐 ZIP'
                    : '补齐并下载完整 ZIP'}
                </button>
              )}
              {job.files.map((file) => (
                <a key={file.id} href={file.url} download={file.name}>
                  保存第 {file.index} 项 ·{' '}
                  {file.type === 'video/quicktime'
                    ? 'MOV'
                    : file.type.split('/').at(-1)?.toUpperCase()}
                </a>
              ))}
            </div>
          )}
          {job.browser && (
            <span>
              {job.browser.state === 'failed'
                ? '浏览器传输中断，可重试下载'
                : job.browser.state === 'cancelled'
                  ? '浏览器传输已停止'
                  : `已传给浏览器 ${formatBytes(job.browser.bytes)}`}
              {!!job.browser.retries && ` · 传输重试 ${job.browser.retries} 次`}
            </span>
          )}
          {(job.startMs !== undefined ||
            job.resolveMs !== undefined ||
            job.timings ||
            job.browser) && (
            <details>
              <summary>下载用时</summary>
              {job.startMs !== undefined && (
                <span>解析并创建任务 {formatMilliseconds(job.startMs)}</span>
              )}
              {job.resolveMs !== undefined && <span>解析 {formatMilliseconds(job.resolveMs)}</span>}
              {job.jobRequestMs !== undefined && (
                <span>创建任务 {formatMilliseconds(job.jobRequestMs)}</span>
              )}
              {job.timings?.firstReadyMs != null && (
                <span>服务器开始提供文件 {formatMilliseconds(job.timings.firstReadyMs)}</span>
              )}
              {job.timings?.stages?.sourceOpen && (
                <span>连接音视频源 {formatMilliseconds(job.timings.stages.sourceOpen.workMs)}</span>
              )}
              {job.timings?.stages?.download && (
                <span>获取源文件累计 {formatMilliseconds(job.timings.stages.download.workMs)}</span>
              )}
              {job.timings?.stages?.mux && (
                <span>合并音画 {formatMilliseconds(job.timings.stages.mux.workMs)}</span>
              )}
              {job.timings?.stages?.archive && (
                <span>打包 {formatMilliseconds(job.timings.stages.archive.workMs)}</span>
              )}
              {job.status === 'done' && job.timings && (
                <span>服务器处理总用时 {formatMilliseconds(job.timings.elapsedMs)}</span>
              )}
              {job.browser?.firstDataMs != null && (
                <span>浏览器开始接收 {formatMilliseconds(job.browser.firstDataMs)}</span>
              )}
              {job.browser?.firstMiBMs != null && (
                <span>浏览器收到首 MB {formatMilliseconds(job.browser.firstMiBMs)}</span>
              )}
              {job.browser?.state === 'done' && (
                <span>浏览器接收总用时 {formatMilliseconds(job.browser.elapsedMs)}</span>
              )}
            </details>
          )}
        </div>
      ))}
    </div>
  )
}

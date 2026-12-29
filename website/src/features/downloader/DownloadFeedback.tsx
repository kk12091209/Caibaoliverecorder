import { useEffect, useState } from 'react'
import { Cross2Icon, DownloadIcon } from '@radix-ui/react-icons'
import type { DownloadView } from './useMediaDownloader'

// Keep the waiting clock local so a slow link doesn't re-render the entire
// downloader or keep a timer running after cancellation.
function WaitHint() {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const began = performance.now()
    const timer = setInterval(
      () => setSeconds(Math.floor((performance.now() - began) / 1000)),
      5000,
    )
    return () => clearInterval(timer)
  }, [])
  if (seconds < 4) return null
  return (
    <p>
      已等待 {seconds} 秒 ·{' '}
      {seconds >= 15 ? '响应较慢，停止等待后会保留原链接' : '正在等待平台响应'}
    </p>
  )
}

export function DownloadFeedback({
  error,
  setError,
  notice,
  retryEntry,
  retryAction,
  retryResolve,
  recent,
  busy,
  pending,
  retryDownload,
  partsJob,
  partsSession,
  sessionId,
  download,
  preparingFile,
}: DownloadView['feedback']) {
  return (
    <>
      {error && (
        <div role="alert" className="md-error">
          <Cross2Icon aria-hidden="true" />
          <span>{error}</span>
          {retryAction && (
            <button type="button" disabled={busy || pending} onClick={retryResolve}>
              {retryAction.kind === 'receipt'
                ? '查看原任务'
                : retryAction.download
                  ? '重试下载'
                  : '重新解析'}
            </button>
          )}
          <button aria-label="关闭提示" onClick={() => setError('')}>
            <Cross2Icon />
          </button>
        </div>
      )}
      {notice && (
        <div className="md-handoff-notice" role="status">
          <span>{notice}</span>
          {retryEntry && recent.some((row) => row.id === retryEntry.id) && (
            <button disabled={busy || pending} onClick={() => void retryDownload(retryEntry)}>
              {retryEntry.kind === 'start' ? '查看原任务' : '重新发起下载'}
            </button>
          )}
        </div>
      )}
      {partsJob?.downloads && (
        <div className="md-part-downloads" aria-label="分 P 下载文件">
          {partsJob.downloads.map((part) => (
            <div key={part.index}>
              <span>
                <strong>P{part.index}</strong>
                <small>
                  {part.ready
                    ? '文件已就绪'
                    : partsJob.status === 'failed'
                      ? '准备失败'
                      : partsJob.status === 'cancelled'
                        ? '已取消'
                        : part.streaming
                          ? '正在边合并边传输'
                          : '等待处理'}
                </small>
              </span>
              {['failed', 'cancelled'].includes(partsJob.status) && !part.ready ? (
                partsSession && partsSession === sessionId ? (
                  <button disabled={pending} onClick={() => void download([part.index])}>
                    重试 P{part.index}
                  </button>
                ) : (
                  <small>请重新提交原链接并选择 P{part.index}</small>
                )
              ) : (
                <a href={part.url} download={part.name}>
                  单独下载 P{part.index}
                </a>
              )}
            </div>
          ))}
        </div>
      )}
      {busy && (
        <div className="md-loading" role="status">
          <span className="md-loader" />
          <DownloadIcon aria-hidden="true" />
          <h2>{preparingFile || pending ? '正在准备下载' : '正在读取作品'}</h2>
          <WaitHint />
        </div>
      )}
    </>
  )
}

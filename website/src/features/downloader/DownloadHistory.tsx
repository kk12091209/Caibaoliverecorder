import { DownloadIcon, PlayIcon, ImageIcon } from '@radix-ui/react-icons'
import type { DownloadView } from './useMediaDownloader'

export function DownloadHistory({
  busy,
  pending,
  hasResult,
  error,
  recent,
  clearHistory,
  retryDownload,
}: DownloadView['history']) {
  return (
    <>
      {!busy && !hasResult && !error && recent.length === 0 && (
        <div className="md-empty">
          <p>
            <PlayIcon /> 视频直接保存
          </p>
          <p>
            <ImageIcon /> 图片与实况可多选
          </p>
          <p>
            <DownloadIcon /> 分 P 批量下载
          </p>
        </div>
      )}

      {recent.length > 0 && (
        <section className="md-recent" aria-label="最近任务">
          <div className="md-recent-heading">
            <h2>最近任务</h2>
            <button disabled={busy || pending} onClick={clearHistory}>
              清除记录
            </button>
          </div>
          <p>本浏览器最多保留 6 条记录，文件过期后需要重新解析。</p>
          <ul>
            {recent.map((entry) => (
              <li key={entry.id}>
                <span>{entry.title}</span>
                <button disabled={busy || pending} onClick={() => void retryDownload(entry)}>
                  {entry.kind === 'start'
                    ? '查看任务'
                    : entry.kind === 'session'
                      ? '继续选择'
                      : entry.album
                        ? '继续保存'
                        : '继续下载'}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}

import { useEffect, useRef, useState } from 'react'
import { Cross2Icon, DownloadIcon, ReloadIcon } from '@radix-ui/react-icons'
import {
  formatBytes,
  motionAudioSummary,
  getDownloadJob,
  type DownloadJob,
  type DownloadFile,
} from './lib/media-downloader'
import {
  ALBUM_BATCH_BYTES,
  albumBatch,
  albumShareCount,
  fetchAlbumFiles,
  rememberAlbumGroup,
  restoreAlbumGroup,
} from './lib/media-save'
import './album-save.css'

type AlbumProps = {
  job: DownloadJob
  onClose: () => void
  onRetryFailed?: (indices: number[], job: DownloadJob) => void
}

export function AlbumSaveDialog(props: AlbumProps) {
  return <AlbumSession key={props.job.id} {...props} />
}

function AlbumSession({ job: initialJob, onClose, onRetryFailed }: AlbumProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [job, setJob] = useState(initialJob)
  const [pollError, setPollError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const pending = job.status === 'queued' || job.status === 'running'
  const failed = job.failedIndices || []
  useEffect(() => {
    const previous = document.activeElement as HTMLElement
    dialog.current?.showModal()
    return () => previous?.focus()
  }, [])
  useEffect(() => {
    if (!pending) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let failures = 0
    const poll = async () => {
      try {
        const updated = await getDownloadJob(job.id, abort.signal)
        if (abort.signal.aborted) return
        failures = 0
        setJob(updated)
        if (['queued', 'running'].includes(updated.status))
          timer = setTimeout(() => void poll(), 900)
      } catch (reason) {
        if (!abort.signal.aborted && ++failures <= 3)
          timer = setTimeout(() => void poll(), 900 * failures)
        else if (!abort.signal.aborted)
          setPollError(reason instanceof Error ? reason.message : '未能更新后续文件状态。')
      }
    }
    timer = setTimeout(() => void poll(), 900)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [job.id, pending, refresh])
  return (
    <dialog
      ref={dialog}
      className="md-album-dialog"
      aria-labelledby="album-title"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="md-album-heading">
        <h2 id="album-title">保存到相册</h2>
        <button autoFocus aria-label="关闭相册保存" onClick={onClose}>
          <Cross2Icon />
        </button>
      </div>
      {pending && !pollError && (
        <p role="status">
          {job.recovering ? '连接波动，正在自动重试' : job.phase || '服务器正在准备文件'} · 已准备{' '}
          {job.files.length} / {job.count}
          {job.bytes > 0 && ' · 已获取 ' + formatBytes(job.bytes)}
        </p>
      )}
      {pollError && (
        <div className="md-album-issue">
          <p role="alert">{pollError}</p>
          <button
            onClick={() => {
              setPollError('')
              setRefresh((n) => n + 1)
            }}
          >
            重新查询进度
          </button>
        </div>
      )}
      {job.files.length > 0 && <AlbumGroups job={job} />}
      {(job.status === 'failed' || failed.length > 0) && (
        <div className="md-album-issue">
          <p role="alert">
            {job.error || '部分文件准备失败。'}
            {!!failed.length && '未完成第 ' + failed.join('、') + ' 项。'}
            {job.files.length > 0 && '请先保存已准备好的文件。'}
            {(!onRetryFailed || !failed.length) && '其余文件请重新选择后重试。'}
          </p>
          {!!onRetryFailed && failed.length > 0 && (
            <button onClick={() => onRetryFailed(failed, job)}>
              只重试失败的 {failed.length} 项
              {job.animationLimits?.length ? '（超限动图保留原件）' : ''}
            </button>
          )}
        </div>
      )}
      {job.status === 'cancelled' && <p role="alert">任务已取消，请重新选择文件。</p>}
    </dialog>
  )
}

// A running job can append files while the share menu is open. Freeze the
// current group, including its end, until the user explicitly moves on.
function AlbumGroups({ job }: { job: DownloadJob }) {
  const [{ start, batch }, setGroup] = useState(() => restoreAlbumGroup(job.id, job.files))
  const cache = useRef(new Map<string, File>())
  function move(position: number) {
    const rest = position > start ? batch.slice(position - start) : []
    const next = rest.length ? rest : albumBatch(job.files, position)
    if (!next.length) return
    if (!rest.length) cache.current.clear()
    setGroup({ start: position, batch: next })
  }
  return (
    <ShareGroup
      key={batch[0].id}
      job={job}
      start={start}
      batch={batch}
      cache={cache.current}
      move={move}
    />
  )
}

function ShareGroup({
  job,
  start,
  batch,
  cache,
  move,
}: {
  job: DownloadJob
  start: number
  batch: DownloadFile[]
  cache: Map<string, File>
  move: (position: number) => void
}) {
  const total = batch.reduce((n, f) => n + f.bytes, 0)
  const available =
    typeof navigator.share === 'function' && typeof navigator.canShare === 'function'
  const large = total > ALBUM_BATCH_BYTES
  const [attempt, setAttempt] = useState(0)
  const [files, setFiles] = useState<File[]>([])
  const [bytes, setBytes] = useState(0)
  const [unsupported, setUnsupported] = useState(false)
  const [busy, setBusy] = useState(available && !large)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const count = unsupported ? 1 : files.length || batch.length
  const visible = batch.slice(0, count)
  const next = start + count
  const fallback = !available || large || unsupported
  const firstId = batch[0].id,
    lastId = batch[count - 1].id
  useEffect(() => {
    rememberAlbumGroup(job.id, firstId, lastId)
  }, [job.id, firstId, lastId])

  function prepareShare(data: File[], rejected = false) {
    const shareCount = albumShareCount(
      data,
      (group) => navigator.canShare({ files: group }),
      rejected,
    )
    setUnsupported(!shareCount)
    setFiles(data.slice(0, shareCount))
    setStatus(shareCount < data.length ? '这组文件不能一起分享，已按顺序拆分。' : '文件已就绪。')
  }

  useEffect(() => {
    if (!available || large) return
    const abort = new AbortController()
    setBusy(true)
    setBytes(0)
    setError('')
    setStatus('正在将文件传到此设备…')
    void fetchAlbumFiles(
      batch,
      abort.signal,
      (received) => {
        if (!abort.signal.aborted) setBytes(received)
      },
      cache,
    )
      .then((data) => {
        if (!abort.signal.aborted) prepareShare(data)
      })
      .catch((reason) => {
        if (abort.signal.aborted) return
        setStatus('')
        setError(reason instanceof Error ? reason.message : '文件准备失败，请重试。')
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false)
      })
    return () => abort.abort()
  }, [batch, attempt, available, large, cache])

  async function share() {
    if (!files.length || busy) return
    setError('')
    setBusy(true)
    try {
      // Keep this call within a new click. Returning from the share sheet is
      // not proof of saving, so neither return nor cancellation advances us.
      await navigator.share({ files })
      setStatus('已返回网页，请到相册确认。仍可再次打开保存菜单。')
    } catch (reason) {
      if (reason && typeof reason === 'object' && 'name' in reason && reason.name === 'AbortError')
        setStatus('已关闭系统菜单，文件仍然可用，可以再次打开。')
      else if (files.length > 1) prepareShare(files, true)
      else {
        setStatus('')
        setError('系统保存菜单未能打开，请重试或直接下载文件。')
      }
    } finally {
      setBusy(false)
    }
  }

  const links = (
    <div className="md-album-files">
      {visible.map((file) => (
        <a key={file.id} href={file.url} download={file.name}>
          <DownloadIcon /> 下载文件 {file.index}
          {file.role === 'photo' ? ' 静态照片' : file.role === 'motion' ? ' 动态片段' : ''}
          {' · '}
          {file.name.split('.').pop()?.toUpperCase()} · {formatBytes(file.bytes)}
        </a>
      ))}
    </div>
  )

  return (
    <>
      {job.count > 1 && (
        <p className="md-album-progress">
          本组 {start + 1}
          {count > 1 && '–' + next} / {job.count} 个文件
        </p>
      )}
      {visible.some((f) => f.type === 'video/mp4') && (
        <p className="md-album-format">
          MP4 存为视频，不会生成 iPhone 实况照片。{motionAudioSummary(visible)}
        </p>
      )}
      {fallback ? (
        <p className="md-album-help">
          {!available
            ? '当前浏览器不支持文件分享，可用 Safari 打开。'
            : large
              ? '文件较大（' + formatBytes(total) + '）。'
              : '系统菜单不支持分享此文件。'}
          请先下载到“文件”，再点“共享”尝试保存到相册。
        </p>
      ) : (
        <>
          {busy && !files.length && (
            <progress value={bytes} max={total} aria-label="传到此设备的进度" />
          )}
          {status && (
            <p role="status">
              {status}
              {busy && !files.length && ' ' + formatBytes(bytes) + ' / ' + formatBytes(total)}
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {error && !files.length ? (
            <button className="md-primary" onClick={() => setAttempt((n) => n + 1)}>
              <ReloadIcon /> 仅重试未传完的 {batch.length - cache.size} 个文件
            </button>
          ) : (
            <button
              className="md-primary"
              disabled={!files.length || busy}
              onClick={() => void share()}
            >
              {busy ? <ReloadIcon className="md-spin" /> : <DownloadIcon />} 打开系统保存菜单
              {count > 1 && '（' + count + ' 个）'}
            </button>
          )}
          <p className="md-album-foot">
            在系统菜单中选择“存储图像”或“储存视频”。网页无法确认相册是否保存成功。
          </p>
        </>
      )}
      {fallback || error ? (
        links
      ) : (
        <details className="md-album-other">
          <summary>单独下载文件</summary>
          {links}
        </details>
      )}
      {(next < job.files.length || start > 0) && (
        <div className="md-album-nav">
          {start > 0 && (
            <button disabled={busy} onClick={() => move(0)}>
              回到首组
            </button>
          )}
          {next < job.files.length && (
            <button disabled={busy} onClick={() => move(next)}>
              确认后到下一组
            </button>
          )}
        </div>
      )}
    </>
  )
}

import { useRef, useState } from 'react'
import { DownloadIcon, FileTextIcon, TrashIcon } from '@radix-ui/react-icons'
import { Modal } from './Modal'
import type { LocalScript } from '../hooks/useLocalScript'
import { draftName, exportScript, importScriptFile, type DraftEntry } from '../model/local-drafts'
import type { Draft } from '../model/teleprompter'

export function ScriptLibrary({
  local,
  open,
  blocked,
}: {
  local: LocalScript
  open: (draft: Draft) => void
  blocked: boolean
}) {
  const [deleting, setDeleting] = useState<DraftEntry | null>(null)
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  return (
    <div className="tp-library">
      <div className="tp-start-row">
        <span>
          {local.entries.length
            ? '本地草稿 · ' + local.entries.length
            : '可导入本工具导出的 JSON 草稿'}
        </span>
        <label className="tp-draft-import">
          <input
            ref={input}
            data-blocked={blocked}
            type="file"
            accept=".json,application/json"
            disabled={blocked || reading}
            onChange={async (e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (!file) return
              setReading(true)
              try {
                if (file.size > 5 * 1024 * 1024) throw new Error()
                const next = importScriptFile(await file.text())
                if (input.current && input.current.dataset.blocked === 'false') open(next)
              } catch {
                setError('无法读取文件。请选择本工具导出的 JSON 草稿，大小不超过 5 MB。')
              } finally {
                setReading(false)
              }
            }}
          />
          {reading ? '正在读取…' : '导入草稿'}
        </label>
      </div>
      {error && (
        <p className="tp-error" role="alert">
          {error}
        </p>
      )}
      {!!local.entries.length && (
        <ul className="tp-draft-list">
          {local.entries.map((entry) => (
            <li key={entry.key}>
              <div>
                <strong title={entry.title}>{entry.title}</strong>
                {!entry.unreadable && (
                  <small>
                    {entry.count} 段 ·{' '}
                    {entry.updated
                      ? new Date(entry.updated).toLocaleString('zh-CN', { hour12: false })
                      : '旧版草稿'}
                  </small>
                )}
              </div>
              <button
                type="button"
                disabled={blocked || reading || entry.unreadable}
                onClick={() => {
                  const next = local.restore(entry)
                  if (next) open(next)
                }}
              >
                恢复草稿
              </button>
              <button
                type="button"
                className="tp-icon"
                aria-label={'删除草稿 ' + entry.title}
                onClick={() => setDeleting(entry)}
              >
                <TrashIcon />
              </button>
            </li>
          ))}
        </ul>
      )}
      {blocked && local.entries.length > 0 && <small>清空输入框后可恢复其他草稿。</small>}
      {deleting && (
        <Modal title="删除这份本地草稿？" close={() => setDeleting(null)}>
          <div className="tp-modal-content">
            <p className="tp-draft-warning">
              将删除「{deleting.title}」及其分段，其他草稿不受影响。删除后无法恢复。
            </p>
          </div>
          <footer className="tp-modal-footer">
            <button type="button" onClick={() => setDeleting(null)}>
              取消
            </button>
            <button
              type="button"
              className="tp-primary"
              onClick={() => {
                void local.remove(deleting)
                setDeleting(null)
              }}
            >
              确认删除
            </button>
          </footer>
        </Modal>
      )}
    </div>
  )
}

function download(draft: Draft, kind: Parameters<typeof exportScript>[1]) {
  const { name, text, mime } = exportScript(draft, kind)
  const url = URL.createObjectURL(new Blob([text], { type: mime + ';charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 60000)
}

export function ScriptFiles({
  local,
  draft,
  update,
  reset,
  pause,
  locked,
}: {
  local: LocalScript
  draft: Draft
  update: (value: Draft) => void
  reset: () => void
  pause: () => void
  locked: boolean
}) {
  const [dialog, setDialog] = useState<'save' | 'export' | null>(null)
  const [name, setName] = useState('')
  const [failure, setFailure] = useState(false)

  return (
    <div className="tp-session-note">
      {local.active && (
        <span className="tp-draft-state" role="status">
          <strong title={local.active.title}>{local.active.title}</strong>
          {local.forksOnEdit ? '编辑将自动另存副本' : local.saved ? '已存到此浏览器' : '尚未保存'}
        </span>
      )}
      <button
        type="button"
        disabled={locked}
        onClick={() => {
          pause()
          setName(draftName(draft).slice(0, 94) + (local.active ? ' 副本' : ''))
          setFailure(false)
          setDialog('save')
        }}
      >
        <FileTextIcon /> {local.active ? '另存为' : '在此浏览器保存草稿'}
      </button>
      <button
        type="button"
        disabled={locked}
        onClick={() => {
          pause()
          setDialog('export')
        }}
      >
        <DownloadIcon /> 导出台本
      </button>
      <button type="button" disabled={locked} onClick={reset}>
        切换台本
      </button>
      {dialog === 'save' && (
        <Modal
          title={local.active ? '另存为新草稿' : '在此浏览器保存草稿'}
          close={() => setDialog(null)}
        >
          <form
            className="tp-draft-form"
            onSubmit={(e) => {
              e.preventDefault()
              if (!name.trim()) return
              const next = { ...draft, title: name.trim() }
              if (!local.saveAs(next)) {
                setFailure(true)
                return
              }
              update(next)
              setDialog(null)
            }}
          >
            <div className="tp-modal-content">
              <label className="tp-save-name">
                草稿名称
                <input
                  autoFocus
                  required
                  maxLength={100}
                  value={name}
                  placeholder="给这份台本起个名字"
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <p>此后的修改会自动保存在这份草稿里。同名草稿会分别保留。录音和视频需单独保存。</p>
              {failure && (
                <p role="alert" className="tp-error">
                  {local.error}
                </p>
              )}
            </div>
            <footer className="tp-modal-footer">
              <button type="button" onClick={() => setDialog(null)}>
                取消
              </button>
              <button className="tp-primary" disabled={!name.trim()}>
                保存草稿
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {dialog === 'export' && (
        <Modal title="导出台本" close={() => setDialog(null)}>
          <div className="tp-modal-content tp-draft-exports">
            <button type="button" onClick={() => download(draft, 'json')}>
              完整草稿 · JSON<small>包含原文、语速、分段和动作提示，可重新导入</small>
            </button>
            <button
              type="button"
              disabled={!draft.source}
              onClick={() => download(draft, 'source')}
            >
              台本原文 · TXT<small>保留粘贴的原文，包含尚未分段的文字</small>
            </button>
            <button
              type="button"
              disabled={!draft.segments.length}
              onClick={() => download(draft, 'segments')}
            >
              分段台词 · TXT<small>按朗读顺序导出修改后的台词、起止时间和停顿提示</small>
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}

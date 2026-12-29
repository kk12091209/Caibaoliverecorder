import { useState } from 'react'
import { importScript, MAX_SCRIPT_LENGTH, type Draft, type Segment } from '../model/teleprompter'
import { Modal } from './Modal'

export function ScriptDialog({
  draft,
  close,
  save,
}: {
  draft: Draft
  close: () => void
  save: (source: string, segments: Segment[]) => void
}) {
  const [text, setText] = useState(draft.source)
  const [error, setError] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  return (
    <Modal title="粘贴台本" close={close} dirty={text !== draft.source}>
      <div className="tp-modal-content">
        <textarea
          aria-label="台本原文"
          className="tp-script-input"
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setError('')
          }}
          placeholder="粘贴全文或带时间标记的台本"
        />
        <div className={`tp-script-count${text.length > MAX_SCRIPT_LENGTH ? ' tp-error' : ''}`}>
          {text.length} / {MAX_SCRIPT_LENGTH} 字符
        </div>
        {text.length > MAX_SCRIPT_LENGTH && (
          <p role="alert" className="tp-error">
            台本超过 1 万字符，请删减后保存；粘贴内容未被截断。
          </p>
        )}
        {draft.segments.length > 0 && (
          <label className="tp-check">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            替换原文并清除当前分段
          </label>
        )}
        {error && (
          <p role="alert" className="tp-error">
            {error}
          </p>
        )}
      </div>
      <footer className="tp-modal-footer">
        <button type="button" onClick={close}>
          取消
        </button>
        <button
          type="button"
          className="tp-primary"
          disabled={
            text.length > MAX_SCRIPT_LENGTH ||
            !text.trim() ||
            (draft.segments.length > 0 && !confirmed)
          }
          onClick={() => {
            try {
              const result = importScript(text)
              save(result.source, result.segments)
            } catch (problem) {
              setError((problem as Error).message)
            }
          }}
        >
          使用这份台本
        </button>
      </footer>
    </Modal>
  )
}

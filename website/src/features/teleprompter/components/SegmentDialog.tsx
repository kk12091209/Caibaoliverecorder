import { useMemo, useRef, useState } from 'react'
import {
  countCharacters,
  MAX_PAUSE_NOTE,
  MAX_SCRIPT_LENGTH,
  MAX_TIME,
  readingSeconds,
  recommendedCount,
  sourceRuns,
  speechText,
  validateSegment,
  type Draft,
  type Segment,
} from '../model/teleprompter'
import { SourceText } from './SourceText'
import { BoundedNumber, TimeField } from './NumberFields'
import { Modal } from './Modal'
import { useSegmentContent } from '../hooks/useSegmentContent'

export function SegmentDialog({
  draft,
  edit,
  kind,
  close,
  save,
  setRate,
}: {
  draft: Draft
  edit?: Segment
  kind: 'speech' | 'pause'
  close: () => void
  save: (segment: Segment, text?: string, append?: boolean) => void
  setRate: (rate: number) => void
}) {
  const [sourceOpen, setSourceOpen] = useState(false)
  const [start, setStart] = useState(
    edit?.start ?? Math.max(0, ...draft.segments.map((s) => s.end)),
  )
  const [end, setEnd] = useState(
    edit?.end ?? Math.max(0, ...draft.segments.map((s) => s.end)) + (kind === 'pause' ? 20 : 30),
  )

  const [note, setNote] = useState(edit?.kind === 'pause' ? (edit.note ?? '') : '')
  const [error, setError] = useState('')

  // crypto.randomUUID is unavailable when previewing over local HTTP.
  const [id] = useState(
    () => edit?.id ?? crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-'),
  )

  const {
    content,
    selection,
    selectionIssue,
    sourceRef,
    chooseRange,
    rememberEdit,
    rememberInput,
    changeText,
    detachSelection,
    startSelection,
    clearIssue,
  } = useSegmentContent(draft, edit, id, sourceOpen, setError)
  const selectedText = content.text
  const initial = useRef({ start, end, note, selectedText, selection }).current
  const dirty =
    initial.start !== start ||
    initial.end !== end ||
    initial.note !== note ||
    initial.selectedText !== selectedText ||
    initial.selection?.from !== selection?.from ||
    initial.selection?.to !== selection?.to
  const duration = end - start
  const selectedCount = countCharacters(selectedText)
  const recommended = recommendedCount(duration, draft.rate)
  const append = kind === 'speech' && !edit && !selection
  const resultingLength = append
    ? draft.source.length + (draft.source ? 2 : 0) + selectedText.length
    : draft.source.length
  const spokenLength = draft.segments.reduce(
    (total, segment) =>
      total +
      (segment.kind === 'speech' && segment.id !== edit?.id
        ? speechText(draft.source, segment).length
        : 0),
    selectedText.length,
  )
  const textUnchanged = edit?.kind === 'speech' && selectedText === speechText(draft.source, edit)
  const textTooLong = Math.max(resultingLength, spokenLength) > MAX_SCRIPT_LENGTH && !textUnchanged
  const freeCharacters = useMemo(
    () =>
      sourceRuns(
        draft.source,
        draft.segments.filter((segment) => segment.id !== edit?.id),
      )
        .filter((run) => !run.segment)
        .reduce((total, run) => total + countCharacters(run.text), 0),
    [draft.source, draft.segments, edit?.id],
  )
  const makeSegment = (): Segment =>
    kind === 'pause'
      ? { id, kind, start, end, ...(note.trim() ? { note: note.trim() } : {}) }
      : {
          id,
          kind,
          start,
          end,
          from:
            selection?.from ??
            (edit?.kind === 'speech' ? edit.from : draft.source.length + (draft.source ? 2 : 0)),
          to: selection?.to ?? (edit?.kind === 'speech' ? edit.to : resultingLength),
          text: selectedText,
          sourceMap: content.sourceMap,
        }

  function commit() {
    const segment = makeSegment()
    const problem = validateSegment(
      append ? { id, kind: 'pause', start, end } : segment,
      draft.source,
      draft.segments,
    )
    if (problem) {
      setError(problem)
      return
    }
    if (kind === 'speech' && (!selectedCount || textTooLong || selectionIssue)) return
    try {
      save(segment, kind === 'speech' ? selectedText : undefined, append)
    } catch (problem) {
      setError((problem as Error).message)
    }
  }
  return (
    <Modal
      title={kind === 'pause' ? (edit ? '编辑停顿' : '添加停顿') : edit ? '编辑分段' : '添加一段'}
      wide={sourceOpen}
      close={close}
      dirty={dirty}
      popPane={sourceOpen ? () => setSourceOpen(false) : undefined}
    >
      <div className={`tp-composer-body${sourceOpen ? ' with-source' : ''}`}>
        <section className="tp-composer-fields">
          <div className="tp-time-grid">
            <TimeField
              label="开始时间"
              value={start}
              onChange={(value) => {
                setStart(value)
                setError('')
              }}
            />
            <TimeField
              label="结束时间"
              value={end}
              onChange={(value) => {
                setEnd(value)
                setError('')
              }}
            />
          </div>
          <div className="tp-duration">
            <span>
              本段时长 <b>{Math.max(0, duration)} 秒</b>
            </span>
            <div>
              <button
                type="button"
                onClick={() => {
                  setEnd(Math.max(start + 1, end - 5))
                  setError('')
                }}
              >
                − 5 秒
              </button>
              <button
                type="button"
                onClick={() => {
                  setEnd(Math.min(MAX_TIME, end + 5))
                  setError('')
                }}
              >
                + 5 秒
              </button>
            </div>
          </div>
          {kind === 'speech' ? (
            <>
              <div className="tp-reference tp-reference-summary" aria-live="polite">
                <span>
                  建议约 <b>{recommended}</b> 字
                </span>
                <span>
                  当前 <b>{selectedCount}</b> 字
                </span>
              </div>
              <label className="tp-spoken-editor">
                本段口播文字
                <textarea
                  aria-label="本段口播文字"
                  value={selectedText}
                  placeholder="直接填写这一段，或从原文选取……"
                  onBeforeInput={(event) =>
                    rememberInput(event.currentTarget, (event.nativeEvent as InputEvent).inputType)
                  }
                  onKeyDown={(event) =>
                    rememberEdit(
                      event.currentTarget,
                      event.key === 'Delete'
                        ? 'deleteContentForward'
                        : event.key === 'Backspace'
                          ? 'deleteContentBackward'
                          : undefined,
                    )
                  }
                  onPaste={(event) => rememberEdit(event.currentTarget)}
                  onCut={(event) => rememberEdit(event.currentTarget)}
                  onChange={(event) => changeText(event.target.value)}
                />
                {textTooLong && (
                  <small role="alert" className="tp-error">
                    台本合计超过 1 万字符，请删减后保存。
                  </small>
                )}
              </label>
              <div className="tp-composer-source-actions">
                {draft.source && (
                  <button
                    type="button"
                    aria-expanded={sourceOpen}
                    onClick={() => {
                      setSourceOpen(!sourceOpen)
                      clearIssue()
                    }}
                  >
                    {sourceOpen ? '收起原文' : '从原文选取'}
                  </button>
                )}
                {!edit && selection && (
                  <button type="button" onClick={detachSelection}>
                    改为新增文字
                  </button>
                )}
                <span>
                  {content.sourceMap.some((index) => index !== null) ? '原文选段' : '新增文字'}
                </span>
              </div>
              <label className="tp-rate">
                口播语速{' '}
                <span>
                  <BoundedNumber
                    label="口播语速"
                    min={60}
                    max={500}
                    value={draft.rate}
                    onChange={setRate}
                  />{' '}
                  字/分钟
                </span>
                <small>预计朗读约 {readingSeconds(selectedText, draft.rate)} 秒</small>
              </label>
            </>
          ) : (
            <label className="tp-pause-editor">
              动作提示 <span>选填，不作为朗读正文</span>
              <textarea
                aria-label="停顿动作提示"
                value={note}
                maxLength={MAX_PAUSE_NOTE}
                rows={3}
                placeholder="例如：拿起产品，展示侧面；微笑看向镜头。"
                onChange={(event) => setNote(event.target.value)}
              />
              <small>
                {note.length} / {MAX_PAUSE_NOTE}
              </small>
            </label>
          )}
          {error && (
            <p role="alert" className="tp-error">
              {error}
            </p>
          )}
          {selectionIssue && (
            <p role="alert" className="tp-error">
              {selectionIssue}
            </p>
          )}
        </section>
        {sourceOpen && (
          <section
            className="tp-source-pane tp-composer-source"
            onPointerDownCapture={startSelection}
          >
            <div className="tp-source-label">
              <strong>{'菜包口播助手'}</strong>
              <small>
                {edit
                  ? '本段可重新选取，其他分段已锁定'
                  : freeCharacters
                    ? '选取未分配的连续文字'
                    : '原文已全部分配，可以直接填写新段内容。'}
              </small>
            </div>
            <SourceText
              draft={draft}
              sourceRef={sourceRef}
              editingId={edit?.id}
              select={chooseRange}
            />
          </section>
        )}
      </div>
      <footer className="tp-modal-footer">
        <button type="button" onClick={close}>
          取消
        </button>
        <button
          type="button"
          className="tp-primary"
          disabled={kind === 'speech' && (!selectedCount || textTooLong || !!selectionIssue)}
          onClick={commit}
        >
          {kind === 'pause' ? (edit ? '保存停顿' : '添加停顿') : edit ? '保存分段' : '添加分段'}
        </button>
      </footer>
    </Modal>
  )
}

import { useMemo } from 'react'
import {
  CopyIcon,
  FileTextIcon,
  PauseIcon,
  Pencil1Icon,
  PlusIcon,
  TrashIcon,
} from '@radix-ui/react-icons'
import {
  formatTime,
  speechText,
  allocatedCharacterCount,
  countCharacters,
  type Draft,
  type Cue,
} from '../model/teleprompter'
import type { SegmentEditor } from '../hooks/useSegmentEditor'
import { ReorderHandle } from './ReorderHandle'

export function SegmentList({
  draft,
  cues,
  current,
  playing,
  editingLocked,
  setInspectId,
  editor,
}: {
  draft: Draft
  cues: Cue[]
  current?: Cue
  playing: boolean
  editingLocked: boolean
  setInspectId: (id: string | null) => void
  editor: SegmentEditor
}) {
  const { dialog, order } = editor
  const { swapId, swapTarget } = order
  const fullCount = useMemo(() => countCharacters(draft.source), [draft.source])
  const allocated = useMemo(() => allocatedCharacterCount(draft), [draft])
  return (
    <aside className="tp-segments tp-panel">
      <div className="tp-panel-title">
        <h2>
          <FileTextIcon /> 台本分段
        </h2>
        <span>{cues.length} 段</span>
      </div>
      <div className="tp-source-actions">
        <button
          type="button"
          disabled={editingLocked}
          onClick={() => editor.open({ kind: 'source' })}
        >
          粘贴台本
        </button>
        <button type="button" onClick={() => void editor.copyTemplate()}>
          <CopyIcon /> 复制模板
        </button>
      </div>
      <div className="tp-sort-notice" role="status">
        {swapId ? (
          <>
            <span>再选一段交换，时长不变</span>
            <button type="button" onClick={order.cancelSwap}>
              取消
            </button>
          </>
        ) : order.canUndo ? (
          <>
            <span>已交换，时间已更新</span>
            <button type="button" disabled={editingLocked} onClick={order.undo}>
              撤销
            </button>
          </>
        ) : (
          <span>长按手柄交换分段</span>
        )}
      </div>
      <div className="tp-segment-list">
        {cues.map((cue, index) => (
          <div
            data-sort-id={cue.automatic ? undefined : cue.id}
            className={`tp-segment ${cue.id === current?.id ? 'is-selected' : ''} ${cue.kind === 'pause' ? 'is-pause' : ''} ${playing && current?.id === cue.id ? 'is-playing' : ''} ${swapId === cue.id ? 'is-swapping' : ''} ${swapTarget === cue.id && swapId !== cue.id ? 'is-swap-target' : ''}`}
            key={cue.id}
          >
            <button
              type="button"
              className="tp-segment-main"
              onPointerEnter={(e) => {
                if (e.pointerType !== 'touch') setInspectId(cue.id)
              }}
              onPointerLeave={() => setInspectId(null)}
              onFocus={() => setInspectId(cue.id)}
              onBlur={() => setInspectId(null)}
              disabled={editingLocked || Boolean(swapId && cue.automatic)}
              onClick={() => editor.choose(cue)}
            >
              <div>
                <span>
                  {cue.kind === 'pause' ? <PauseIcon /> : String(index + 1).padStart(2, '0')}
                </span>
                <strong>
                  {cue.kind === 'pause' ? `停顿 ${cue.end - cue.start} 秒` : `第 ${index + 1} 段`}
                </strong>
                {cue.automatic && <small>自动</small>}
              </div>
              <time>
                {formatTime(cue.start)} — {formatTime(cue.end)}
              </time>
              {cue.kind === 'speech' ? (
                <p>{speechText(draft.source, cue)}</p>
              ) : cue.note ? (
                <p className="tp-segment-note">
                  <span>动作提示</span>
                  {cue.note}
                </p>
              ) : (
                <p className="tp-segment-note tp-segment-note-empty">添加动作提示</p>
              )}
            </button>
            <div className="tp-segment-actions">
              {!cue.automatic && (
                <ReorderHandle
                  label={`长按交换第 ${index + 1} 段顺序`}
                  active={swapId === cue.id}
                  disabled={editingLocked || Boolean(dialog)}
                  lift={() => order.lift(cue.id)}
                  hover={order.hover}
                  drop={(target) => order.exchange(cue.id, target)}
                />
              )}
              <button
                type="button"
                aria-label={
                  cue.kind === 'pause'
                    ? `编辑 ${formatTime(cue.start)} 停顿提示`
                    : `编辑 ${formatTime(cue.start)} 分段`
                }
                disabled={editingLocked}
                onClick={() => editor.open({ kind: 'edit', segment: cue })}
              >
                <Pencil1Icon />
              </button>
              {!cue.automatic && (
                <button
                  type="button"
                  aria-label={`删除 ${formatTime(cue.start)} 分段`}
                  disabled={editingLocked}
                  onClick={() => editor.askDelete(cue)}
                >
                  <TrashIcon />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      {cues.length === 0 && <p className="tp-empty">暂无分段</p>}
      <div className="tp-add-actions">
        <button
          type="button"
          className="tp-add"
          disabled={editingLocked}
          onClick={() => editor.open({ kind: 'speech' })}
        >
          <PlusIcon /> 添加一段
        </button>
        <button
          type="button"
          disabled={editingLocked}
          onClick={() => editor.open({ kind: 'pause' })}
        >
          添加停顿
        </button>
      </div>
      <div className="tp-library-foot">
        <p>
          全文 {fullCount} 字 · 已分配 {allocated} 字
        </p>
      </div>
    </aside>
  )
}

import { useMemo } from 'react'
import { PlayIcon } from '@radix-ui/react-icons'
import type { LocalScript } from '../hooks/useLocalScript'
import {
  formatTime,
  quickScript,
  importScript,
  MAX_SCRIPT_LENGTH,
  sampleDraft,
  type Draft,
} from '../model/teleprompter'
import { ScriptLibrary } from './ScriptFiles'

export function QuickStart({
  text,
  setText,
  draft,
  local,
  enter,
  openRecording,
}: {
  text: string
  setText: (text: string) => void
  draft: Draft
  local: LocalScript
  enter: (draft: Draft, play?: boolean) => void
  openRecording: () => void
}) {
  const prepared = useMemo(() => {
    if (!text.trim()) return null
    try {
      return quickScript(text, draft.rate)
    } catch (problem) {
      return (problem as Error).message
    }
  }, [text, draft.rate])

  return (
    <section className="tp-start tp-panel" data-response="script">
      <div className="tp-start-row">
        <h2>快速开始</h2>
        <button disabled={!!text} onClick={() => setText(sampleDraft().source)}>
          填入示例
        </button>
      </div>
      <textarea
        aria-label="台本原文"
        placeholder="输入或粘贴台本，换行自动分段"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="tp-start-row">
        <span>
          {text.length} / {MAX_SCRIPT_LENGTH} 字符
        </span>
        {prepared && typeof prepared !== 'string' && (
          <span>
            {prepared.segments.length} 段 · 预计 {formatTime(prepared.segments.at(-1)!.end)}
          </span>
        )}
      </div>
      {typeof prepared === 'string' && (
        <p role="alert" className="tp-error">
          {prepared}
        </p>
      )}
      <div className="tp-start-row tp-start-actions">
        <div className="tp-intent" aria-hidden="true">
          <span>{text ? '逐段安排台词和停顿' : '进入工作台，自选录音或录像'}</span>
          <span>按换行自动分段并开始提词</span>
        </div>
        <button
          disabled={!!text && (!prepared || typeof prepared === 'string')}
          onClick={() => {
            if (!text) openRecording()
            enter(text ? { ...draft, ...importScript(text) } : draft)
          }}
        >
          {text ? '手动分段' : '无台本录制'}
        </button>
        <button
          className="tp-primary"
          disabled={!prepared || typeof prepared === 'string'}
          onClick={() => {
            if (prepared && typeof prepared !== 'string') enter({ ...draft, ...prepared }, true)
          }}
        >
          <PlayIcon /> 开始提词
        </button>
      </div>
      <p className="tp-start-privacy">台本默认不保存 · 提词无需相机或麦克风</p>
      <ScriptLibrary local={local} open={enter} blocked={Boolean(text)} />
    </section>
  )
}

import { useMemo } from 'react'
import type { Playback } from '../hooks/usePlayback'
import { formatTime, speechText, type Cue } from '../model/teleprompter'

export function Timeline({
  playback,
  cues,
  current,
  inspecting,
  setInspectId,
  total,
  editingLocked,
  source,
}: {
  playback: Playback
  cues: Cue[]
  current?: Cue
  inspecting?: Cue
  setInspectId: (id: string | null) => void
  total: number
  editingLocked: boolean
  source: string
}) {
  const { seek } = playback
  // Elapsed time changes every frame. The track only changes at cue boundaries or on inspection.
  const markers = useMemo(
    () =>
      cues.map((cue) => (
        <button
          key={cue.id}
          type="button"
          disabled={editingLocked}
          title={`${cue.kind === 'pause' ? '停顿' : '朗读'} ${formatTime(cue.start)} — ${formatTime(cue.end)}`}
          aria-label={`跳转到 ${formatTime(cue.start)}`}
          onPointerEnter={(e) => {
            if (e.pointerType !== 'touch') setInspectId(cue.id)
          }}
          onPointerLeave={() => setInspectId(null)}
          onFocus={() => setInspectId(cue.id)}
          onBlur={() => setInspectId(null)}
          data-inspecting={inspecting?.id === cue.id || undefined}
          className={`${cue.kind === 'pause' ? 'is-pause' : ''} ${cue.id === current?.id ? 'is-current' : ''}`}
          style={{ flexGrow: cue.end - cue.start }}
          onClick={() => seek(cue.start)}
        />
      )),
    [cues, current, editingLocked, inspecting, seek, setInspectId],
  )
  return (
    <>
      <div data-no-back className="tp-timeline" aria-label="分段时间轴">
        {markers}
      </div>
      <label data-no-back className="tp-seek">
        <span className="tp-sr-only">播放进度（秒）</span>
        <input
          type="range"
          min="0"
          max={total || 1}
          step="0.1"
          value={playback.elapsed}
          disabled={editingLocked || !total}
          onChange={(event) => playback.seek(Number(event.target.value))}
        />
      </label>
      <div className="tp-preview-foot">
        {inspecting ? (
          <span className="tp-segment-hint">
            {formatTime(inspecting.start)} – {formatTime(inspecting.end)}　
            {inspecting.kind === 'speech'
              ? speechText(source, inspecting)
              : inspecting.note || '停顿'}
          </span>
        ) : (
          <span>进度按时间估算</span>
        )}
        <span>{playback.wake}</span>
      </div>
    </>
  )
}

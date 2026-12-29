import {
  PauseIcon,
  PlayIcon,
  ResetIcon,
  TrackNextIcon,
  TrackPreviousIcon,
} from '@radix-ui/react-icons'
import type { Playback } from '../hooks/usePlayback'
import type { Preview } from '../hooks/usePreview'
import { formatTime, type Cue } from '../model/teleprompter'
import { adjacentCue } from '../model/workspace'

export function PlaybackControls({
  playback,
  cues,
  total,
  editingLocked,
  playDisabled,
  togglePlayback,
  preview,
}: {
  playback: Playback
  cues: Cue[]
  total: number
  editingLocked: boolean
  playDisabled: boolean
  togglePlayback: () => void
  preview: Pick<Preview, 'appearance' | 'setAppearance'>
}) {
  const { appearance, setAppearance } = preview
  return (
    <>
      <div className="tp-transport">
        <span className="tp-clock">
          {formatTime(playback.elapsed)} <small>/ {formatTime(total)}</small>
        </span>
        <div className="tp-play-actions">
          <button
            type="button"
            className="tp-icon"
            aria-label="上一段"
            disabled={editingLocked || total === 0}
            onClick={() => playback.seek(adjacentCue(cues, playback.elapsed, 'previous'))}
          >
            <TrackPreviousIcon />
          </button>
          <button
            type="button"
            className="tp-play"
            aria-label={playback.playing ? '暂停口播' : '开始口播'}
            disabled={playDisabled}
            onClick={togglePlayback}
          >
            {playback.playing ? <PauseIcon /> : <PlayIcon />}
          </button>
          <button
            type="button"
            className="tp-icon"
            aria-label="下一段"
            disabled={editingLocked || total === 0}
            onClick={() => playback.seek(adjacentCue(cues, playback.elapsed, 'next'))}
          >
            <TrackNextIcon />
          </button>
        </div>
        <button
          type="button"
          className="tp-reset"
          disabled={editingLocked || total === 0}
          onClick={() => playback.seek(0)}
        >
          <ResetIcon /> 从头开始
        </button>
      </div>
      <div className="tp-reading-controls">
        <div className="tp-live-font">
          <span>字号</span>
          <button
            type="button"
            aria-label="缩小提词字号"
            disabled={appearance.font <= 16}
            onClick={() =>
              setAppearance((value) => ({
                ...value,
                font: Math.max(16, value.font - 2),
              }))
            }
          >
            −
          </button>
          <input
            aria-label="提词字号"
            type="range"
            min="16"
            max="72"
            value={appearance.font}
            onChange={(event) =>
              setAppearance((value) => ({
                ...value,
                font: Number(event.target.value),
              }))
            }
          />
          <output>{appearance.font}</output>
          <button
            type="button"
            aria-label="放大提词字号"
            disabled={appearance.font >= 72}
            onClick={() =>
              setAppearance((value) => ({
                ...value,
                font: Math.min(72, value.font + 2),
              }))
            }
          >
            +
          </button>
        </div>
        <div className="tp-live-pace">
          <span>朗读速度</span>
          <button
            type="button"
            aria-label="降低朗读速度"
            disabled={playback.rate <= 0.5}
            onClick={() => playback.setRate(playback.rate - 0.1)}
          >
            −
          </button>
          <input
            type="range"
            aria-label="实时朗读速度"
            min="0.5"
            max="2"
            step="0.1"
            value={playback.rate}
            onChange={(event) => playback.setRate(Number(event.target.value))}
          />
          <output>{playback.rate.toFixed(1)}×</output>
          <button
            type="button"
            aria-label="提高朗读速度"
            disabled={playback.rate >= 2}
            onClick={() => playback.setRate(playback.rate + 0.1)}
          >
            +
          </button>
        </div>
      </div>
    </>
  )
}

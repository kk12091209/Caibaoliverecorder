import { PauseIcon, PlayIcon, StopIcon } from '@radix-ui/react-icons'
import type { Capture } from '../hooks/useCapture'
import type { Playback } from '../hooks/usePlayback'
import type { Preview } from '../hooks/usePreview'
import type { RecordingTransport } from '../hooks/useRecordingTransport'
import { defaultAppearance, promptTextMetrics } from '../model/prompt-style'
import { formatTime, type Cue } from '../model/teleprompter'
import { Camera } from './Camera'
import { ContinuousReader } from './ContinuousReader'
import { PromptOverlay } from './PromptOverlay'
import { PlaybackControls } from './PlaybackControls'
import { Timeline } from './Timeline'

export function PromptPreview({
  preview,
  capture,
  playback,
  source,
  cues,
  transport,
  editingLocked,
  dialogOpen,
  current,
  total,
  inspecting,
  setInspectId,
}: {
  preview: Preview
  capture: Capture
  playback: Playback
  source: string
  cues: Cue[]
  transport: RecordingTransport
  editingLocked: boolean
  dialogOpen: boolean
  current?: Cue
  total: number
  inspecting?: Cue
  setInspectId: (id: string | null) => void
}) {
  const {
    previewRef,
    immersive,
    focusMode,
    mirror,
    setMirror,
    adjusting,
    setAdjusting,
    appearance,
    setAppearance,
    theme,
  } = preview
  const { pauseRecording, resumeRecording, stopRecording, togglePlayback } = transport
  return (
    <section
      className={`tp-preview-column${immersive ? ' tp-focus' : ''}${mirror ? ' tp-mirror' : ''}`}
      data-back-surface={immersive ? 'focus' : undefined}
      aria-label="口播预览"
      ref={previewRef}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (!immersive || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          focusMode(false)
          return
        }
        if ((e.target as HTMLElement).closest('input,select,textarea,dialog')) return
        if (e.code === 'Space') {
          e.preventDefault()
          if (!e.repeat) previewRef.current?.querySelector<HTMLButtonElement>('.tp-play')?.click()
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault()
          playback.setRate(playback.rate + (e.key === 'ArrowUp' ? 0.1 : -0.1))
        }
      }}
    >
      <div className="tp-preview-label">
        <h2>口播预览</h2>
        <div className="tp-preview-tools">
          <button aria-pressed={mirror} onClick={() => setMirror(!mirror)}>
            文字镜像
          </button>
          <button onClick={() => focusMode(!immersive)}>
            {immersive ? '退出全屏' : '全屏提词'}
          </button>
          <button
            type="button"
            disabled={editingLocked}
            aria-pressed={adjusting}
            onClick={() => setAdjusting(!adjusting)}
          >
            {adjusting ? '锁定位置' : '调整位置'}
          </button>
          <button
            type="button"
            disabled={editingLocked}
            aria-pressed={appearance.narrow}
            onClick={() =>
              setAppearance((value) => ({
                ...value,
                narrow: !value.narrow,
              }))
            }
          >
            窄条
          </button>
          <button
            type="button"
            disabled={editingLocked}
            onClick={() => {
              setAppearance(defaultAppearance())
              setAdjusting(false)
            }}
          >
            复位
          </button>
        </div>
        <span>
          {!cues.length
            ? '未开始'
            : playback.playing
              ? playback.countdown
                ? '准备开始'
                : '正在口播'
              : playback.elapsed >= total && total > 0
                ? '已完成'
                : '已暂停'}
        </span>
      </div>
      <div
        className={`tp-stage${capture.enabled ? ' has-camera' : ''}`}
        style={{
          minHeight: promptTextMetrics(appearance.font).normalMinHeight,
        }}
      >
        <Camera capture={capture} />
        <PromptOverlay
          rect={appearance.narrow ? { ...appearance.rect, y: appearance.stripY } : appearance.rect}
          font={appearance.font}
          narrow={appearance.narrow}
          editing={adjusting}
          change={(rect) =>
            setAppearance((value) =>
              value.narrow ? { ...value, stripY: rect.y } : { ...value, rect },
            )
          }
        >
          <ContinuousReader
            cues={cues}
            source={source}
            elapsed={playback.elapsed}
            playing={playback.playing && !playback.countdown}
            seekRevision={playback.seekRevision}
            narrow={appearance.narrow}
            font={appearance.font}
            opacity={appearance.backgroundOpacity}
            textOpacity={appearance.textOpacity}
            theme={theme}
          />
        </PromptOverlay>
        {playback.countdown && (
          <div className="tp-countdown" aria-live="assertive">
            {playback.countdown}
          </div>
        )}
        {capture.status === 'recording' || capture.status === 'paused' ? (
          <div className="tp-stage-record">
            <span>
              {capture.status === 'recording' ? '录制中' : '已暂停'} · {formatTime(capture.elapsed)}
            </span>
            <button
              type="button"
              aria-label={capture.status === 'recording' ? '暂停本次录制' : '继续本次录制'}
              onClick={capture.status === 'recording' ? pauseRecording : resumeRecording}
            >
              {capture.status === 'recording' ? <PauseIcon /> : <PlayIcon />}
            </button>
            <button type="button" aria-label="结束本次录制" onClick={stopRecording}>
              <StopIcon />
              结束
            </button>
          </div>
        ) : (
          <span className="tp-local-label">本地取景与录制 · 不上传</span>
        )}
      </div>

      <PlaybackControls
        playback={playback}
        cues={cues}
        total={total}
        editingLocked={editingLocked}
        playDisabled={
          total === 0 ||
          dialogOpen ||
          capture.status === 'requesting' ||
          capture.status === 'stopping'
        }
        togglePlayback={togglePlayback}
        preview={preview}
      />
      <Timeline
        playback={playback}
        cues={cues}
        current={current}
        inspecting={inspecting}
        setInspectId={setInspectId}
        total={total}
        editingLocked={editingLocked}
        source={source}
      />

      {immersive && <small className="tp-keys">空格 播放 / 暂停　↑ ↓ 调速　Esc 退出</small>}
    </section>
  )
}

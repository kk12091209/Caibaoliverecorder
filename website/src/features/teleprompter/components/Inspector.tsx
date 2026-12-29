import { Pencil1Icon } from '@radix-ui/react-icons'
import type { Capture } from '../hooks/useCapture'
import type { Preview } from '../hooks/usePreview'
import type { SegmentEditor } from '../hooks/useSegmentEditor'
import type { RecordingTransport } from '../hooks/useRecordingTransport'
import {
  countCharacters,
  formatTime,
  speechText,
  type Draft,
  type Cue,
} from '../model/teleprompter'
import { PromptColors } from './PromptColors'
import { RecordingControls } from './RecordingControls'
import { BoundedNumber } from './NumberFields'
import { useTutorialCamera } from './TutorialCamera'

const PANELS = ['提词', '外观', '录制'] as const
export type InspectorPanel = (typeof PANELS)[number]

export function Inspector({
  draft,
  capture,
  transport,
  preview,
  editor,
  panel,
  setPanel,
  activeSegment,
  hasScript,
  canSync,
  editingLocked,
  withCountdown,
  setWithCountdown,
  backToStart,
}: {
  draft: Draft
  capture: Capture
  transport: RecordingTransport
  preview: Pick<Preview, 'appearance' | 'setAppearance'>
  editor: Pick<SegmentEditor, 'open' | 'setRate'>
  panel: InspectorPanel
  setPanel: (value: InspectorPanel) => void
  activeSegment?: Cue
  hasScript: boolean
  canSync: boolean
  editingLocked: boolean
  withCountdown: boolean
  setWithCountdown: (value: boolean) => void
  backToStart: () => void
}) {
  const tutorial = useTutorialCamera()
  const { appearance, setAppearance } = preview
  const {
    startRecording,
    pauseRecording,
    resumeRecording,
    stopRecording,
    syncRecording,
    setSyncRecording,
  } = transport
  return (
    <aside className="tp-inspector tp-panel">
      <div className="tp-tabs">
        {PANELS.map((name) => (
          <button key={name} aria-pressed={panel === name} onClick={() => setPanel(name)}>
            {name}
          </button>
        ))}
      </div>
      <div hidden={panel !== '录制'}>
        <RecordingControls
          capture={capture}
          start={(mode) => void startRecording(mode)}
          pause={pauseRecording}
          resume={resumeRecording}
          stop={stopRecording}
          sync={syncRecording}
          setSync={setSyncRecording}
          canSync={canSync}
        />
      </div>
      <div hidden={panel !== '提词'}>
        <label className="tp-setting">
          口播语速参考
          <span>
            <BoundedNumber
              label="默认口播语速"
              min={60}
              max={500}
              value={draft.rate}
              disabled={editingLocked}
              onChange={editor.setRate}
            />{' '}
            字/分钟
          </span>
        </label>
        <p className="tp-setting-note">用于估算字数，不改变分段时长。</p>
      </div>
      <div hidden={panel !== '外观'}>
        <label className="tp-setting">
          文字不透明度 <b>{appearance.textOpacity}%</b>
          <input
            aria-label="文字不透明度"
            type="range"
            min="0"
            max="100"
            step="5"
            value={appearance.textOpacity}
            onChange={(event) =>
              setAppearance((value) => ({
                ...value,
                textOpacity: Number(event.target.value),
              }))
            }
          />
        </label>
        <label className="tp-setting">
          提词背景 <b>{appearance.backgroundOpacity}%</b>
          <input
            aria-label="提词背景不透明度"
            type="range"
            min="0"
            max="100"
            step="5"
            value={appearance.backgroundOpacity}
            onChange={(event) =>
              setAppearance((value) => ({
                ...value,
                backgroundOpacity: Number(event.target.value),
              }))
            }
          />
        </label>
        <PromptColors appearance={appearance} setAppearance={setAppearance} />
      </div>
      <div hidden={panel !== '提词'}>
        {tutorial && (
          <div className="tp-tutorial-setting">
            <strong>图片演示</strong>
            <p>使用图片代替摄像头画面。</p>
            <label className="tp-check">
              <input
                type="checkbox"
                aria-label="演示录制使用麦克风"
                checked={tutorial.microphone}
                disabled={capture.active}
                onChange={(event) => tutorial.setMicrophone(event.target.checked)}
              />
              录制时使用麦克风
            </label>
            <small>
              {tutorial.microphone
                ? '开始录制时会请求麦克风授权。'
                : '演示录制为静音，摄像头不会启用。'}
            </small>
          </div>
        )}
        <label className="tp-check">
          <input
            type="checkbox"
            checked={withCountdown}
            disabled={editingLocked}
            onChange={(event) => setWithCountdown(event.target.checked)}
          />
          开始前倒数 3 秒
        </label>
        {activeSegment && (
          <div className="tp-selected-info">
            <span className="tp-eyebrow">当前选段</span>
            <strong>
              {formatTime(activeSegment.start)} — {formatTime(activeSegment.end)}
            </strong>
            <p>
              时长 {activeSegment.end - activeSegment.start} 秒
              {activeSegment.kind === 'speech'
                ? ` · ${countCharacters(speechText(draft.source, activeSegment))} 字`
                : ''}
            </p>
            <button
              type="button"
              disabled={editingLocked}
              onClick={() => editor.open({ kind: 'edit', segment: activeSegment })}
            >
              {activeSegment.kind === 'pause' ? '编辑停顿提示' : '编辑分段'} <Pencil1Icon />
            </button>
          </div>
        )}
      </div>
      {(panel === '录制' || capture.active || capture.unsaved) && (
        <p className="tp-privacy">录制不自动保存，请在离开前导出。</p>
      )}
      {!hasScript && !capture.active && <button onClick={backToStart}>返回快速开始</button>}
    </aside>
  )
}

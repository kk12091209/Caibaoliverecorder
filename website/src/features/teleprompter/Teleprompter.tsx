import { useEffect, useMemo, useRef, useState } from 'react'
import { useBackLayer } from '../../shared/mobile/back'
import { ToolHeader } from '../../shared/ui/ToolHeader'
import { StudioBuddy } from '../../shared/ui/studio/StudioBuddy'
import { QuickStart } from './components/QuickStart'
import { SegmentList } from './components/SegmentList'
import { PromptPreview } from './components/PromptPreview'
import { Inspector, type InspectorPanel } from './components/Inspector'
import { EditingDialogs } from './components/EditingDialogs'
import { RecordingDialogs } from './components/RecordingDialogs'
import { ScriptFiles } from './components/ScriptFiles'
import { TUTORIAL_CAMERA_ENABLED, TutorialCameraProvider } from './components/TutorialCamera'
import { usePlayback } from './hooks/usePlayback'
import { useCapture } from './hooks/useCapture'
import { useLocalScript } from './hooks/useLocalScript'
import { usePreview } from './hooks/usePreview'
import { useSegmentEditor } from './hooks/useSegmentEditor'
import { useRecordingTransport } from './hooks/useRecordingTransport'
import { buildCues, cueAt, type Draft } from './model/teleprompter'
import './teleprompter.css'
import './workspace.css'

function emptyDraft(): Draft {
  return { schema: 1, title: '', source: '', rate: 220, segments: [] }
}

export function TeleprompterPage() {
  return TUTORIAL_CAMERA_ENABLED ? (
    <TutorialCameraProvider>
      <TeleprompterWorkspace />
    </TutorialCameraProvider>
  ) : (
    <TeleprompterWorkspace />
  )
}

function TeleprompterWorkspace() {
  const [draft, setDraft] = useState(emptyDraft)
  const [welcome, setWelcome] = useState(true)
  const [text, setText] = useState('')
  const [panel, setPanel] = useState<InspectorPanel>('提词')

  const local = useLocalScript(draft)

  const startInput = useRef<{ draft: Draft; text: string } | null>(null)
  function enter(next: Draft, play = false) {
    startInput.current = text ? { draft: next, text } : null
    setDraft(next)
    setText('')
    setWelcome(false)
    if (play) autoPlay.current = true
    else if (!next.segments.length)
      requestAnimationFrame(() => {
        if (window.matchMedia('(max-width:1150px)').matches)
          document
            .querySelector(next.source ? '.tp-segments' : '.tp-inspector')
            ?.scrollIntoView({ block: 'start' })
      })
  }
  const autoPlay = useRef(false)

  const [withCountdown, setWithCountdown] = useState(true)
  const [message, setMessage] = useState('')
  const [inspectId, setInspectId] = useState<string | null>(null)

  const cues = useMemo(() => buildCues(draft.segments), [draft.segments])
  const total = cues.at(-1)?.end ?? 0
  const hasScript = Boolean(draft.source.trim() || draft.segments.length)
  const capture = useCapture((hasScript && !local.saved) || Boolean(text.trim()))
  const playback = usePlayback(cues, capture.status === 'recording')

  const editingLocked = playback.playing || capture.active
  const current = cueAt(cues, playback.elapsed)
  const preview = usePreview(playback.playing, editingLocked)
  const transport = useRecordingTransport(
    capture,
    playback,
    total,
    preview.previewRef,
    withCountdown,
  )
  const editor = useSegmentEditor(draft, setDraft, playback, total, editingLocked, setMessage)
  const { immersive } = preview

  const inspecting =
    inspectId && !capture.active && !immersive
      ? cues.find((cue) => cue.id === inspectId)
      : undefined
  useEffect(() => {
    if (autoPlay.current && total) {
      autoPlay.current = false
      playback.play(withCountdown)
    }
  }, [total, playback.play, withCountdown])

  useEffect(() => {
    document.title = '菜包口播助手 · 菜包宇宙'
  }, [])

  const [recordingGuard, setRecordingGuard] = useState(false)
  useEffect(() => {
    if (!capture.active) setRecordingGuard(false)
  }, [capture.active])
  useBackLayer(welcome ? 0 : 1, () => leaveWorkspace(true), 10)

  function backToStart() {
    leaveWorkspace(false)
  }
  function leaveWorkspace(restoreInput: boolean) {
    if (capture.active) {
      setRecordingGuard(true)
      return
    }
    playback.pause()
    if (capture.unsaved) {
      capture.setShowSave(true)
      setMessage('请先保存本次录制，再切换台本。')
      return
    }
    // Returning from a plain read-through restores the exact original text,
    // including timing markers. Imported or edited sessions keep their guard.
    const restore =
      restoreInput && startInput.current?.draft === draft ? startInput.current.text : ''
    if (
      !restore &&
      !local.saved &&
      hasScript &&
      !window.confirm('当前台本尚未保存，切换后会丢失这次修改。仍要切换吗？')
    )
      return
    capture.closeCamera()
    playback.seek(0)
    playback.dismissNotice()
    local.detach()
    startInput.current = null
    setText(restore)
    setPanel('提词')
    setDraft(emptyDraft())
    editor.order.resetOrder()
    setMessage('')
    setWelcome(true)
    window.scrollTo(0, 0)
  }

  return (
    <div
      className="tp-app teleprompter"
      data-reading={playback.playing || capture.active || immersive || undefined}
    >
      <ToolHeader info="/works/teleprompter" />
      <main className="tp-main">
        <div className={welcome ? 'tp-heading studio-heading' : 'tp-heading'}>
          <div>
            {welcome && <small className="studio-index">02 / PROMPTER</small>}
            <h1>
              菜包<span>口播助手</span>
            </h1>
            {welcome && <p>粘贴台本，自动分段。边看提词，边录视频或音频。</p>}
          </div>
          {welcome && <StudioBuddy slug="teleprompter" />}
          {!welcome && hasScript && (
            <ScriptFiles
              local={local}
              draft={draft}
              update={setDraft}
              locked={capture.active}
              pause={playback.pause}
              reset={backToStart}
            />
          )}
        </div>
        {local.error && (
          <p role="alert" className="tp-error">
            {local.error}
          </p>
        )}
        {(message || playback.notice) && (
          <div className="tp-notice" role="status">
            {message || playback.notice}
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => {
                setMessage('')
                playback.dismissNotice()
              }}
            >
              ×
            </button>
          </div>
        )}
        {welcome ? (
          <QuickStart
            text={text}
            setText={setText}
            draft={draft}
            local={local}
            enter={enter}
            openRecording={() => setPanel('录制')}
          />
        ) : (
          <div data-back-surface="" className="tp-workspace">
            <SegmentList
              draft={draft}
              cues={cues}
              current={current}
              playing={playback.playing}
              editingLocked={editingLocked}
              setInspectId={setInspectId}
              editor={editor}
            />
            <PromptPreview
              preview={preview}
              capture={capture}
              playback={playback}
              source={draft.source}
              cues={cues}
              transport={transport}
              editingLocked={editingLocked}
              dialogOpen={Boolean(editor.dialog)}
              current={current}
              total={total}
              inspecting={inspecting}
              setInspectId={setInspectId}
            />
            <Inspector
              draft={draft}
              capture={capture}
              transport={transport}
              preview={preview}
              editor={editor}
              panel={panel}
              setPanel={setPanel}
              activeSegment={current}
              hasScript={hasScript}
              canSync={total > 0}
              editingLocked={editingLocked}
              withCountdown={withCountdown}
              setWithCountdown={setWithCountdown}
              backToStart={backToStart}
            />
          </div>
        )}
      </main>
      <RecordingDialogs
        capture={capture}
        recordingGuard={recordingGuard}
        closeGuard={() => setRecordingGuard(false)}
      />
      <EditingDialogs draft={draft} editor={editor} />
    </div>
  )
}

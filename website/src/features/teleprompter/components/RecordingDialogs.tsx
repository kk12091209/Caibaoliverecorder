import type { Capture } from '../hooks/useCapture'
import { Modal } from './Modal'
import { SaveRecording } from './SaveRecording'

export function RecordingDialogs({
  capture,
  recordingGuard,
  closeGuard,
}: {
  capture: Capture
  recordingGuard: boolean
  closeGuard: () => void
}) {
  return (
    <>
      {capture.showSave && capture.result && (
        <SaveRecording
          result={capture.result}
          close={() => capture.setShowSave(false)}
          saved={() => {
            capture.markSaved()
            capture.setShowSave(false)
          }}
        />
      )}
      {recordingGuard && capture.active && capture.blocker.state !== 'blocked' && (
        <Modal title="录制尚未结束" close={closeGuard}>
          <div className="tp-modal-content">
            <p>请先结束本次录制并保存，再返回快速开始。</p>
          </div>
          <footer className="tp-modal-footer">
            <button type="button" className="tp-primary" onClick={closeGuard}>
              返回录制
            </button>
          </footer>
        </Modal>
      )}
      {capture.blocker.state === 'blocked' && (
        <Modal
          navigationBlocked
          title={capture.active || capture.unsaved ? '先保存本次录制？' : '离开并清空本次台本？'}
          close={() => capture.blocker.reset?.()}
        >
          <div className="tp-modal-content">
            <p>
              {capture.active || capture.unsaved
                ? '现在离开会丢失未保存的录制。'
                : '离开后，本次台本和分段不会恢复。'}
            </p>
          </div>
          <footer className="tp-modal-footer">
            <button type="button" onClick={() => capture.blocker.proceed?.()}>
              放弃并离开
            </button>
            <button type="button" className="tp-primary" onClick={() => capture.blocker.reset?.()}>
              留在此页
            </button>
          </footer>
        </Modal>
      )}
    </>
  )
}

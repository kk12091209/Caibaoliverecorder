import { TEMPLATE, type Draft } from '../model/teleprompter'
import type { SegmentEditor } from '../hooks/useSegmentEditor'
import { ScriptDialog } from './ScriptDialog'
import { SegmentDialog } from './SegmentDialog'
import { Modal } from './Modal'

export function EditingDialogs({ editor, draft }: { editor: SegmentEditor; draft: Draft }) {
  const { dialog, deleteTarget } = editor
  return (
    <>
      {dialog?.kind === 'source' && (
        <ScriptDialog draft={draft} close={editor.close} save={editor.replaceSource} />
      )}
      {(dialog?.kind === 'speech' || dialog?.kind === 'pause' || dialog?.kind === 'edit') && (
        <SegmentDialog
          draft={draft}
          edit={dialog.kind === 'edit' ? dialog.segment : undefined}
          kind={dialog.kind === 'edit' ? dialog.segment.kind : dialog.kind}
          close={editor.close}
          save={editor.saveSegment}
          setRate={editor.setRate}
        />
      )}

      {dialog?.kind === 'template' && (
        <Modal title="复制模板" close={editor.close}>
          <div className="tp-modal-content">
            <p>复制以下内容，替换成你的台本后粘贴。</p>
            <textarea
              className="tp-script-input"
              readOnly
              value={TEMPLATE}
              onFocus={(event) => event.target.select()}
              aria-label="时间模板"
            />
          </div>
          <footer className="tp-modal-footer">
            <button type="button" onClick={editor.close}>
              完成
            </button>
          </footer>
        </Modal>
      )}
      {deleteTarget && (
        <Modal title="删除这一段？" close={editor.cancelDelete}>
          <div className="tp-modal-content">
            <p>
              {deleteTarget.kind === 'pause'
                ? '同时删除动作提示，不影响台词。'
                : '文字会回到未分配状态，其他分段不变。'}
            </p>
          </div>
          <footer className="tp-modal-footer">
            <button type="button" onClick={editor.cancelDelete}>
              取消
            </button>
            <button type="button" className="tp-primary" onClick={editor.confirmDelete}>
              删除分段
            </button>
          </footer>
        </Modal>
      )}
    </>
  )
}

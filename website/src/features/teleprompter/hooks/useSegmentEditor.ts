import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import { swapSegments, TEMPLATE, type Draft, type Segment } from '../model/teleprompter'
import { applySegment } from '../model/workspace'
import type { Playback } from './usePlayback'

type Dialog =
  { kind: 'source' | 'speech' | 'pause' | 'template' } | { kind: 'edit'; segment: Segment }

export function useSegmentEditor(
  draft: Draft,
  setDraft: Dispatch<SetStateAction<Draft>>,
  playback: Pick<Playback, 'elapsed' | 'seek'>,
  total: number,
  editingLocked: boolean,
  setMessage: (message: string) => void,
) {
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Segment | null>(null)

  const [swapId, setSwapId] = useState<string | null>(null)
  const [swapTarget, setSwapTarget] = useState<string | null>(null)
  const [orderUndo, setOrderUndo] = useState<{
    before: Segment[]
    after: Segment[]
    elapsed: number
  } | null>(null)

  useEffect(() => {
    if (editingLocked) {
      setSwapId(null)
      setSwapTarget(null)
    }
  }, [editingLocked])

  function exchange(first: string, second: string | null) {
    if (editingLocked) return
    if (first === second) return
    setSwapId(null)
    setSwapTarget(null)
    if (!second) return
    try {
      const segments = swapSegments(draft.segments, first, second)
      setOrderUndo({ before: draft.segments, after: segments, elapsed: playback.elapsed })
      setDraft((value) => ({ ...value, segments }))
      playback.seek(segments.find((segment) => segment.id === first)?.start ?? 0)
    } catch (problem) {
      setMessage((problem as Error).message)
    }
  }

  function cancelSwap() {
    setSwapId(null)
    setSwapTarget(null)
  }
  function resetOrder() {
    cancelSwap()
    setOrderUndo(null)
  }
  function undo() {
    if (!orderUndo || editingLocked || draft.segments !== orderUndo.after) return
    setDraft((value) => ({ ...value, segments: orderUndo.before }))
    playback.seek(orderUndo.elapsed)
    setOrderUndo(null)
  }
  function open(next: Dialog) {
    setSwapId(null)
    setDialog(next)
  }
  function choose(segment: Segment) {
    if (editingLocked) return
    if (swapId) return exchange(swapId, segment.id)
    playback.seek(segment.start)
    if (segment.kind === 'pause') open({ kind: 'edit', segment })
  }
  function askDelete(segment: Segment) {
    setSwapId(null)
    setDeleteTarget(segment)
  }
  function confirmDelete() {
    if (!deleteTarget) return
    setDraft((value) => ({
      ...value,
      segments: value.segments.filter((s) => s.id !== deleteTarget.id),
    }))
    setDeleteTarget(null)
    playback.seek(0)
  }
  function saveSegment(segment: Segment, text?: string, append = false) {
    setDraft(applySegment(draft, segment, text, append))
    setDialog(null)
    playback.seek(segment.start, Math.max(total, segment.end))
  }
  function replaceSource(source: string, segments: Segment[]) {
    setDraft((value) => ({ ...value, source, segments }))
    playback.seek(0)
    setDialog(null)
  }
  function setRate(rate: number) {
    setDraft((value) => ({ ...value, rate }))
  }

  async function copyTemplate() {
    try {
      await navigator.clipboard.writeText(TEMPLATE)
      setMessage('模板已复制，填好后粘贴即可。')
    } catch {
      setDialog({ kind: 'template' })
    }
  }

  return {
    dialog,
    open,
    close: () => setDialog(null),
    choose,
    copyTemplate,
    saveSegment,
    replaceSource,
    setRate,
    deleteTarget,
    askDelete,
    confirmDelete,
    cancelDelete: () => setDeleteTarget(null),
    order: {
      swapId,
      swapTarget,
      lift: (id: string) => {
        setSwapId(id)
        setSwapTarget(null)
      },
      hover: setSwapTarget,
      exchange,
      cancelSwap,
      undo,
      canUndo: orderUndo?.after === draft.segments,
      resetOrder,
    },
  }
}
export type SegmentEditor = ReturnType<typeof useSegmentEditor>

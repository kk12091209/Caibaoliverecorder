import { useCallback, useEffect, useRef, useState } from 'react'
import {
  speechText,
  speechSourceMap,
  validateSpeechSelection,
  type Draft,
  type Segment,
} from '../model/teleprompter'
import {
  mappedSourceRanges,
  reconcileSourceMap,
  sourceMapForRange,
  type TextEditSelection,
} from '../model/text-allocation'
import { sourceDomRange, sourceIndex, type SourceRange } from '../model/source-selection'

export function useSegmentContent(
  draft: Draft,
  edit: Segment | undefined,
  id: string,
  sourceOpen: boolean,
  setError: (message: string) => void,
) {
  const [selection, setSelection] = useState<{ from: number; to: number } | null>(
    edit?.kind === 'speech' && !edit.sourceMap ? { from: edit.from, to: edit.to } : null,
  )
  const [content, setContent] = useState(() =>
    edit?.kind === 'speech'
      ? { text: speechText(draft.source, edit), sourceMap: speechSourceMap(edit) }
      : { text: '', sourceMap: [] },
  )

  const beforeInput = useRef<TextEditSelection | null>(null)
  const lastNativeSelection = useRef<SourceRange | null>(null)

  const [selectionIssue, setSelectionIssue] = useState('')
  const sourceRef = useRef<HTMLDivElement>(null)

  const chooseRange = useCallback(
    ({ from, to }: SourceRange) => {
      const problem = validateSpeechSelection({ id, from, to }, draft.source, draft.segments)
      if (problem) {
        setSelectionIssue(problem)
        return
      }
      setContent({
        text: draft.source.slice(from, to),
        sourceMap: sourceMapForRange(from, to),
      })
      beforeInput.current = null
      setSelection({ from, to })
      setSelectionIssue('')
      setError('')
    },
    [draft.source, draft.segments, id, setError],
  )

  useEffect(() => {
    if (!('Highlight' in window) || !CSS.highlights) return
    if (sourceOpen && sourceRef.current) {
      const ranges = mappedSourceRanges(content.sourceMap)
        .map((range) => sourceDomRange(sourceRef.current!, range))
        .filter((range): range is Range => range !== null)
      if (ranges.length) CSS.highlights.set('tp-selected-text', new Highlight(...ranges))
    }
    return () => {
      CSS.highlights.delete('tp-selected-text')
    }
  }, [sourceOpen, content.sourceMap])

  useEffect(() => {
    if (!sourceOpen) return
    lastNativeSelection.current = null
    const onSelection = () => {
      if (
        document.activeElement instanceof HTMLTextAreaElement ||
        document.activeElement instanceof HTMLInputElement
      )
        return
      const native = window.getSelection()
      const root = sourceRef.current
      if (!native || !root || native.rangeCount === 0 || native.isCollapsed) return
      const range = native.getRangeAt(0)
      if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return
      const from = sourceIndex(root, range.startContainer, range.startOffset)
      const to = sourceIndex(root, range.endContainer, range.endOffset)
      if (from === null || to === null) {
        setSelectionIssue('请选择未分配的连续文字。')
        return
      }
      if (lastNativeSelection.current?.from === from && lastNativeSelection.current.to === to)
        return
      lastNativeSelection.current = { from, to }
      chooseRange({ from, to })
    }
    document.addEventListener('selectionchange', onSelection)
    return () => document.removeEventListener('selectionchange', onSelection)
  }, [sourceOpen, chooseRange])

  function rememberEdit(element: HTMLTextAreaElement, inputType?: string) {
    beforeInput.current = {
      start: element.selectionStart,
      end: element.selectionEnd,
      inputType,
    }
  }
  function changeText(text: string) {
    const hint = beforeInput.current
    beforeInput.current = null
    setContent((previous) => ({
      text,
      sourceMap: reconcileSourceMap(previous.text, text, previous.sourceMap, hint),
    }))
    setError('')
    setSelectionIssue('')
  }

  function detachSelection() {
    setSelection(null)
    setContent((previous) => ({
      ...previous,
      sourceMap: Array<null>(previous.text.length).fill(null),
    }))
    setSelectionIssue('')
    setError('')
  }
  function startSelection() {
    lastNativeSelection.current = null
  }
  function clearIssue() {
    setSelectionIssue('')
  }
  function rememberInput(element: HTMLTextAreaElement, inputType?: string) {
    rememberEdit(element, inputType ?? beforeInput.current?.inputType)
  }
  return {
    content,
    selection,
    selectionIssue,
    sourceRef,
    chooseRange,
    rememberEdit,
    rememberInput,
    changeText,
    detachSelection,
    startSelection,
    clearIssue,
  }
}

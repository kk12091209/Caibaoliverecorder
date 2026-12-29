import {
  appendSpeechText,
  saveSpeechText,
  type Draft,
  type Segment,
  type Cue,
} from './teleprompter.ts'

export function applySegment(draft: Draft, segment: Segment, text?: string, append = false): Draft {
  if (segment.kind === 'speech' && text !== undefined) {
    return append ? appendSpeechText(draft, segment, text) : saveSpeechText(draft, segment, text)
  }
  return {
    ...draft,
    segments: [...draft.segments.filter((s) => s.id !== segment.id), segment].sort(
      (a, b) => a.start - b.start,
    ),
  }
}

// Ignore the current boundary within the same tolerance as a seek slider step.
export function adjacentCue(cues: readonly Cue[], elapsed: number, direction: 'previous' | 'next') {
  if (direction === 'previous') {
    for (let i = cues.length - 1; i >= 0; i--)
      if (cues[i].start < elapsed - 0.1) return cues[i].start
    return 0
  }
  return cues.find((c) => c.start > elapsed + 0.1)?.start ?? cues.at(-1)?.end ?? 0
}

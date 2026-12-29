import { useEffect, useState, type RefObject } from 'react'
import type { RecordingMode } from '../model/recording'
import type { Capture } from './useCapture'
import type { Playback } from './usePlayback'

// Capture and reading have independent lifetimes. Keep coordinated commands
// shared by the toolbar, the preview and the recording panel in one place.
export function useRecordingTransport(
  capture: Capture,
  playback: Playback,
  total: number,
  previewRef: RefObject<HTMLElement | null>,
  withCountdown: boolean,
) {
  const [syncRecording, setSyncRecording] = useState(true)

  useEffect(() => {
    if (
      capture.status === 'requesting' ||
      capture.status === 'paused' ||
      capture.status === 'stopping' ||
      capture.status === 'ready'
    )
      playback.pause()
  }, [capture.status, playback.pause])
  useEffect(() => {
    if (capture.status === 'recording' || playback.playing)
      previewRef.current?.scrollIntoView({
        block: 'start',
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth',
      })
  }, [capture.status, playback.playing, previewRef])
  useEffect(() => {
    if (playback.notice && capture.status === 'recording') capture.pause()
  }, [playback.notice, capture.status])

  async function startRecording(mode: RecordingMode) {
    playback.pause()
    if ((await capture.start(mode)) && syncRecording && total > 0) playback.play(withCountdown)
  }
  function pauseRecording() {
    capture.pause()
    if (syncRecording) playback.pause()
  }
  function resumeRecording() {
    if (capture.resume() && syncRecording && total > 0 && playback.elapsed < total)
      playback.play(false)
  }
  function stopRecording() {
    playback.pause()
    void capture.stop()
  }
  function togglePlayback() {
    if (syncRecording && capture.status === 'recording') {
      pauseRecording()
      return
    }
    if (syncRecording && capture.status === 'paused') {
      resumeRecording()
      return
    }
    if (playback.playing) playback.pause()
    else playback.play(withCountdown)
  }

  return {
    startRecording,
    pauseRecording,
    resumeRecording,
    stopRecording,
    togglePlayback,
    syncRecording,
    setSyncRecording,
  }
}
export type RecordingTransport = ReturnType<typeof useRecordingTransport>

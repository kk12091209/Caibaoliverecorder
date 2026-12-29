import { ui } from '../shared/ui-copy.js';
import { ref, shallowRef, computed, watch } from 'vue';
import {
  signalWindow,
  viewWindow,
  windowPercent,
  visibleRange,
  panWindow,
  zoomWindow,
  followWindow,
  signalFetchWindow,
} from './timeline-signals.js';
import { recordingCoverage } from './recording-coverage.js';

export function useTimeline({
  detail, duration, edit, draftStart, draftEnd, canPreview, position, isDisposing, scrubbing, selectionReady,
  selected, activeSession, selectionVersion
}) {
  let signalRequest = 0,
    signalController = null,
    lastSignalKey = '',
    lastSignalAt = 0;
  let windowSignalTimer = null,
    lastWindowRequestAt = 0;
  const coverage = computed(() => recordingCoverage(detail.value?.sources, duration.value));
  const timelineAutoFollow = ref(true),
    activeMarker = ref(null);
  const timelineWindow = ref(null),
    signals = shallowRef(null),
    signalsLoading = ref(false),
    signalsError = ref('');
  const timelineDragging = ref(false);
  const viewport = computed(() => viewWindow(duration.value, timelineWindow.value));
  const viewSpan = computed(() => viewport.value.to - viewport.value.from);
  const visibleRanges = computed(() =>
    edit.value.ranges
      .map((range, index) => ({ range, index, view: visibleRange(range, viewport.value.from, viewport.value.to) }))
      .filter(item => item.view)
  );
  const visibleGaps = computed(() =>
    coverage.value.gaps
      .map(gap => ({ gap, view: visibleRange(gap, viewport.value.from, viewport.value.to) }))
      .filter(item => item.view)
  );
  const draftView = computed(() =>
    draftStart.value !== null && draftEnd.value !== null
      ? visibleRange({ start: draftStart.value, end: draftEnd.value }, viewport.value.from, viewport.value.to)
      : null
  );
  function timelinePercent(time) {
    return windowPercent(time, viewport.value.from, viewport.value.to);
  }
  function inViewport(time) {
    return (
      time !== null &&
      Number.isFinite(time) &&
      time >= viewport.value.from - 0.001 &&
      time <= viewport.value.to + 0.001
    );
  }
  function rangeStyle(range) {
    return { left: range.left + '%', width: range.width + '%' };
  }
  function setTimelineWindow(window) {
    if (window === null && timelineWindow.value === null) return;
    if (
      window &&
      timelineWindow.value &&
      window.from === timelineWindow.value.from &&
      window.to === timelineWindow.value.to
    )
      return;
    timelineWindow.value = window;
  }
  function focusTimeline() {
    if (canPreview.value) {
      timelineAutoFollow.value = true;
      setTimelineWindow(
        followWindow(duration.value, signalWindow(duration.value, position.value), position.value, true)
      );
    }
  }
  function zoomTimeline(factor) {
    if (canPreview.value)
      setTimelineWindow(zoomWindow(duration.value, timelineWindow.value, position.value, factor));
  }
  function panTimeline(from) {
    if (canPreview.value) {
      timelineAutoFollow.value = false;
      setTimelineWindow(panWindow(duration.value, timelineWindow.value, from));
    }
  }
  function returnToPosition() {
    timelineAutoFollow.value = true;
    if (canPreview.value && timelineWindow.value)
      setTimelineWindow(followWindow(duration.value, timelineWindow.value, position.value, true));
  }
  function queueWindowSignals(immediate = false) {
    clearTimeout(windowSignalTimer);
    windowSignalTimer = null;
    if (isDisposing()) return;
    const delay = immediate ? 0 : Math.max(0, 180 - (Date.now() - lastWindowRequestAt));
    if (delay) {
      windowSignalTimer = setTimeout(() => queueWindowSignals(true), delay);
      return;
    }
    lastWindowRequestAt = Date.now();
    void loadSignals();
  }
  function endTimelineDrag() {
    activeMarker.value = null;
    scrubbing.value = false;
    timelineDragging.value = false;
    queueWindowSignals(true);
  }
  function resetTimelineNavigation() {
    clearTimeout(windowSignalTimer);
    windowSignalTimer = null;
    timelineDragging.value = false;
    timelineAutoFollow.value = true;
    activeMarker.value = null;
    timelineWindow.value = null;
  }
  let pendingSignalKey = '';
  function invalidateSignals(clear = false) {
    signalRequest++;
    signalController?.abort();
    signalController = null;
    signalsLoading.value = false;
    lastSignalKey = '';
    if (clear) {
      pendingSignalKey = '';
      signals.value = null;
      signalsError.value = '';
    }
  }
  async function loadSignals(force = false) {
    if (
      isDisposing() ||
      !selectionReady.value ||
      duration.value <= 0 ||
      document.hidden ||
      (!force && timelineDragging.value)
    )
      return;
    const id = selected.value,
      { from, to } = signalFetchWindow(duration.value, timelineWindow.value),
      key = `${id}:${from}:${to}`;
    const audio = signals.value?.audio,
      settled =
        audio &&
        audio.status !== 'pending' &&
        audio.status !== 'processing' &&
        !audio.bins?.some(bin => bin.state === 'pending') &&
        signals.value?.density?.status !== 'building';
    if (signalsLoading.value && key === pendingSignalKey) return;
    if (
      !force &&
      key === lastSignalKey &&
      settled &&
      (activeSession.value?.status === 'finished' || Date.now() - lastSignalAt < 2500)
    )
      return;
    pendingSignalKey = key;
    invalidateSignals();
    const request = signalRequest,
      version = selectionVersion(),
      controller = new AbortController();
    signalController = controller;
    signalsLoading.value = true;
    try {
      const response = await fetch(`/api/sessions/${id}/signals?from=${from}&to=${to}&bins=600`, {
        signal: controller.signal,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || ui.workbench.读取时间轴信号失败);
      if (request !== signalRequest || version !== selectionVersion() || selected.value !== id) return;
      signals.value = result;
      signalsError.value = '';
      lastSignalKey = key;
      lastSignalAt = Date.now();
    } catch (e) {
      if (request === signalRequest && e.name !== 'AbortError') signalsError.value = e.message;
    } finally {
      if (request === signalRequest) {
        signalsLoading.value = false;
        signalController = null;
      }
    }
  }
  function signalsVisibility() {
    if (document.hidden) {
      clearTimeout(windowSignalTimer);
      windowSignalTimer = null;
      invalidateSignals();
    } else void loadSignals(true);
  }

  watch([selectionReady, selected], () => {
    invalidateSignals(true);
    void loadSignals(true);
  });
  watch(
    timelineWindow,
    () => {
      signalsError.value = '';
      queueWindowSignals(false);
    },
    { flush: 'sync' }
  );
  watch(position, value => {
    if (timelineAutoFollow.value && !timelineDragging.value && !scrubbing.value && timelineWindow.value)
      setTimelineWindow(followWindow(duration.value, timelineWindow.value, value));
  });
  function disposeTimeline() {
    clearTimeout(windowSignalTimer);
    invalidateSignals();
  }
  return {
    coverage, timelineAutoFollow, activeMarker, timelineWindow, signals, signalsLoading, signalsError,
    timelineDragging, viewport, viewSpan, visibleRanges, visibleGaps, draftView, timelinePercent, inViewport,
    rangeStyle, setTimelineWindow, focusTimeline, zoomTimeline, panTimeline, returnToPosition, endTimelineDrag,
    resetTimelineNavigation, invalidateSignals, loadSignals, signalsVisibility, disposeTimeline
  };
}

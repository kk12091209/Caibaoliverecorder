import { provide, ref, shallowRef, computed, watch } from 'vue';
import { normalizedGiftStyle } from '../shared/gifts.js';
import { overlayWindow as makeOverlayWindow, containsOverlay } from './message-window.js';
import { api } from './api.js';

export function useOverlay({
  state, tell, excluded, position, selectionReady, selected, selectionVersion, activeSession, duration
}) {
  let overlayRequest = 0;
  provide(
    'giftAppearance',
    computed(() => state.value.giftAppearance)
  );
  const giftFeed = shallowRef([]);
  const previewGifts = computed(() => state.value.giftStyle?.preview === true);
  const previewSC = computed(() => state.value.giftStyle?.scPreview === true);
  const giftPreviewEnabled = computed(() => previewGifts.value || previewSC.value);
  const savingPreviewGifts = ref(false);
  async function setPreviewGifts(event, key = 'preview') {
    if (savingPreviewGifts.value) return;
    const checkbox = event.target;
    savingPreviewGifts.value = true;
    try {
      const result = await api('settings', {
        giftStyle: { ...normalizedGiftStyle(state.value.giftStyle), [key]: checkbox.checked },
      });
      state.value.giftStyle = result.giftStyle;
    } catch (error) {
      tell(error.message);
    } finally {
      checkbox.checked = (key === 'preview' ? previewGifts : previewSC).value;
      savingPreviewGifts.value = false;
    }
  }
  watch(
    () => JSON.stringify(state.value.giftStyle),
    () => {
      giftWindow = null;
      giftFeed.value = [];
      if (giftPreviewEnabled.value) void loadGiftOverlay();
    }
  );
  const showOverlay = ref(true);
  watch(showOverlay, enabled => {
    if (enabled) void loadOverlay();
  });
  const visibleDanmaku = shallowRef(new Set());
  const previewGiftEvents = computed(() => giftFeed.value.filter(gift => !excluded.value.has(gift.id)));
  const visibleGiftIds = shallowRef(new Set());
  function isCurrentMessage(message) {
    if (message.type === 'd') return visibleDanmaku.value.has(message.id);
    if (message.type === 'lottery') return Math.abs(message.time - position.value) < 1;
    return giftPreviewEnabled.value && visibleGiftIds.value.has(message.id);
  }
  const overlayFeed = shallowRef([]);
  let overlayBusy = false,
    overlayWindow = null;
  function sameMessages(a, b) {
    return (
      a.length === b.length &&
      a.every(
        (m, i) =>
          m.id === b[i].id &&
          m.time === b[i].time &&
          m.text === b[i].text &&
          m.color === b[i].color &&
          m.user === b[i].user &&
          m.senderId === b[i].senderId &&
          m.senderPlatform === b[i].senderPlatform &&
          m.edited === b[i].edited &&
          m.originalUser === b[i].originalUser &&
          m.originalText === b[i].originalText
      )
    );
  }
  let giftFeedBusy = false,
    giftWindow = null;
  async function loadGiftOverlay() {
    if (!giftPreviewEnabled.value || !selectionReady.value || giftFeedBusy) return;
    const id = selected.value,
      version = selectionVersion(),
      at = position.value;
    const style = JSON.stringify(state.value.giftStyle),
      live = activeSession.value?.status !== 'finished';
    if (
      giftWindow?.id === id &&
      giftWindow.version === version &&
      giftWindow.style === style &&
      at >= giftWindow.from &&
      at < giftWindow.to &&
      Date.now() - giftWindow.loaded < (live ? 2000 : 45000)
    )
      return;
    const from = Math.floor(at / 30) * 30,
      to = from + 60;
    giftFeedBusy = true;
    try {
      const events = await api(`sessions/${id}/gifts?from=${from}&to=${to}&overlay=1`);
      if (
        version === selectionVersion() &&
        id === selected.value &&
        style === JSON.stringify(state.value.giftStyle)
      ) {
        giftFeed.value = events;
        giftWindow = { id, version, style, from, to, loaded: Date.now() };
      }
    } catch {
    } finally {
      giftFeedBusy = false;
    }
  }
  async function loadOverlay() {
    if (document.hidden) return;
    void loadGiftOverlay();
    if (!showOverlay.value) return;
    if (!selectionReady.value || overlayBusy) return;
    const id = selected.value,
      t = position.value,
      version = selectionVersion();
    if (containsOverlay(overlayWindow, id, t)) return;
    const from = Math.max(0, t - 45),
      to = t + 35,
      recordedDuration = duration.value,
      finished = activeSession.value?.status === 'finished',
      request = ++overlayRequest;
    overlayBusy = true;
    try {
      const result = await api(`sessions/${id}/messages?from=${from}&to=${to}&overlay=1`);
      if (request === overlayRequest && version === selectionVersion() && id === selected.value) {
        if (!sameMessages(overlayFeed.value, result)) overlayFeed.value = result;
        overlayWindow = makeOverlayWindow(id, from, to, recordedDuration, finished, result);
      }
    } catch {
    } finally {
      if (request === overlayRequest) overlayBusy = false;
    }
  }
  function invalidateOverlay() {
    overlayRequest++;
    overlayBusy = false;
    overlayWindow = null;
  }
  return {
    giftFeed, previewGifts, previewSC, giftPreviewEnabled, savingPreviewGifts, setPreviewGifts, showOverlay,
    visibleDanmaku, previewGiftEvents, visibleGiftIds, isCurrentMessage, overlayFeed, loadOverlay,
    invalidateOverlay
  };
}

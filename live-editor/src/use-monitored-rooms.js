import { ui } from '../shared/ui-copy.js';
import { ref, shallowRef, computed, nextTick } from 'vue';
import { api } from './api.js';
import { roomAvailable } from './room-status.js';

export function useMonitoredRooms({
  state, modal, modalBusy, closeContext, closeModal, tell, refresh, confirmTarget, isDisposing
}) {
  const roomExpanded = ref(false);
  const roomChoice = shallowRef(null),
    roomChoicePlatform = ref(''),
    roomChoiceError = ref('');
  const roomBusyIds = ref([]);
  const anchorMenu = ref(null),
    autoPostAnchor = shallowRef(null),
    anchorMenuElement = ref(null);
  let anchorModalReturnFocus = null;
  const activeAnchorMenuItem = computed(() =>
    state.value.anchors?.find(anchor => anchor.key === anchorMenu.value?.key)
  );
  const canConfigureAutoPost = anchor => !!anchor?.key && state.value.autoPost?.cookieConfigured === true;
  async function showAnchorContext(event, anchor) {
    if (modal.value || modalBusy.value) return;
    const target = event.currentTarget;
    const trigger = target.closest('.monitored-anchor')?.querySelector('.anchor-menu-trigger') || target.closest('.room-shortcut');
    if (event.type === 'click' && target === trigger && anchorMenu.value?.key === anchor.key) {
      closeAnchorContextWithFocus();
      return;
    }
    const rect = (trigger || target).getBoundingClientRect();
    closeContext();
    anchorMenu.value = { key: anchor.key, trigger, x: event.clientX || rect.left, y: event.clientY || rect.bottom };
    await nextTick();
    const menu = anchorMenuElement.value;
    if (!menu || anchorMenu.value?.key !== anchor.key) return;
    const bounds = menu.getBoundingClientRect();
    anchorMenu.value.x = Math.max(8, Math.min(anchorMenu.value.x, window.innerWidth - bounds.width - 8));
    anchorMenu.value.y = Math.max(8, Math.min(anchorMenu.value.y, window.innerHeight - bounds.height - 8));
    (menu.querySelector('button:not(:disabled)') || menu).focus({ preventScroll: true });
  }
  function closeAnchorContextWithFocus() {
    const trigger = anchorMenu.value?.trigger;
    closeContext();
    trigger?.focus({ preventScroll: true });
  }
  function restoreAnchorFocus() {
    const trigger = anchorModalReturnFocus;
    anchorModalReturnFocus = null;
    if (trigger) void nextTick(() => trigger.focus({ preventScroll: true }));
  }
  async function openAutoPostSettings(anchor) {
    if (!canConfigureAutoPost(anchor)) return;
    anchorModalReturnFocus = anchorMenu.value?.trigger;
    closeContext();
    autoPostAnchor.value = anchor;
    modal.value = 'auto-post';
    await nextTick();
    document.querySelector('.modal .close-modal')?.focus({ preventScroll: true });
  }
  function saveAutoPostSettings() {
    closeModal();
    tell(ui.autoPost.已保存, 'success');
    void refresh();
  }
  async function requestRemove(room) {
    if (!roomAvailable(room, state.value.recorder) || roomBusyIds.value.includes(room.key)) return;
    anchorModalReturnFocus = anchorMenu.value?.trigger;
    closeContext();
    confirmTarget.value = { ...room };
    modal.value = 'remove-room';
    await nextTick();
    document.querySelector('.modal .confirm-actions button')?.focus({ preventScroll: true });
  }
  function leaveRoomForm(event) {
    if (!event.currentTarget.contains(event.relatedTarget) && !roomUrl.value.trim() && !addingRoom.value)
      roomExpanded.value = false;
  }
  function collapseRoomForm(event) {
    if (event.isComposing || addingRoom.value) return;
    event.target.blur();
    roomExpanded.value = false;
  }
  async function roomAdded(result, entered) {
    if (roomUrl.value.trim() === entered) {
      roomUrl.value = '';
      roomExpanded.value = false;
    }
    tell(ui.workbench.主播已添加已开启自动监控, 'success');
    await refresh();
    if (!isDisposing() && result.platform === 'xiaohongshu' && result.needsCookie)
      modal.value = 'xiaohongshu-cookie-notice';
  }
  async function addRoom() {
    if (addingRoom.value || modal.value || !state.value.recorder.online || !roomUrl.value.trim()) return;
    const entered = roomUrl.value.trim();
    addingRoom.value = true;
    try {
      const result = await api('anchors', { url: entered });
      if (isDisposing()) return;
      if (result.needsSelection) {
        roomChoice.value = { ...result, entered };
        roomChoicePlatform.value = '';
        roomChoiceError.value = '';
        modal.value = 'choose-room';
        await nextTick();
        document.querySelector('.room-choice-options input')?.focus();
        return;
      }
      await roomAdded(result, entered);
    } catch (e) {
      if (!isDisposing()) tell(e.message);
    } finally {
      addingRoom.value = false;
    }
  }
  async function confirmRoomChoice() {
    const candidate = roomChoice.value?.candidates.find(room => room.platform === roomChoicePlatform.value);
    if (modalBusy.value || !candidate) return;
    const entered = roomChoice.value.entered;
    modalBusy.value = true;
    roomChoiceError.value = '';
    try {
      const result = await api('anchors', { url: candidate.url });
      if (isDisposing()) return;
      modal.value = '';
      roomChoice.value = null;
      roomChoicePlatform.value = '';
      await roomAdded(result, entered);
    } catch (e) {
      if (!isDisposing()) roomChoiceError.value = e.message;
    } finally {
      modalBusy.value = false;
    }
  }
  async function roomAction(anchor, action, data = {}) {
    if (roomBusyIds.value.includes(anchor.key)) return;
    roomBusyIds.value.push(anchor.key);
    try {
      await api(`anchors/${anchor.key}/${action}`, data);
      await refresh();
    } catch (e) {
      tell(e.message);
    } finally {
      roomBusyIds.value = roomBusyIds.value.filter(id => id !== anchor.key);
    }
  }
  const roomUrl = ref(''),
    addingRoom = ref(false);
  function clearAnchorFocus() {
    anchorModalReturnFocus = null;
  }
  return {
    roomExpanded, roomChoice, roomChoicePlatform, roomChoiceError, roomBusyIds, anchorMenu, autoPostAnchor,
    anchorMenuElement, activeAnchorMenuItem, canConfigureAutoPost, showAnchorContext, closeAnchorContextWithFocus,
    restoreAnchorFocus, openAutoPostSettings, saveAutoPostSettings, requestRemove, leaveRoomForm,
    collapseRoomForm, addRoom, confirmRoomChoice, roomAction, roomUrl, addingRoom, clearAnchorFocus
  };
}

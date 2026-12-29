import { ui } from '../shared/ui-copy.js';
import { ref } from 'vue';
import { api } from './api.js';

export function useLottery({
  selectionReady, closeContext, lotteryTarget, selected, selectionVersion, lotteryEditing, modal, modalBusy,
  invalidateMessages, loadMessages
}) {
  const lotteryLoading = ref(false),
    lotteryError = ref('');
  let lotteryDetailRequest = 0;
  async function openLottery(message, editing = false) {
    if (!selectionReady.value || message.type !== 'lottery') return;
    closeContext();
    lotteryTarget.value = { session: selected.value, version: selectionVersion(), record: message };
    lotteryEditing.value = editing;
    lotteryError.value = '';
    modal.value = 'lottery';
    await refreshLotteryDetail();
  }
  async function refreshLotteryDetail() {
    const target = lotteryTarget.value;
    if (!target || lotteryLoading.value) return;
    const request = ++lotteryDetailRequest;
    lotteryLoading.value = true;
    lotteryError.value = '';
    try {
      const record = await api(`sessions/${target.session}/lotteries/${target.record.id}`);
      if (
        request === lotteryDetailRequest &&
        target === lotteryTarget.value &&
        target.session === selected.value &&
        target.version === selectionVersion()
      )
        target.record = record;
    } catch (e) {
      if (request === lotteryDetailRequest) lotteryError.value = e.message;
    } finally {
      if (request === lotteryDetailRequest) lotteryLoading.value = false;
    }
  }
  async function saveLotteryRemark(input) {
    const target = lotteryTarget.value;
    if (!target || modalBusy.value || lotteryLoading.value) return;
    if (target.session !== selected.value || target.version !== selectionVersion()) {
      lotteryError.value = ui.workbench.素材已切换请重新打开这条天选记录;
      return;
    }
    modalBusy.value = true;
    lotteryError.value = '';
    try {
      const record = await api(`sessions/${target.session}/lotteries/${target.record.id}/note`, input);
      if (
        target === lotteryTarget.value &&
        target.session === selected.value &&
        target.version === selectionVersion()
      ) {
        target.record = record;
        lotteryEditing.value = false;
        invalidateMessages();
        await loadMessages(true);
      }
    } catch (e) {
      lotteryError.value = e.message;
    } finally {
      modalBusy.value = false;
    }
  }
  function resetLottery() {
    lotteryDetailRequest++;
    lotteryLoading.value = false;
    lotteryTarget.value = null;
    lotteryError.value = '';
  }
  return {
    lotteryLoading, lotteryError, openLottery, refreshLotteryDetail, saveLotteryRemark, resetLottery
  };
}

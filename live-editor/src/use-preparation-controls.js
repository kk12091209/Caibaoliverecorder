import { ui } from '../shared/ui-copy.js';
import { ref, computed, watch, nextTick } from 'vue';
import { cacheWarningInGB, MAX_CACHE_WARNING_GB } from '../shared/cache-warning-units.js';
import { livePreparationView, preparationAction } from './preparation-state.js';
import { api } from './api.js';

export function usePreparationControls({
  state, canPrompt, selected, activeSession, sessionMenu, materialSessions, isDisposing, refresh,
  openSettingsSection, openSettings, modal, tell, closeContext
}) {
  const cacheWarningGBDraft = ref(null),
    cacheWarningBusy = ref(false),
    cacheWarningError = ref(''),
    cacheWarningDismissed = ref('');
  const maxCacheWarningInputGB = Math.floor(MAX_CACHE_WARNING_GB);
  const cacheWarningDisplayGB = computed(() => cacheWarningInGB(state.value.preparation?.cache?.warningGiB));
  const cacheWarningKey = computed(
    () => `${state.value.preparation?.cache?.warningGiB}:${state.value.preparation?.cache?.warningCycle}`
  );
  const cacheWarningVisible = computed(
    () =>
      canPrompt.value &&
      state.value.preparation?.cache?.warningDue === true &&
      cacheWarningDismissed.value !== cacheWarningKey.value
  );
  const cookieWarningBusy = ref(false),
    cookieWarningError = ref(''),
    cookieSettingsPlatform = ref('');
  const dismissedCookieWarnings = new Map();
  const cookieWarning = computed(() =>
    state.value.credentialWarnings?.find(
      warning => dismissedCookieWarnings.get(warning.platform) !== warning.generation
    )
  );
  const cookieWarningVisible = computed(
    () => canPrompt.value && !!cookieWarning.value && !cacheWarningVisible.value
  );
  watch(
    () => cookieWarning.value?.generation,
    () => {
      cookieWarningError.value = '';
    }
  );
  const preparationBusyIds = ref([]),
    preparationErrors = ref({}),
    preparationSettingsBusy = ref(false),
    preparationSettingsError = ref(''),
    preparationEnabledDraft = ref(null),
    livePreparationEnabledDraft = ref(null),
    liveFullDraft = ref(null);
  const preparationEnabled = computed(() => state.value.preparation?.enabled !== false);
  const livePreparationEnabled = computed(() => state.value.preparation?.liveEnabled === true);
  const selectedPreparation = computed(() => preparationFor(selected.value));
  const selectedLivePreparation = computed(() =>
    livePreparationView(activeSession.value, state.value.preparation, selectedPreparation.value)
  );
  const menuPreparation = computed(() => preparationFor(sessionMenu.value?.session.id));
  const menuPreparationAction = computed(() => preparationAction(menuPreparation.value));
  const menuScopeAction = computed(() => (menuPreparation.value?.scope === 'full' ? 'selection' : 'full'));
  const selectedPreparationAction = computed(() => preparationAction(selectedPreparation.value));
  const selectedPreparationBlock = computed(() => preparationActionBlock(activeSession.value));
  const preparationExpanded = computed(
    () =>
      selectedLivePreparation.value?.active ||
      ['queued', 'preparing', 'waiting', 'paused', 'error'].includes(selectedPreparation.value?.status) ||
      !!preparationErrors.value[selected.value] ||
      !!selectedPreparation.value?.error
  );
  function preparationFor(id) {
    return state.value.preparation?.items?.find(item => item.session === id);
  }
  function preparationActionLabel(entry, context = false) {
    if (preparationAction(entry) === 'full') return ui.workbench.更新预处理缓存;
    if (preparationAction(entry) === 'pause') return context ? ui.workbench.暂停后台预处理 : ui.workbench.暂停;
    if (entry?.status === 'error') return context ? ui.workbench.重试后台预处理 : ui.workbench.重试;
    return context ? ui.workbench.继续后台预处理 : ui.workbench.继续;
  }
  function preparationProgress(entry) {
    const total = Number(entry?.totalSeconds) || 0;
    return total > 0
      ? Math.max(0, Math.min(1, (Number(entry?.preparedSeconds) || 0) / total))
      : entry?.status === 'ready'
        ? 1
        : 0;
  }
  function preparationReason(entry) {
    if (entry?.status === 'exported')
      return entry.reason === 'edited' ? ui.workbench.已保留旧成片 : ui.workbench.整场已导出说明;
    if (entry?.status === 'ready') return '';
    if (!preparationEnabled.value) return ui.workbench.自动预处理已关闭请在设置中开启;
    if (['space', 'disk', 'capacity', 'space-check'].includes(entry?.reason))
      return entry.error || ui.workbench.预处理空间检查未通过可重试;
    if (entry?.status === 'error') return entry.error || ui.workbench.预处理暂未完成可稍后重试;
    if (entry?.status === 'preparing') return ui.workbench.预处理可暂停说明;
    const reasons = {
      recording: ui.workbench.正在录制空闲后继续,
      connection: ui.workbench.等待录制核心连接,
      preview: ui.workbench.播放优先预览结束后继续,
      export: ui.workbench.正在导出完成后继续,
      indexing: ui.workbench.素材正在整理完成后继续,
      compaction: ui.workbench.素材正在整理完成后继续,
      source: ui.workbench.素材尚未准备好稍后继续,
      space: ui.workbench.磁盘可用空间不足腾出空间后继续,
      disabled: ui.workbench.自动预处理已关闭请在设置中开启,
      foreground: ui.workbench.当前操作优先空闲后继续,
      idle: ui.workbench.等待空闲后开始,
      user: ui.workbench.已手动暂停可随时继续,
    };
    return (
      reasons[entry?.reason] ||
      (['queued', 'waiting'].includes(entry?.status)
        ? ui.workbench.等待后台空闲
        : entry?.status === 'paused'
          ? ui.workbench.已手动暂停可随时继续
          : '')
    );
  }
  function preparationActionBlock(session, action = preparationAction(preparationFor(session?.id))) {
    const current = materialSessions.value.find(item => item.id === session?.id);
    if (!current) return ui.workbench.素材已被删除;
    if (preparationSettingsBusy.value || preparationBusyIds.value.includes(current.id))
      return ui.workbench.正在更新预处理状态;
    if (action === 'selection') return '';
    if (action !== 'pause' && !preparationEnabled.value) return ui.workbench.请在设置中开启后台预处理;
    if (action === 'full') return '';
    if (current.status !== 'finished') return ui.workbench.录制或整理完成后可开始后台预处理;
    return current.duration > 0 ? '' : ui.workbench.这份素材暂时没有可预处理的画面;
  }
  function applyPreparation(value) {
    if (value && typeof value.enabled === 'boolean' && Array.isArray(value.items)) state.value.preparation = value;
  }
  async function updatePreparationSettings(values) {
    if (preparationSettingsBusy.value) return;
    preparationSettingsBusy.value = true;
    preparationEnabledDraft.value = values.enabled ?? null;
    livePreparationEnabledDraft.value = values.liveEnabled ?? null;
    liveFullDraft.value = values.liveFullWhenEmpty ?? null;
    preparationSettingsError.value = '';
    try {
      const result = await api('preparation/settings', values);
      if (isDisposing()) return;
      applyPreparation(result);
      if (values.cacheWarningEnabled === true) cacheWarningDismissed.value = '';
      await refresh();
    } catch (e) {
      if (!isDisposing()) preparationSettingsError.value = e.message;
    } finally {
      preparationSettingsBusy.value = false;
      preparationEnabledDraft.value = null;
      livePreparationEnabledDraft.value = null;
      liveFullDraft.value = null;
    }
  }
  async function saveCacheWarningGB(input) {
    const value = input.valueAsNumber;
    if (value === cacheWarningDisplayGB.value) {
      cacheWarningGBDraft.value = null;
      return;
    }
    if (!Number.isInteger(value) || value < 1 || value > maxCacheWarningInputGB) {
      preparationSettingsError.value = ui.cacheWarning.阈值无效;
    } else {
      await updatePreparationSettings({ cacheWarningGB: value });
    }
    cacheWarningGBDraft.value = null;
  }
  async function acknowledgeCacheWarning(manage = false) {
    if (cacheWarningBusy.value) return;
    cacheWarningBusy.value = true;
    cacheWarningError.value = '';
    const { warningCycle: cycle, warningGiB: thresholdGiB } = state.value.preparation.cache;
    try {
      const result = await api('preparation/cache/acknowledge', { cycle, thresholdGiB });
      if (isDisposing()) return;
      applyPreparation(result);
      if (
        result.cache?.warningAcknowledged &&
        result.cache.warningCycle === cycle &&
        result.cache.warningGiB === thresholdGiB
      )
        cacheWarningDismissed.value = `${thresholdGiB}:${cycle}`;
      await nextTick();
      if (manage)
        await openSettingsSection('.cache-settings', { group: 'advanced', focus: '.cache-settings button' });
    } catch (error) {
      if (!isDisposing()) cacheWarningError.value = error.message;
    } finally {
      cacheWarningBusy.value = false;
    }
  }
  async function acknowledgeCookieWarning(manage = false) {
    if (cookieWarningBusy.value || !cookieWarning.value) return;
    const { platform, generation } = cookieWarning.value;
    cookieWarningBusy.value = true;
    cookieWarningError.value = '';
    try {
      await api(`platform-credentials/${platform}/acknowledge`, { generation });
      if (isDisposing()) return;
      dismissedCookieWarnings.set(platform, generation);
      state.value.credentialWarnings = state.value.credentialWarnings?.filter(
        warning => warning.platform !== platform || warning.generation !== generation
      );
      if (manage) {
        openSettings('advanced');
        cookieSettingsPlatform.value = platform;
        modal.value = 'cookie-management';
      }
    } catch (error) {
      if (!isDisposing()) cookieWarningError.value = error.message;
    } finally {
      cookieWarningBusy.value = false;
    }
  }
  async function clearPreparationCache() {
    if (preparationSettingsBusy.value) return;
    preparationSettingsBusy.value = true;
    preparationSettingsError.value = '';
    try {
      applyPreparation(await api('preparation/cache/clear', {}));
      tell(ui.workbench.缓存清理成功, 'success');
    } catch (e) {
      preparationSettingsError.value = e.message;
    } finally {
      preparationSettingsBusy.value = false;
    }
  }
  function setPreparationEnabled(enabled) {
    return updatePreparationSettings({ enabled });
  }
  function setLivePreparationEnabled(liveEnabled) {
    return updatePreparationSettings({ liveEnabled });
  }
  async function actPreparation(session, action = preparationAction(preparationFor(session?.id))) {
    if (!action) return;
    const blocked = preparationActionBlock(session, action);
    if (blocked) {
      tell(blocked);
      return;
    }
    const id = session.id;
    closeContext();
    preparationBusyIds.value.push(id);
    delete preparationErrors.value[id];
    try {
      const result = await api(`sessions/${encodeURIComponent(id)}/preparation`, { action });
      if (isDisposing()) return;
      applyPreparation(result);
      await refresh();
    } catch (e) {
      if (!isDisposing()) {
        preparationErrors.value[id] = e.message;
        tell(e.message);
      }
    } finally {
      preparationBusyIds.value = preparationBusyIds.value.filter(value => value !== id);
    }
  }
  return {
    cacheWarningGBDraft, cacheWarningBusy, cacheWarningError, maxCacheWarningInputGB, cacheWarningDisplayGB,
    cacheWarningVisible, cookieWarningBusy, cookieWarningError, cookieSettingsPlatform, cookieWarning,
    cookieWarningVisible, preparationBusyIds, preparationErrors, preparationSettingsBusy,
    preparationSettingsError, preparationEnabledDraft, livePreparationEnabledDraft, liveFullDraft,
    preparationEnabled, livePreparationEnabled, selectedPreparation, selectedLivePreparation, menuPreparation,
    menuPreparationAction, menuScopeAction, selectedPreparationAction, selectedPreparationBlock,
    preparationExpanded, preparationActionLabel, preparationProgress, preparationReason, preparationActionBlock,
    updatePreparationSettings, saveCacheWarningGB, acknowledgeCacheWarning, acknowledgeCookieWarning,
    clearPreparationCache, setPreparationEnabled, setLivePreparationEnabled, actPreparation
  };
}

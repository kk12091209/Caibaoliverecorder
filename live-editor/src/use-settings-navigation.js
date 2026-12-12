import { ref, nextTick } from 'vue';

/** Opens settings sections and restores focus after navigation. */
export function useSettingsNavigation({
  state, modal, savedExportDirectory, exportDirectory, closeActionError
}) {
  const settingsTab = ref('general');
  function openCleanup() { return openSettingsSection('.cleanup-settings', { group: 'storage' }); }

  function openPowerStrategySettings() {
    const section = '#settings-recording-power';
    return openSettingsSection(section, { group: 'general', focus: section });
  }

  function openUpdateSettings() { return openSettingsSection('#settings-updates-title', { group: 'version', focus: '#settings-updates-title' }); }
  function openAbout() { return openSettingsSection('#settings-about-title', { group: 'version', focus: '#settings-about-title' }); }
  async function openSettingsSection(selector, { group, focus } = {}) {
    openSettings(group);
    await nextTick();
    document.querySelector(selector)?.scrollIntoView({ block: 'center' });
    if (focus) document.querySelector(focus)?.focus({ preventScroll: focus === selector });
  }
  function openSettings(group = 'general') {
    const current = state.value.paths?.exports || '';
    savedExportDirectory.value = current;
    exportDirectory.value = current;
    closeActionError.value = '';
    settingsTab.value = group;
    modal.value = 'settings';
  }
  return {
    settingsTab, openSettingsSection, openSettings, openCleanup, openPowerStrategySettings, openUpdateSettings, openAbout
  };
}

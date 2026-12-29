// REMOVE_AFTER_2027_01_10. Never apply this from a background service or GET.
import { greetingActive } from '../shared/new-year-2027.js';
import { WORKBENCH_THEME_SETTING, savedWorkbenchTheme } from '../shared/workbench-theme.js';

const seenKey = 'new-year-2027-welcome-seen';

export function claimNewYearGreeting(store, now = Date.now()) {
  // User settings live in SQLite. The local port (and hence localStorage) can change.
  if (!greetingActive(now) || store.setting(seenKey) === true) {
    return { play: false, theme: savedWorkbenchTheme(store) };
  }
  return store.transaction(() => {
    if (store.setting(seenKey) === true) return { play: false, theme: savedWorkbenchTheme(store) };
    store.setting(WORKBENCH_THEME_SETTING, 'newYear2027');
    store.setting(seenKey, true);
    return { play: true, theme: 'newYear2027' };
  });
}

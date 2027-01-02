// REMOVE_AFTER_2027_01_10. Never apply this from a background service or GET.
import { greetingActive } from '../shared/new-year-2027.js';
import { WORKBENCH_THEME_SETTING, savedWorkbenchTheme } from '../shared/workbench-theme.js';

// One extra welcome for 0.5.1, even for users who saw the preview.
const previousWelcome = 'new-year-2027-welcome-seen';
const seenKey = 'new-year-2027-welcome-seen-0.5.1';

export function claimNewYearGreeting(store, now = Date.now()) {
  // User settings live in SQLite. The local port (and hence localStorage) can change.
  if (!greetingActive(now) || store.setting(seenKey) === true) {
    return { play: false, theme: savedWorkbenchTheme(store) };
  }
  return store.transaction(() => {
    if (store.setting(seenKey) === true) return { play: false, theme: savedWorkbenchTheme(store) };
    // A repeat greeting must not undo a later palette selection.
    if (store.setting(previousWelcome) !== true) {
      // Fresh workbenches keep the studio palette under the seasonal greeting.
      // Existing installations retain the original one-off holiday migration.
      if(store.setting(WORKBENCH_THEME_SETTING)!=null)store.setting(WORKBENCH_THEME_SETTING, 'newYear2027');
      store.setting(previousWelcome, true);
    }
    store.setting(seenKey, true);
    return { play: true, theme: savedWorkbenchTheme(store) };
  });
}

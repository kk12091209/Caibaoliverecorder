export const WORKBENCH_THEME_SETTING = 'workbench-color-theme';
export const DEFAULT_WORKBENCH_THEME = 'studio';
export const WORKBENCH_THEMES = Object.freeze([
  'studio', 'newYear2027', 'classic', 'rose', 'blue', 'obsidian', 'silver', 'green', 'yellow', 'midnight',
]);

export function isWorkbenchTheme(value) {
  return WORKBENCH_THEMES.includes(value);
}

export function savedWorkbenchTheme(store) {
  const theme = store.setting(WORKBENCH_THEME_SETTING);
  if(theme==null)return DEFAULT_WORKBENCH_THEME;
  return isWorkbenchTheme(theme) ? theme : 'classic';
}

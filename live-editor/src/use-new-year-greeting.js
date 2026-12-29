// REMOVE_AFTER_2027_01_10. Remove the temporary greeting and replay hook together.
import { computed, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';
import { greetingActive, greetingDeadline, greetingStart, themeAvailable } from '../shared/new-year-2027.js';
import { api } from './api.js';

export function useNewYearGreeting(state) {
  const showGreeting = ref(false);
  const active = ref(greetingActive()), available = ref(themeAvailable());
  provide('newYearThemeAvailable', available);
  let claimed = false, timer, disposed = false;

  function replay() {
    if (active.value && greetingActive() && !document.hidden) showGreeting.value = true;
  }
  // An expired celebration has no DOM event handler. A single click is never bound.
  const replayEvents = computed(() => active.value ? { dblclick: replay } : {});

  async function checkWelcome() {
    clearTimeout(timer);
    if (disposed) return;
    const now = Date.now();
    available.value = themeAvailable(now);
    active.value = greetingActive(now);
    if (now < greetingDeadline) {
      // An editor left open across midnight must wake at the start as well as the cutoff.
      const next = available.value ? greetingDeadline : greetingStart;
      timer = setTimeout(checkWelcome, Math.min(86400000, Math.max(1, next - now)));
    }
    if (!active.value) {
      showGreeting.value = false;
      return;
    }
    if (claimed || !state.value.workbenchTheme || document.hidden) return;
    claimed = true;
    try {
      const result = await api('workbench-theme/new-year-2027', {}, { signal: AbortSignal.timeout(5000) });
      if (disposed || !greetingActive()) return;
      if (result.play) {
        state.value.workbenchTheme = result.theme;
        replay();
      }
    } catch {
      // A temporarily unavailable local backend must not interrupt recording or editing.
      claimed = false;
    }
  }

  watch(() => state.value.workbenchTheme, checkWelcome, { once: true });
  onMounted(() => {
    document.addEventListener('visibilitychange', checkWelcome);
    checkWelcome();
  });
  onBeforeUnmount(() => {
    disposed = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', checkWelcome);
  });
  return { showGreeting, replayEvents };
}

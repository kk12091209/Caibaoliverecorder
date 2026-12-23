import { computed, ref, shallowRef, watch } from 'vue';
import { applyMessageEdit } from '../shared/message-edits.js';
import { api } from './api.js';

const pageSize = 50;

// The panel is mounted per recording. Read the current draft, including edits
// older than the undo history, without loading the rest of the recording.
export function useExcludedMessages(props) {
  const page = ref(1), retry = ref(0), loading = ref(false), failed = ref(false);
  const records = shallowRef(new Map());
  const pages = computed(() => Math.max(1, Math.ceil(props.ids.length / pageSize)));
  watch(pages, count => { page.value = Math.min(page.value, count); });
  const ids = computed(previous => {
    const end = props.ids.length - (page.value - 1) * pageSize;
    const batch = props.ids.slice(Math.max(0, end - pageSize), end).reverse();
    // A save can replace the draft with the same IDs while a lookup is in flight.
    return previous?.length === batch.length && batch.every((id, i) => id === previous[i]) ? previous : batch;
  });
  const rows = computed(() => ids.value.filter(id => records.value.has(id)).map(id => {
    const message = records.value.get(id);
    return message ? applyMessageEdit(message, props.edits) : {id, missing: true};
  }));

  watch([ids, retry], async ([batch], _, onCleanup) => {
    const cached = new Map();
    for (const id of batch) if (records.value.has(id)) cached.set(id, records.value.get(id));
    records.value = cached;
    const pending = batch.filter(id => !cached.has(id));
    failed.value = false;
    loading.value = pending.length > 0;
    if (!loading.value) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    try {
      const result = await api('sessions/' + props.session + '/excluded-messages', {ids: pending, includeGiftId: true}, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
      });
      if (controller.signal.aborted) return;
      const found = new Map(result.rows.map(row => [row.id, row]));
      const next = new Map(cached);
      for (const id of pending) next.set(id, found.get(id) ?? null);
      records.value = next;
    } catch {
      if (!controller.signal.aborted) failed.value = true;
    } finally {
      if (!controller.signal.aborted) loading.value = false;
    }
  }, {immediate: true});
  return {page, pages, rows, loading, failed, reload: () => retry.value++};
}

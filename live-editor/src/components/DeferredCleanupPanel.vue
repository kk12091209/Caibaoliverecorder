<script setup>
import { computed, nextTick, ref, watch } from 'vue';
import { ui } from '../../shared/ui-copy.js';

const props = defineProps({
  queue: {type:Object, required:true},
  stopping: String,
  formatDate: {type:Function, required:true},
});
const emit = defineEmits(['stop']);
const copy = ui.workbench;
const selected = ref('');
const summary = ref(null);
const cancelButton = ref(null);
const groups = computed(() => {
  const rows = props.queue.groups.map(group => ({
    ...group, label: group.created ? group.title + ' · ' + props.formatDate(group.created) : group.title,
  }));
  const seen = new Set(), repeated = new Set();
  for (const {label} of rows) {
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  return rows.map(group => ({...group, showId:repeated.has(group.label)}));
});
watch(() => groups.value.some(group => group.session === selected.value), present => {
  if (!present) selected.value = '';
});
async function choose(session) {
  selected.value = session;
  await nextTick();
  cancelButton.value?.[0]?.focus();
}
function cancel() {
  const previous = selected.value;
  selected.value = '';
  void nextTick(() => document.getElementById('stop-deferred-' + previous)?.focus());
}
function confirm(session) {
  if (props.stopping || selected.value !== session) return;
  selected.value = '';
  emit('stop', session);
  void nextTick(() => summary.value?.focus());
}
</script>

<template>
  <details class="cleanup-settings deferred-cleanup" @toggle="!$event.target.open && (selected='')">
    <summary ref="summary">{{ copy.后台待补清(queue.count) }}</summary>
    <p v-if="queue.busyReason" class="muted">{{ queue.busyReason }}</p>
    <div v-for="group in groups" :key="group.session">
      <div class="cleanup-row">
        <div>
          <strong>{{ group.label }}</strong>
          <small v-if="group.showId">{{ copy.补清素材编号(group.session) }}</small>
          <small>{{ copy.后台待补清(group.count) }} · {{ group.reason }}</small>
        </div>
        <button :id="'stop-deferred-'+group.session" class="button small" type="button"
          :disabled="!!stopping" :aria-expanded="selected===group.session"
          @click="choose(group.session)">{{ copy.停止补清保留文件 }}</button>
      </div>
      <div v-if="selected===group.session" class="setting-info" role="alertdialog" :aria-label="copy.确认停止补清"
        :aria-describedby="'stop-deferred-info-'+group.session" @keydown.esc.stop.prevent="cancel">
        <p :id="'stop-deferred-info-'+group.session">{{ copy.停止补清范围(group.label,group.count) }}
          <small v-if="group.showId">{{ copy.补清素材编号(group.session) }}</small>
        </p>
        <div class="confirm-actions">
          <button ref="cancelButton" class="button small" type="button" @click="cancel">{{ ui.common.取消 }}</button>
          <button class="button small" type="button" :disabled="!!stopping" @click="confirm(group.session)">{{ copy.确认停止补清 }}</button>
        </div>
      </div>
    </div>
  </details>
</template>

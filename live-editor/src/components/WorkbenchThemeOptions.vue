<script setup>
import { computed, inject } from 'vue';
import { Check } from 'lucide-vue-next';
import { ui } from '../../shared/ui-copy.js';
import { WORKBENCH_THEMES } from '../../shared/workbench-theme.js';

const { theme: themeCopy } = ui.workbench;
const props = defineProps({ theme: { type: String, required: true }, saving: Boolean });
// REMOVE_AFTER_2027_01_10: keep the palette and remove this temporary opening-date gate.
const available = inject('newYearThemeAvailable', null);
const themes = computed(() => available?.value === false && props.theme !== 'newYear2027'
  ? WORKBENCH_THEMES.filter(id => id !== 'newYear2027') : WORKBENCH_THEMES);
const emit = defineEmits(['select']);
</script>

<template>
  <button v-for="id in themes" :key="id" type="button"
    class="theme-option" :aria-label="themeCopy[id]" :aria-pressed="theme===id"
    :disabled="saving" @click="emit('select',id)">
    <span class="theme-swatch" :data-workbench-theme="id" aria-hidden="true">
      <Check v-if="theme===id" :size="14" :stroke-width="3"/>
    </span>
    {{ themeCopy[id] }}
  </button>
</template>

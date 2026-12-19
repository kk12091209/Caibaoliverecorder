<script setup>
import { Check } from 'lucide-vue-next';
import { ui } from '../../shared/ui-copy.js';
import { WORKBENCH_THEMES } from '../../shared/workbench-theme.js';

const { theme: themeCopy } = ui.workbench;
defineProps({ theme: { type: String, required: true }, saving: Boolean });
const emit = defineEmits(['select']);
</script>

<template>
  <button v-for="id in WORKBENCH_THEMES" :key="id" type="button"
    class="theme-option" :aria-label="themeCopy[id]" :aria-pressed="theme===id"
    :disabled="saving" @click="emit('select',id)">
    <span class="theme-swatch" :data-workbench-theme="id" aria-hidden="true">
      <Check v-if="theme===id" :size="14" :stroke-width="3"/>
    </span>
    {{ themeCopy[id] }}
  </button>
</template>

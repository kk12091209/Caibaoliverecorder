<script setup>
import { ref, watch, onMounted } from 'vue';
import { X } from 'lucide-vue-next';
import { ui } from '../../shared/ui-copy.js';
import { useExcludedMessages } from '../use-excluded-messages.js';
import MessageBody from './MessageBody.vue';

const props = defineProps({
  session: {type: String, required: true},
  ids: {type: Array, required: true},
  edits: Object,
  busy: Boolean
});
defineEmits(['close', 'restore']);
const {page, pages, rows, loading, failed, reload} = useExcludedMessages(props);
const list = ref(null), closeButton = ref(null);
onMounted(() => closeButton.value.focus({preventScroll: true}));
watch(page, () => { list.value.scrollTop = 0; });
</script>

<template>
  <section class="excluded-panel" aria-labelledby="excluded-heading" @keydown.space.stop>
    <header>
      <h2 id="excluded-heading">{{ ui.messages.已排除的弹幕与礼物 }}</h2>
      <button ref="closeButton" type="button" class="icon-button" :aria-label="ui.messages.返回列表"
        :title="ui.messages.返回列表" @click="$emit('close')"><X :size="16" aria-hidden="true"/></button>
    </header>
    <div ref="list" class="excluded-list" tabindex="0" :aria-busy="loading">
      <div v-for="message in rows" :key="message.id" class="danmaku-row">
        <div :id="'excluded-'+message.id" class="message-main">
          <span v-if="message.missing" class="missing-message">{{ ui.messages.原记录不可用 }}</span>
          <MessageBody v-else :message="message"/>
        </div>
        <button type="button" class="text-button message-restore" :disabled="busy" :aria-describedby="'excluded-'+message.id"
          :title="message.missing?ui.messages.解除排除:ui.workbench.恢复到剪辑" @click="$emit('restore',message.id)">
          {{ message.missing?ui.messages.解除排除:ui.workbench.恢复 }}
        </button>
      </div>
      <div v-if="loading" role="status">{{ ui.messages.加载中 }}</div>
      <div v-else-if="failed" role="alert">
        {{ ui.messages.加载排除记录失败 }}
        <button type="button" class="text-button" @click="reload">{{ ui.workbench.重试 }}</button>
      </div>
    </div>
    <div v-if="pages>1" class="excluded-pages">
      <button type="button" class="text-button" :disabled="page<=1" @click="page--">{{ ui.messages.上一页 }}</button>
      <span aria-live="polite">{{ page }} / {{ pages }}</span>
      <button type="button" class="text-button" :disabled="page>=pages" @click="page++">{{ ui.messages.下一页 }}</button>
    </div>
  </section>
</template>

<style scoped>
header, .excluded-pages {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px 8px 16px;
  background: var(--feed-controls-surface, var(--stage));
}
header { border-bottom: 1px solid var(--line); }
h2 { font-size: 14px; }
header .icon-button { width: 28px; height: 28px; }
.excluded-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 6px;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--line-strong) transparent;
}
.excluded-list:focus-visible { outline: 2px solid var(--mint); outline-offset: -2px; }
.danmaku-row { padding: 12px 8px; align-items: center; }
.danmaku-row + .danmaku-row { border-top: 1px solid var(--line); border-radius: 0; }
.message-main { line-height: 1.5; }
.message-restore {
  align-self: flex-start;
  padding: 0 8px;
  background: var(--inset-surface);
  border-radius: var(--radius-control);
  font-size: 12px;
  transition: var(--control-motion);
}
.message-restore:hover:enabled { text-decoration: none; background: var(--selected); }
.missing-message, [role="status"], [role="alert"], .excluded-pages { color: var(--muted); font-size: 12px; }
[role="status"], [role="alert"] { padding: 18px 4px; text-align: center; }
.excluded-pages { border-top: 1px solid var(--line); font-variant-numeric: tabular-nums; }
</style>

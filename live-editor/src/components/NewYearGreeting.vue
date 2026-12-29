<script setup>
// REMOVE_AFTER_2027_01_10. This is a UI layer only. Never add it to the video or export renderer.
import { onBeforeUnmount, onMounted, ref } from 'vue';
import animation from '../assets/new-year-2027/greeting.webp';

const emit = defineEmits(['close']);
const dialog = ref(null);
const source = ref('');
let timer;
const controller = new AbortController();
const close = () => emit('close');

onMounted(async () => {
  dialog.value.showModal();
  timer = setTimeout(close, 6500);
  try {
    // A fresh object URL restarts the one-shot WebP even when WebKit caches its final frame.
    const response = await fetch(animation, { signal: controller.signal });
    if (!response.ok) return close();
    const blob = await response.blob();
    if (!controller.signal.aborted) source.value = URL.createObjectURL(blob);
  } catch {
    if (!controller.signal.aborted) close();
  }
});
function loaded() {
  clearTimeout(timer);
  // 90 WebP frames × 50 ms at 0.8×, for both first open and replay.
  timer = setTimeout(close, 4500);
}
onBeforeUnmount(() => {
  controller.abort();
  clearTimeout(timer);
  if (source.value) URL.revokeObjectURL(source.value);
  dialog.value?.close();
});
</script>

<template>
  <dialog ref="dialog" class="ny-greeting" aria-label="2027 新年快乐" @cancel.prevent="close"
    @keydown.stop @click="close">
    <img v-if="source" :src="source" alt="小菜包祝你新年快乐" draggable="false" @load="loaded" @error="close"/>
    <button type="button" autofocus>跳过</button>
  </dialog>
</template>

<style scoped>
.ny-greeting {
  position: fixed; inset: 0; margin: 0; border: 0; padding: 0; overflow: hidden;
  max-width: none; max-height: none; width: 100%; height: 100%; background: transparent;
  cursor: pointer; user-select: none; color: white;
}
.ny-greeting::backdrop { background: rgb(74 10 25 / 68%); backdrop-filter: blur(1.4px); }
.ny-greeting img { display: block; width: 100%; height: 100%; object-fit: contain; pointer-events: none; }
.ny-greeting button {
  position: absolute; top: 68px; right: 20px; background: #3a0c18a6; border: 1px solid #fff4;
  color: #fff8ed; padding: 8px 20px; font-size: 14px; border-radius: 2em;
}
.ny-greeting button:is(:focus-visible,:hover) { outline: 2px solid #ffe399; }
@media (prefers-reduced-motion: no-preference) {
  .ny-greeting::backdrop { animation: ny-veil 4.5s both; }
  @keyframes ny-veil { 0%, 100% { opacity: 0; } 8%, 90% { opacity: 1; } }
}
</style>

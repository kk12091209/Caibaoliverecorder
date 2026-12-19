<script setup>
import { computed, ref, watch } from 'vue';
import { ui } from '../../shared/ui-copy.js';
import { recorderStatusDetails } from '../recorder-status.js';
import PlatformBadge from './PlatformBadge.vue';

const props = defineProps({
  recorder: { type: Object, required: true },
  rooms: { type: Array, default: () => [] },
  anchors: { type: Array, default: () => [] },
  connected: Boolean,
  label: String,
});
const opened = ref(false);
const root = ref(null);
const trigger = ref(null);
const details = computed(() => recorderStatusDetails(props.recorder, props.rooms, props.connected, props.anchors));
const roomPlatforms = computed(() => details.value.filter(platform => platform.rooms.length));

function outside(event) {
  if (!root.value?.contains(event.target)) opened.value = false;
}

function escape(event) {
  if (event.key !== 'Escape') return;
  event.stopPropagation();
  event.preventDefault();
  opened.value = false;
  trigger.value?.focus();
}

watch(opened, (open, _, onCleanup) => {
  if (!open) return;
  // Let the same outside click reach the workbench, even if its target stops bubbling.
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  document.addEventListener('pointerdown', outside, options);
  document.addEventListener('focusin', outside, options);
  document.addEventListener('keydown', escape, options);
  onCleanup(() => controller.abort());
});
</script>

<template>
  <div ref="root" class="core-status-wrap" @keydown.stop>
    <button ref="trigger" type="button" class="core-status" :aria-expanded="opened"
      :aria-controls="opened ? 'recorder-status-details' : undefined" @click="opened = !opened">
      <i :class="{ online: recorder.online }"/>{{ label }}
    </button>
    <section v-if="opened" id="recorder-status-details" class="recorder-status-details" :aria-label="label">
      <h2>{{ ui.recorderStatus.平台服务 }}</h2>
      <div v-for="platform in details" :key="platform.platform" class="recorder-service-row" :title="platform.error">
        <PlatformBadge :platform="platform.platform" decorative compact/>
        <strong>{{ platform.label }}</strong>
        <span v-if="platform.idle" class="recorder-service-idle">{{ platform.idle }}</span>
        <span class="recorder-service-state" :class="{ 'recorder-status-error': platform.failed }">
          {{ platform.status }}
        </span>
      </div>
      <div v-if="roomPlatforms.length" class="recorder-status-rooms" tabindex="0" role="group" :aria-label="ui.recorderStatus.直播间">
        <table>
          <thead>
            <tr>
              <th scope="col">{{ ui.recorderStatus.直播间 }}</th>
              <th scope="col">{{ ui.recorderStatus.视频录制 }}</th>
              <th scope="col">{{ ui.recorderStatus.弹幕采集 }}</th>
            </tr>
          </thead>
          <tbody v-for="platform in roomPlatforms" :key="platform.platform" :aria-label="platform.label">
            <tr v-for="room in platform.rooms" :key="room.id">
              <th scope="row">
                <div class="recorder-room-name">
                  <PlatformBadge :platform="platform.platform" compact/>
                  <span :title="room.name">{{ room.name }}</span>
                </div>
              </th>
              <td :title="room.videoHint" :class="{ 'recorder-status-error': room.videoFailed, 'is-recording': room.video === ui.common.录制中 }">
                {{ room.video }}
              </td>
              <td :title="room.chatHint" :class="{ 'recorder-status-error': room.chatFailed, 'is-connected': room.chat === ui.recorderStatus.已连接 }">
                {{ room.chat }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

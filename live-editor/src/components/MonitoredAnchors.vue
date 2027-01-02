<script setup>
import { computed } from 'vue';
import { LoaderCircle, MoreHorizontal, Play, Square } from 'lucide-vue-next';
import { ui } from '../../shared/ui-copy.js';
import { anchorRecordingControl, monitoredAnchorStatus, roomAvailable } from '../room-status.js';
import PlatformBadge from './PlatformBadge.vue';

const props = defineProps({
  anchors: { type: Array, default: () => [] },
  recorder: { type: Object, required: true },
  busy: { type: Array, default: () => [] },
  menuKey: { type: String, default: '' },
});
defineEmits(['action', 'menu']);

const roomNumber = anchor => anchor.ownWebRid ||
  (anchor.platform === 'douyin' ? (anchor.legacy ? anchor.webRid : '') : anchor.roomId) || '—';
const cards = computed(() => props.anchors.map(anchor => ({
  anchor,
  number: roomNumber(anchor),
  control: anchorRecordingControl(anchor),
  ...monitoredAnchorStatus(anchor),
})));
</script>

<template>
  <article
    v-for="{ anchor, number, recording, label, detail, warning, control } in cards"
    :key="anchor.key"
    :data-anchor-key="anchor.key"
    class="monitored-anchor"
    :data-recording="recording"
    :aria-label="ui.anchors.监控主播 + anchor.name"
    @contextmenu.prevent.stop="$emit('menu', $event, anchor)"
    @click.ctrl.exact.capture.prevent.stop="$emit('menu', $event, anchor)"
    @keydown.shift.f10.prevent.stop="$emit('menu', $event, anchor)"
    @keydown.context-menu.prevent.stop="$emit('menu', $event, anchor)"
  >
    <div class="anchor-heading">
      <PlatformBadge :platform="anchor.platform" class="anchor-platform"/>
      <div class="anchor-identity">
        <strong :title="anchor.name">{{ anchor.name || ui.anchors.主播 }}</strong>
        <div class="anchor-room" :title="ui.anchors.本人直播间 + number">{{ ui.anchors.本人直播间 }}{{ number }}</div>
      </div>
      <button
        type="button"
        class="anchor-menu-trigger"
        :aria-label="ui.anchors.监控主播 + anchor.name + ' · ' + ui.anchors.主播操作"
        :title="ui.anchors.主播操作"
        :aria-expanded="menuKey === anchor.key"
        aria-haspopup="menu"
        @pointerdown.stop
        @click="$emit('menu', $event, anchor)"
      ><MoreHorizontal :size="16" aria-hidden="true"/></button>
    </div>
    <div class="anchor-summary">
      <span class="anchor-status" role="status" :title="detail"
        :class="{ 'is-enabled': control.action === 'stop', 'has-warning': warning }">
        <i aria-hidden="true"/>{{ label }}
      </span>
      <button v-if="!(anchor.policyPending && anchor.storageFullStopped)" type="button"
        class="anchor-toggle" :class="{ 'is-stopped': control.action === 'start' }"
        :disabled="busy.includes(anchor.key) || !roomAvailable(anchor, recorder)"
        :aria-label="control.label" @click="$emit('action', anchor, control.action)">
        <LoaderCircle v-if="busy.includes(anchor.key)" :size="12" class="spin" aria-hidden="true"/>
        <Play v-else-if="control.action === 'start'" :size="11" fill="currentColor" aria-hidden="true"/>
        <Square v-else :size="10" fill="currentColor" aria-hidden="true"/>
        <span>{{ control.text }}</span>
      </button>
    </div>
    <p v-if="warning" class="anchor-warning" role="status">{{ warning }}</p>
  </article>
</template>

<style scoped>
.monitored-anchor {
  --gutter: 12px;
  margin-top: 10px;
  min-width: 0;
  color: var(--text);
  background:
    radial-gradient(ellipse 74% 110% at 100% 0%, rgba(var(--accent-rgb), .12), transparent),
    linear-gradient(125deg, rgba(var(--accent-rgb), .055), transparent 44%),
    var(--monitor-surface);
  border: 1px solid var(--control-edge);
  border-radius: var(--radius-card);
  box-shadow: var(--control-glint), 0 1px 2px rgba(var(--line-rgb), .09), 0 5px 12px -5px rgba(var(--line-rgb), .17);
  transition: border-color .16s, box-shadow .16s;
}
.monitored-anchor:is(:hover, :focus-within) {
  border-color: color-mix(in srgb, var(--accent) 32%, var(--monitor-edge));
  box-shadow: var(--control-raised), 0 6px 16px -6px rgba(var(--accent-rgb), .16);
}
.monitored-anchor[data-recording=true] { border-color: var(--monitor-live-edge); }

.anchor-heading, .anchor-summary { display: flex; align-items: center; gap: 8px; }
.anchor-heading { padding: 10px var(--gutter) 9px; }
.anchor-heading .anchor-platform {
  border-radius: 11px;
  box-shadow: var(--control-shadow);
}
.anchor-identity { flex: 1; min-width: 0; }
.anchor-identity strong, .anchor-room { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.anchor-identity strong { font-size: 13px; line-height: 19px; font-weight: 600; }
.anchor-room { margin-top: 2px; font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; color: var(--muted); }
.anchor-menu-trigger {
  display: grid;
  place-items: center;
  align-self: flex-start;
  width: 26px;
  height: 26px;
  margin: -3px -5px 0 0;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--muted);
  transition: var(--control-motion);
}
.anchor-menu-trigger:is(:hover, [aria-expanded=true]) { background: var(--anchor-remove-hover); color: var(--accent-dark); }

.anchor-summary {
  justify-content: space-between;
  margin-inline: var(--gutter);
  padding-block: 8px;
  background: linear-gradient(90deg, var(--line), var(--line) 65%, transparent) top / 100% 1px no-repeat;
}
.anchor-status {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 8px;
  padding-left: 3px;
  color: var(--muted);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.anchor-status i {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 14%, transparent);
}
.anchor-status:not(.is-enabled, .has-warning) i { opacity: .62; }
.anchor-status.is-enabled { color: var(--status-positive-ink); }
.anchor-status.is-enabled i { color: var(--service-ready-dot); }
.anchor-status.has-warning, .anchor-status.has-warning i { color: var(--warning-text); }
[data-recording=true] .anchor-status { color: var(--danger-text); font-weight: 600; }
[data-recording=true] .anchor-status i { color: var(--danger); opacity: 1; }
.anchor-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  gap: 5px;
  padding: 3px 10px;
  min-height: 28px;
  border-radius: 14px;
  border: 1px solid var(--control-edge);
  background: var(--control-face);
  box-shadow: var(--control-shadow);
  color: var(--text);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  transition: var(--control-motion);
}
.anchor-toggle:not(.is-stopped):hover:enabled { color: var(--danger-text); border-color: var(--invalid-edge); background: var(--danger-surface); }
.anchor-toggle.is-stopped { color: var(--accent-dark); background: var(--control-tint); border-color: rgba(var(--accent-rgb), .26); }
.anchor-toggle.is-stopped:hover:enabled {
  color: var(--primary-ink, var(--on-solid-action));
  background: var(--primary-fill);
  border-color: var(--accent);
}
.anchor-toggle.is-stopped:hover:enabled:not(:active) { box-shadow: var(--primary-shadow); }
.anchor-warning {
  margin: 0 var(--gutter) 9px;
  padding-top: 7px;
  border-top: 1px solid var(--warning-edge);
  color: var(--warning-text);
  font-size: 11px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
@media (min-width: 601px) and (max-width: 1199px) {
  .monitored-anchor { --gutter: 9px; }
  .anchor-heading, .anchor-summary { gap: 5px; }
  .anchor-heading .anchor-platform { --badge-size: 28px; --badge-icon-size: 18px; border-radius: 9px; }
  .anchor-identity strong { font-size: 12px; }
  .anchor-toggle { padding-inline: 7px; }
}
@media (prefers-reduced-motion: reduce) {
  .monitored-anchor { transition: none; }
}
</style>

<script setup>
import {computed} from 'vue';
import {Film,Radio,Settings,MessagesSquare} from 'lucide-vue-next';
import {ui} from '../../shared/ui-copy.js';
import {recordingIndex,roomRecording} from '../studio-state.js';
import {monitoredAnchorStatus} from '../room-status.js';
import PlatformBadge from './PlatformBadge.vue';

const props=defineProps({anchors:Array,sessions:Array,selected:String,posters:Object,pane:String,pinned:String});
defineEmits(['preview','leave','toggle','monitor','show-menu','settings','about']);
const recordings=computed(()=>recordingIndex(props.sessions));
const items=computed(()=>props.anchors.map(anchor=>{
  const session=roomRecording(anchor,recordings.value);
  const status=monitoredAnchorStatus(anchor);
  return {anchor,session,recording:status.recording,title:anchor.name+' · '+status.label};
}));
</script>

<template>
  <nav class="studio-rail" :aria-label="ui.studio.监控与素材" @keydown.space.stop>
    <div class="rail-tools rail-library">
      <button type="button" :aria-label="ui.workbench.监控主播" :title="ui.workbench.监控主播"
        :aria-expanded="pane==='rooms'" :aria-pressed="pinned==='rooms'"
        @pointerenter="$emit('preview','rooms',$event)" @pointerleave="$emit('leave',$event)"
        aria-controls="room-panel" @click="$emit('toggle','rooms')">
        <Radio aria-hidden="true"/>{{ ui.studio.监控 }}
      </button>
      <button type="button" :aria-label="ui.workbench.录像素材" :title="ui.workbench.录像素材"
        :aria-expanded="pane==='materials'" :aria-pressed="pinned==='materials'"
        @pointerenter="$emit('preview','materials',$event)" @pointerleave="$emit('leave',$event)"
        aria-controls="material-panel" @click="$emit('toggle','materials')">
        <Film aria-hidden="true"/>{{ ui.studio.素材 }}
      </button>
    </div>
    <div v-if="items.length" class="room-shortcuts">
      <button v-for="{anchor,session,recording,title} in items" :key="anchor.key" type="button"
        class="room-shortcut" :class="{'is-live':recording}" :aria-pressed="!!session&&selected===session.id"
        :aria-label="ui.studio.打开主播+' '+title" :title="title" aria-haspopup="menu"
        @click.exact="$emit('monitor',anchor,session)" @click.ctrl.exact.prevent.stop="$emit('show-menu',$event,anchor)" @contextmenu.stop.prevent="$emit('show-menu',$event,anchor)"
        @keydown.shift.f10.stop.prevent="$emit('show-menu',$event,anchor)"
        @keydown.context-menu.stop.prevent="$emit('show-menu',$event,anchor)">
        <img v-if="session&&posters[session.id]" :src="posters[session.id]" alt=""/>
        <span v-else-if="anchor.name" class="room-initial">
          {{ Array.from(anchor.name.trim())[0] }}<PlatformBadge :platform="anchor.platform" compact decorative/>
        </span>
        <PlatformBadge v-else :platform="anchor.platform" decorative/>
      </button>
    </div>
    <div class="rail-tools rail-bottom">
      <button type="button" :aria-label="ui.workbench.联系我们" :title="ui.workbench.联系我们" @click="$emit('about')"><MessagesSquare/></button>
      <button type="button" class="workbench-settings-trigger" :aria-label="ui.workbench.设置" :title="ui.workbench.设置" @click="$emit('settings')"><Settings/></button>
    </div>
  </nav>
</template>

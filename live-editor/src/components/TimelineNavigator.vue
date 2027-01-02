<script setup>
import { ui } from '../../shared/ui-copy.js';

import {computed,ref,watch,onMounted,onBeforeUnmount} from 'vue';
import {formatVideoTime as format} from '../video-time.js';

const props=defineProps({duration:{type:Number,default:0},from:{type:Number,default:0},to:{type:Number,default:0},disabled:Boolean});
const emit=defineEmits(['pan','start','end']);
const track=ref(null),dragging=ref(false),trackWidth=ref(0);let drag=null,keyboardActive=false,observer;
const span=computed(()=>Math.max(0,props.to-props.from));
const maxFrom=computed(()=>Math.max(0,props.duration-span.value));
const thumbWidth=computed(()=>Math.min(trackWidth.value,Math.max(38,props.duration>0?span.value/props.duration*trackWidth.value:trackWidth.value)));
const travel=computed(()=>Math.max(0,trackWidth.value-thumbWidth.value));
const movable=computed(()=>!props.disabled&&maxFrom.value>.001&&travel.value>0);
const thumbStyle=computed(()=>({left:(maxFrom.value>0?Math.max(0,Math.min(1,props.from/maxFrom.value))*travel.value:0)+'px',width:thumbWidth.value+'px'}));
const description=computed(()=>ui.timeline.可见时间范围(format(props.from), format(props.to), format(props.duration)));
function pan(from){emit('pan',Math.max(0,Math.min(maxFrom.value,from)));}
function pointerDown(event){
  if(!movable.value||event.button!==0||drag)return;
  event.preventDefault();track.value.focus({preventScroll:true});
  const rect=track.value.getBoundingClientRect();if(!travel.value)return;
  const grabbed=event.target.closest('.timeline-nav-thumb');
  const scale=maxFrom.value/travel.value;
  const from=grabbed?props.from:Math.max(0,Math.min(maxFrom.value,(event.clientX-rect.left-track.value.clientLeft-thumbWidth.value/2)*scale));
  drag={pointer:event.pointerId,x:event.clientX,from,scale};dragging.value=true;
  track.value.setPointerCapture(event.pointerId);emit('start');if(!grabbed)pan(from);
}
function pointerMove(event){
  if(drag?.pointer!==event.pointerId||event.clientX===drag.x)return;
  const delta=(event.clientX-drag.x)*drag.scale*(event.shiftKey ? .1 : 1);
  drag.x=event.clientX;
  drag.from=Math.max(0,Math.min(maxFrom.value,drag.from+delta));
  pan(drag.from);
}
function endDrag(){if(!drag)return;const pointer=drag.pointer;drag=null;dragging.value=false;if(track.value?.hasPointerCapture(pointer))track.value.releasePointerCapture(pointer);emit('end');}
function pointerEnd(event){
  if(event.pointerId!==drag?.pointer)return;
  if(event.type==='pointerup')pointerMove(event);
  endDrag();
}
function endKeyboard(){if(keyboardActive){keyboardActive=false;emit('end');}}
function endInteraction(){endDrag();endKeyboard();}
function keyPan(event){
  const step=event.shiftKey?span.value/2:Math.min(1,span.value/10);
  const from=event.key==='ArrowLeft'?props.from-step:event.key==='ArrowRight'?props.from+step:event.key==='PageUp'?props.from-span.value:event.key==='PageDown'?props.from+span.value:event.key==='Home'?0:event.key==='End'?maxFrom.value:null;
  if(from===null)return;event.preventDefault();if(movable.value){if(!keyboardActive){keyboardActive=true;emit('start');}pan(from);}
}
watch(movable,value=>{if(!value)endInteraction();});
onMounted(()=>{
  trackWidth.value=track.value.clientWidth;
  observer=new ResizeObserver(entries=>{const width=Math.max(0,entries[0]?.contentRect.width||0);if(width!==trackWidth.value){endInteraction();trackWidth.value=width;}});
  observer.observe(track.value);window.addEventListener('blur',endInteraction);
});
onBeforeUnmount(()=>{observer?.disconnect();window.removeEventListener('blur',endInteraction);endInteraction();});
</script>

<template>
  <div class="timeline-navigator" :class="{dragging,disabled:!movable}">
    <div ref="track" class="timeline-nav-track" role="scrollbar" :aria-label="ui.timeline.时间轴横向查看" aria-orientation="horizontal" aria-controls="timeline-tracks" :tabindex="movable?0:-1" :aria-disabled="!movable" :aria-valuemin="0" :aria-valuemax="maxFrom" :aria-valuenow="from" :aria-valuetext="description" :title="movable?ui.timeline.时间轴横向导航提示: ui.timeline.放大时间轴后可在这里横向拖动查看" @pointerdown="pointerDown" @pointermove="pointerMove" @pointerup="pointerEnd" @pointercancel="pointerEnd" @lostpointercapture="pointerEnd" @keydown.stop="keyPan" @keyup.stop="endKeyboard" @blur="endInteraction">
      <div class="timeline-nav-thumb" :style="thumbStyle"><span/></div>
    </div>
  </div>
</template>

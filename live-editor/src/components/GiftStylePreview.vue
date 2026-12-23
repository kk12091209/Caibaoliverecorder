<script setup>
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue';
import GiftOverlay from './GiftOverlay.vue';
import { giftMetrics, giftRegions } from '../../shared/gift-layout.js';
import {configuredGifts} from '../../shared/gift-appearance.js';
import {previewChats} from '../gift-preview.js';
import {api} from '../api.js';

const props=defineProps({ style:Object, disabled:Boolean, active:{type:String,default:'gift'} });
const emit=defineEmits(['select','height']);
const width=1920,height=1080;
const canvas=ref(null),scene=ref('daily'),editing=ref(true),playing=ref(false),time=ref(.85);
const labels={gift:'普通礼物区',sc:'醒目留言区'};
const scenes=[{id:'daily',name:'日常'},{id:'full',name:'满列'},{id:'burst',name:'密集连发'}];
let animation,begin=null,drag=null;
const metrics=computed(()=>giftMetrics(width,height,props.style));
const regions=computed(()=>giftRegions(metrics.value,props.style));
const outline=key=>{
  const region=regions.value[key];
  return {left:region.x/width*100+'%',width:region.width/width*100+'%',
    top:region.top/height*100+'%',height:(region.end-region.top)/height*100+'%'};
};
function step(now){
  begin??=now;
  time.value=((now-begin)/1000+.3)%12;
  animation=requestAnimationFrame(step);
}
function toggle(){
  playing.value=!playing.value;
  if(playing.value){begin=null;animation=requestAnimationFrame(step);}
  else cancelAnimationFrame(animation);
}
function selectScene(next){
  scene.value=next;time.value=next==='daily'?.85:1.65;begin=null;
  if(playing.value)toggle();
}
onBeforeUnmount(()=>cancelAnimationFrame(animation));
function changeHeight(value){
  emit('height',{key:props.active,value:Math.max(1,Math.min(100,Math.round(value)))});
}
function startDrag(event){
  const area=canvas.value.getBoundingClientRect();
  drag={top:area.top,height:area.height,id:event.pointerId,key:props.active};
  event.currentTarget.setPointerCapture(event.pointerId);
}
function stretch(event){
  if(!drag||event.pointerId!==drag.id||drag.key!==props.active)return;
  const pos=(event.clientY-drag.top)/drag.height*height,zone=regions.value[drag.key];
  const {vertical}=metrics.value;
  const length=zone.bottom?height-vertical-pos:pos-vertical;
  changeHeight(length/(height-2*vertical)*100);
}
function keyHeight(event){
  if(!['ArrowUp','ArrowDown','Home','End'].includes(event.key))return;
  event.preventDefault();
  const value=props.style[props.active==='gift'?'giftHeight':'scHeight'];
  changeHeight(event.key==='Home'?1:event.key==='End'?100:value+
    (event.key==='ArrowUp'?-1:1)*(regions.value[props.active].bottom?-1:1));
}
const appearance=inject('giftAppearance',null);
const official=ref([]);
onMounted(async()=>{try{official.value=await api('gift-appearance?preview=1');}catch{/* Text still previews offline. */}});
const examples=[
  {id:'snack',type:'gift',time:.08,platform:'bilibili',name:'辣条',user:previewChats[0].user,count:1},
  {id:'lamp',type:'gift',time:.15,platform:'bilibili',name:'粉丝团灯牌',user:previewChats[1].user,count:3},
  {id:'call',type:'gift',time:.2,platform:'bilibili',name:'打call',user:previewChats[0].user,count:2},
  {id:'guard',type:'guard',time:.35,platform:'bilibili',name:'舰长',user:previewChats[1].user,count:1},
];
const messages=[
  ...previewChats,
  {user:'不困的阿喵',totalPrice:50,text:'今天也来报到啦！'},
  {user:'浅蓝',totalPrice:500,text:'今天的配色真好看！'},
  {user:'慢慢',totalPrice:1000,text:'喜欢这次直播，辛苦啦。'},
  {user:'小云',totalPrice:2000,text:'来晚啦，刚才的演示能再看一遍吗？'},
];
function chat(index,time){
  return {id:'sc-'+index,type:'sc',platform:'bilibili',time,...messages[index%messages.length]};
}
const events=computed(()=>{
  const custom=configuredGifts(appearance?.value);
  const gifts=examples.map(example=>{
    const at=custom.findIndex(g=>g.type===example.type);
    const gift=at<0?official.value.find(g=>g.name===example.name):custom.splice(at,1)[0];
    return {...example,...gift};
  });
  if(scene.value==='daily')return [gifts[0],chat(0,.36),chat(1,.6)];
  const full=Array.from({length:15},(_,i)=>chat(i,.36+i*.068));
  if(scene.value==='full')return [gifts[1],gifts[2],gifts[3],...full];
  return [...gifts,...full,...Array.from({length:14},(_,i)=>chat(i+15,2+i*.44)),
    ...Array.from({length:10},(_,i)=>({...gifts[i%2],id:'burst-'+i,time:1.6+i*.67}))];
});
</script>

<template>
  <div ref="canvas" class="gift-preview-frame">
    <slot/>
    <GiftOverlay :style="props.style" :events="events" :time="time"/>
    <template v-if="editing">
      <div v-for="area in ['gift','sc']" :key="area" class="gift-region"
           :class="{ 'selected-region':area===active, 'sc-region':area==='sc' }" :style="outline(area)">
        <span class="gift-region-name">{{labels[area]}}</span>
        <button v-if="area===active" type="button" class="gift-region-handle"
                :class="{'at-top':regions[area].bottom}" :disabled="disabled" :aria-label="'调整'+labels[area]+'高度'"
                @pointerdown="startDrag" @pointermove="stretch" @pointerup="drag=null" @pointercancel="drag=null" @keydown="keyHeight"/>
      </div>
    </template>
  </div>
  <div class="gift-preview-controls">
    <select :value="scene" aria-label="礼物演示场景" @change="selectScene($event.target.value)">
      <option v-for="option in scenes" :key="option.id" :value="option.id">{{option.name}}</option>
    </select>
    <button type="button" class="button small" @click="toggle">{{playing?'暂停演示':'播放进出效果'}}</button>
    <button type="button" class="button small" @click="editing=!editing">{{editing?'看成片':'调整区域'}}</button>
    <select v-if="editing" :value="active" aria-label="选择要调整的区域" @change="emit('select',$event.target.value)">
      <option value="gift">调整普通礼物区</option><option value="sc">调整醒目留言区</option>
    </select>
  </div>
</template>

<style scoped>
.gift-preview-frame{position:relative;width:100%;aspect-ratio:16/9;border-radius:var(--radius-card);overflow:hidden}
.gift-preview-controls{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px}
.gift-preview-controls select{width:auto;margin:0}
.gift-region{position:absolute;z-index:6;border:1px dashed #a8f1e9;box-sizing:border-box;pointer-events:none;color:#d9fff9}
.sc-region{border-color:#ffe1a3;color:#fff0cb}
.selected-region{z-index:7;border-width:2px}
.gift-region-name{position:absolute;top:0;left:0;border-radius:0 0 6px 0;background:#172832eb;
  padding:2px 5px;font-size:clamp(9px,1.5vw,11px);white-space:nowrap}
.gift-region-handle{pointer-events:auto;touch-action:none;position:absolute;left:50%;bottom:0;transform:translate(-50%,50%);
  width:min(32px,60%);height:10px;border:2px solid #223039;border-radius:8px;background:#fdf9ff;cursor:ns-resize}
.gift-region-handle.at-top{top:0;bottom:auto;transform:translate(-50%,-50%)}
</style>

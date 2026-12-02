<script setup>
import { ui } from '../../shared/ui-copy.js';

import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { isRadioStage, linkmicCards, linkmicEventAt, radioColors } from '../../shared/linkmic-labels.js';
import { containedVideoFrame } from '../../shared/video-geometry.js';
import { RADIO_HEIGHT, RADIO_WIDTH, radioIdentity } from '../../shared/radio-layout.js';

const props=defineProps({session:String,video:Object,base:{type:Number,default:0},loading:Boolean});
const emit=defineEmits(['cameras']);
const surface=ref(null),events=ref([]),time=ref(0),size=ref({width:0,height:0});
let player,observer,timer,request,disposed=false,frame=0,generation=0;
const playbackEvents=['timeupdate','seeking','seeked','loadedmetadata','loadeddata','resize','play','pause','ended','emptied'];
const current=computed(()=>linkmicEventAt(events.value,time.value));
const radioStage=computed(()=>isRadioStage(current.value));
const frameBox=computed(()=>{
  const video=props.video,{width,height}=size.value;
  if(props.loading||!video?.videoWidth||video.readyState<2||!width||!height)return null;
  if(radioStage.value)return containedVideoFrame(width,height,RADIO_WIDTH,RADIO_HEIGHT);
  return containedVideoFrame(width,height,video.videoWidth,video.videoHeight);
});
const geometry=computed(()=>frameBox.value?linkmicCards(current.value,frameBox.value.width,frameBox.value.height).filter(g=>g.text):[]);
const frameStyle=computed(()=>{
  const r=frameBox.value;
  return r?{left:r.left+'px',top:r.top+'px',width:r.width+'px',height:r.height+'px'}:{};
});
const styleFor=g=>({left:g.left+'px',top:g.top+'px',width:(g.right-g.left)+'px',height:(g.bottom-g.top)+'px'});
const textStyle=(g,y=g.y,size=g.size)=>({...(g.align==='center'?{left:'50%',transform:'translateX(-50%)'}:g.align==='left'?{left:(g.x-g.left)+'px'}:{right:(g.right-g.x)+'px'}),bottom:(g.bottom-y)+'px',fontSize:size+'px',maxWidth:g.maxWidth+'px'});
const avatarStyle=g=>({left:(g.avatarX-g.left)+'px',top:(g.avatarY-g.top)+'px',width:g.avatarSize+'px',height:g.avatarSize+'px'});
function update(){
  const current=player?.currentTime||0;
  time.value=props.base+(player?.ended?Math.max(0,current-.001):current);
  if(!frame&&player&&!player.paused&&player.requestVideoFrameCallback)frame=player.requestVideoFrameCallback(()=>{frame=0;update();});
}
function resize(){if(surface.value){const box=surface.value.getBoundingClientRect();size.value={width:box.width,height:box.height};}update();}
function bind(video){
  if(frame&&player?.cancelVideoFrameCallback)player.cancelVideoFrameCallback(frame);frame=0;
  if(player)for(const event of playbackEvents)player.removeEventListener(event,resize);
  player=video;
  if(player)for(const event of playbackEvents)player.addEventListener(event,resize);
  resize();
}
async function load(){
  if(disposed||!props.session||request)return;
  const current=generation,controller=new AbortController();request=controller;
  const from=Math.max(0,props.base+(player?.currentTime||0)-10),to=from+60;
  try {
    const response=await fetch(`/api/sessions/${encodeURIComponent(props.session)}/linkmic?from=${from}&to=${to}`,{signal:controller.signal});
    if(!response.ok)return;
    const result=await response.json();
    if(current===generation&&!disposed){events.value=result.events;emit('cameras',result.cameraEvents||[]);update();}
  }catch{/* Names are optional; playback continues during a transient request failure. */}
  finally{if(request===controller)request=null;}
}
watch(()=>props.video,bind);
watch(()=>[props.session,props.base],()=>{generation++;request?.abort();request=null;events.value=[];emit('cameras',[]);update();void load();});
onMounted(()=>{bind(props.video);observer=new ResizeObserver(resize);observer.observe(surface.value);void load();timer=setInterval(load,1500);});
onBeforeUnmount(()=>{disposed=true;request?.abort();clearInterval(timer);observer?.disconnect();bind(null);});
</script>

<template>
  <div v-if="frameBox&&radioStage" class="radio-stage-matte" aria-hidden="true">
    <div class="radio-stage-background" :style="[frameStyle,{background:radioColors.background}]"/>
  </div>
  <div ref="surface" class="linkmic-overlay" :aria-label="ui.linkmic.连麦主播名牌">
   <div v-if="frameBox" class="linkmic-frame" :style="frameStyle">
    <div v-for="(label,index) in geometry" :key="label.radio&&!label.textOnly ? 'radio-'+(radioIdentity(label.person)||'seat-'+label.position) : index" class="linkmic-tile" :class="{'linkmic-audio':label.audioOnly&&!label.radio}" :style="styleFor(label)">
      <span v-if="label.radio&&!label.textOnly" class="radio-avatar" :style="[avatarStyle(label),{
        background:label.occupied?radioColors.avatar:radioColors.empty,
        boxShadow:'0 0 0 '+(label.avatarSize*(label.speaking ? 0.05 : 0.018))+'px '+(label.speaking?radioColors.speaking:radioColors.border)}]" aria-hidden="true">
        <i v-if="label.occupied" class="radio-silhouette" :style="{color:radioColors.silhouette}"/>
      </span>
      <img v-if="label.audioOnly&&label.avatar" :key="label.avatar" class="linkmic-avatar" :src="label.avatar" alt="" :style="avatarStyle(label)"
        @error="$event.currentTarget.hidden=true">
      <span class="linkmic-name" :style="[textStyle(label),{color:label.ink}]">{{ label.text }}</span>
      <span v-if="label.caption" class="linkmic-name radio-caption" :style="[textStyle(label,label.captionY,label.captionSize),{color:radioColors.caption}]">{{ label.caption }}</span>
    </div>
   </div>
  </div>
</template>

<style scoped>
.linkmic-overlay{position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:3}
.linkmic-frame,.radio-stage-background{position:absolute;overflow:hidden;pointer-events:none}
.radio-stage-matte{position:absolute;inset:0;z-index:1;pointer-events:none;background:#000}
.linkmic-tile{position:absolute;overflow:hidden}
.linkmic-audio{background:rgba(53,53,61,.8)}
.linkmic-avatar{position:absolute;object-fit:contain;border-radius:50%}
.radio-avatar{position:absolute;border-radius:50%;overflow:hidden}
.radio-silhouette::before,.radio-silhouette::after{content:"";display:block;position:absolute;background:currentColor;border-radius:50%}
.radio-silhouette::before{left:38%;top:24%;width:24%;height:24%}
.radio-silhouette::after{left:26%;top:53%;width:48%;height:28%}
.radio-caption{text-shadow:none}
.linkmic-name{position:absolute;color:#fff;font-family:"Microsoft YaHei","Segoe UI",sans-serif;font-weight:400;line-height:1.15;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-shadow:0 1px 2px #000,0 0 3px #0009}
</style>

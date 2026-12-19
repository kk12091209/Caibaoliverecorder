<script setup>
import { ui } from '../../shared/ui-copy.js';

import {ref,computed,watch,nextTick,onBeforeUnmount} from 'vue';
import image from '../assets/danmaku-style-preview.webp';
import {danmakuGeometry} from '../../shared/danmaku-style.js';
import DanmakuAreaSelector from './DanmakuAreaSelector.vue';
import {normalizedHighlightStyle} from '../../shared/highlight-style.js';
const props=defineProps({style:Object,highlightStyle:Object,highlighted:Array,font:Object,rate:{type:Number,default:50},disabled:Boolean}),emit=defineEmits(['ready','area-change']);
const adjusting=ref(false),percent=value=>Number((value*100).toFixed(1));
const overlay=ref(''),pendingOverlay=ref(''),loading=ref(true),error=ref(''),samples=ref(0),geometry=computed(()=>danmakuGeometry(940,props.style));
const clips=ref([]),visibleClip=ref(''),motionLoading=ref(false),motionError=ref(''),players=new Map();
const visibleFps=computed(()=>clips.value.find(clip=>clip.url===visibleClip.value)?.fps);
const previewBusy=computed(()=>props.disabled||loading.value||adjusting.value||motionLoading.value);
let timer,controller,generation=0,disposed=false,motionFinished=false;
function retainClip(url=''){
  for(const clip of clips.value)if(clip.url!==url){players.get(clip.url)?.pause();URL.revokeObjectURL(clip.url);}
  clips.value=clips.value.filter(clip=>clip.url===url);visibleClip.value=url;
}
function discardPending(){if(pendingOverlay.value)URL.revokeObjectURL(pendingOverlay.value);pendingOverlay.value='';}
function showStill(url){if(overlay.value)URL.revokeObjectURL(overlay.value);overlay.value=url;}
function finishMotion(){
  if(pendingOverlay.value){showStill(pendingOverlay.value);pendingOverlay.value='';}
  retainClip();motionLoading.value=false;
}
function schedule(motion=false,previewFps=props.style.fps){
  const version=++generation;clearTimeout(timer);controller?.abort();discardPending();
  // Keep the visible frame (or the running movie) until its replacement can
  // actually paint. Never flash the bare background or a new still in between.
  retainClip(motion===true?visibleClip.value:'');motionFinished=false;motionLoading.value=motion===true;motionError.value='';
  loading.value=true;error.value='';emit('ready',false);
  if(!adjusting.value)timer=setTimeout(()=>render(version,motion===true,previewFps),250);
}
async function request(input,signal){
  for(let attempt=0;attempt<=4;attempt++){
    signal.throwIfAborted();
    const response=await fetch('/api/danmaku-style/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input),signal});
    if(response.status===409&&attempt<4){await new Promise(resolve=>setTimeout(resolve,250));continue;}
    if(!response.ok)throw new Error((await response.json()).error||ui.danmakuPreview.样式预览生成失败);
    return response;
  }
}
async function render(version,motion,previewFps){
  if(disposed||version!==generation)return;
  controller=new AbortController();
  const signal=controller.signal,input={style:{...props.style},highlightStyle:normalizedHighlightStyle(props.highlightStyle),highlighted:props.highlighted||[],rate:props.rate,font:props.font?.id||null};
  // Start the movie first. Prepare its final still offscreen during playback.
  if(motion)motion=await renderMotion({...input,style:{...input.style,fps:previewFps}},version,signal);
  if(disposed||version!==generation)return;
  try{
    const response=await request(input,signal),count=Number(response.headers.get('X-Danmaku-Preview-Count'));
    const blob=await response.blob();if(disposed||version!==generation)return;
    const url=URL.createObjectURL(blob),check=new Image();
    try{check.src=url;await check.decode();}catch{URL.revokeObjectURL(url);throw new Error(ui.danmakuPreview.样式预览图片无法显示);}
    if(disposed||version!==generation){URL.revokeObjectURL(url);return;}
    if(motion&&!motionFinished)pendingOverlay.value=url;
    else{showStill(url);finishMotion();}
    samples.value=count;loading.value=false;emit('ready',true);
  }catch(e){
    if(disposed||version!==generation||signal.aborted)return;
    error.value=e.message;loading.value=false;
    if(!motion||motionFinished)finishMotion();
  }
}
async function renderMotion(input,version,signal){
  try{
    const response=await request({...input,motion:true},signal),blob=await response.blob();
    if(disposed||version!==generation)return false;
    const clip={url:URL.createObjectURL(blob),version,fps:input.style.fps};clips.value.push(clip);
    await nextTick();if(disposed||version!==generation)return false;
    const player=players.get(clip.url);
    player.muted=true;await player.play();
    if(disposed||version!==generation)return false;
    const present=()=>{
      if(disposed||version!==generation||!clips.value.some(item=>item.url===clip.url))return;
      retainClip(clip.url);motionLoading.value=false;
    };
    // The replacement stays hidden until it has a decoded frame to display.
    if(player.requestVideoFrameCallback)player.requestVideoFrameCallback(present);else present();
    return true;
  }catch(e){
    if(disposed||version!==generation||signal.aborted)return false;
    retainClip(visibleClip.value);motionLoading.value=false;motionFinished=true;
    motionError.value=ui.danmakuPreview.滚动预览暂时无法播放已保留静态预览;return false;
  }
}
function ended(clip){
  if(clip.version!==generation)return;
  motionFinished=true;
  // A slow still request must not reveal a stale image at the end of the movie.
  if(pendingOverlay.value||error.value)finishMotion();
}
function playbackError(clip){
  if(clip.version!==generation)return;
  motionFinished=true;finishMotion();motionError.value=ui.danmakuPreview.滚动预览暂时无法播放已保留静态预览;
}
watch(()=>[props.style?.size,props.style?.opacity,props.style?.speed,props.style?.fps,props.rate,props.font?.id,props.style?.areaTop,props.style?.areaHeight,adjusting.value,JSON.stringify(props.highlightStyle),JSON.stringify(props.highlighted)],(value,previous=[])=>{
  const speedChanged=value[2]!==previous[2],fpsChanged=value[3]!==previous[3];
  // While comparing speeds keep the current preview rate, never the export setting.
  const previewFps=speedChanged&&!fpsChanged?visibleFps.value:value[3];
  schedule(!!previous.length&&(speedChanged||fpsChanged),previewFps);
},{immediate:true});
onBeforeUnmount(()=>{disposed=true;generation++;clearTimeout(timer);controller?.abort();discardPending();finishMotion();if(overlay.value)URL.revokeObjectURL(overlay.value);});
</script>
<template>
  <figure class="style-preview">
    <div class="area-toolbar"><div><strong>{{ ui.danmakuPreview.弹幕展示区域 }}</strong><output>{{ ui.danmakuPreview.高度 }} {{ percent(props.style.areaHeight) }}{{ ui.danmakuPreview.顶部 }} {{ percent(props.style.areaTop) }}%</output></div><button type="button" class="text-button" :disabled="disabled||(props.style.areaHeight===1&&props.style.areaTop===0)" @click="emit('area-change',{areaTop:0,areaHeight:1})">{{ ui.danmakuPreview.恢复全屏 }}</button></div>
    <div class="style-preview-image" :data-sample-count="samples" :data-font-size="geometry.size" :data-opacity="geometry.opacity" :data-ready="!loading&&!error&&!!(overlay||pendingOverlay)" :data-motion="motionLoading?'loading':visibleClip?'playing':'idle'">
      <img :src="overlay||image" :alt="ui.danmakuPreview.当前弹幕样式预览" width="1672" height="940" draggable="false"/>
      <video v-for="clip in clips" :key="clip.url" :ref="node=>node?players.set(clip.url,node):players.delete(clip.url)" class="style-preview-motion" :class="{'is-visible':visibleClip===clip.url}" :src="clip.url" muted playsinline disablepictureinpicture :aria-label="ui.danmakuPreview.弹幕滚动预览播放一轮后恢复静态" @ended="ended(clip)" @error="playbackError(clip)"/>
      <DanmakuAreaSelector :area-top="props.style.areaTop" :area-height="props.style.areaHeight" :disabled="disabled" @change="emit('area-change',$event)" @dragging="adjusting=$event"/>
      <span v-if="motionLoading||(!visibleClip&&loading)" class="preview-status" role="status">{{ adjusting?ui.danmakuPreview.松开后更新弹幕预览:motionLoading?ui.danmakuPreview.正在准备滚动预览:ui.danmakuPreview.正在更新预览 }}</span>
    </div>
    <figcaption>
      <span>{{ visibleClip&&!motionLoading?ui.danmakuPreview.滚动预览+props.style.speed.toFixed(1)+ui.danmakuPreview.倍+visibleFps+ui.danmakuPreview.帧:ui.danmakuPreview.导出样式预览 }}</span>
      <span v-if="visibleFps===30&&props.style.fps===60&&!motionLoading" role="status">{{ ui.danmakuPreview.仅预览降帧 }}</span>
      <span>{{ samples }} {{ ui.danmakuPreview.条示例弹幕 }}</span>
    </figcaption>
    <div class="area-help">
      <button type="button" class="button motion-preview-button" :disabled="previewBusy" @click="schedule(true)">{{ props.style.fps===60?ui.danmakuPreview.试看60帧:visibleClip?ui.danmakuPreview.重新播放:ui.danmakuPreview.播放滚动预览 }}</button>
      <button v-if="props.style.fps===60" type="button" class="button motion-preview-button simulate-fps" :disabled="previewBusy" :title="ui.danmakuPreview.仅预览降帧" @click="schedule(true,30)">{{ ui.danmakuPreview.模拟30帧 }}</button>
      <slot/>
    </div>
    <p v-if="error" class="inline-warning" role="alert">{{ error }} <button class="text-button" @click="schedule()">{{ ui.danmakuPreview.重新预览 }}</button></p>
    <p v-if="motionError" class="inline-warning" role="status">{{ motionError }}</p>
  </figure>
</template>
<style scoped>
.style-preview{margin:0 0 18px}.style-preview-image{position:relative;aspect-ratio:1672/940;width:min(100%,calc(42dvh * 1672 / 940));margin-inline:auto;overflow:hidden;border-radius:var(--radius-card);background:#352c29;border:1px solid var(--line)}img{display:block;width:100%;height:100%;object-fit:fill}.style-preview-motion{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;visibility:hidden}.style-preview-motion.is-visible{visibility:visible}.preview-status{position:absolute;right:12px;bottom:12px;border-radius:var(--radius-control);background:#302526cc;color:white;padding:6px 10px;font-size:12px;pointer-events:none}figcaption{display:flex;justify-content:space-between;gap:12px;font-size:12px;color:var(--muted);margin-top:8px}
.area-toolbar,.area-toolbar>div{display:flex;align-items:center;gap:12px}.area-toolbar{justify-content:space-between;margin-bottom:10px;font-size:13px}.area-toolbar output{color:var(--muted);font-size:12px}.area-toolbar .text-button{font-size:12px;white-space:nowrap}.area-help{display:flex;align-items:center;gap:10px;margin-top:10px}.motion-preview-button{flex-shrink:0;font-size:12px;padding:7px 10px}
@media(max-width:760px){.area-help{flex-wrap:wrap}}
@media(max-width:650px){.area-toolbar>div{align-items:flex-start;flex-direction:column;gap:3px}figcaption{flex-wrap:wrap;gap:4px 10px}}
</style>

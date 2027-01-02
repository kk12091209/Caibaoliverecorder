<script setup>
import {onBeforeUnmount, onMounted, ref, watch} from 'vue';
import {createScrubDecoder} from '../scrub-decoder.js';

const props=defineProps({session:{type:String,required:true},enabled:Boolean});
const emit=defineEmits(['poster']);
const canvas=ref(null),visible=ref(false);
const limit=640*1024;
let loaded=false;
function visibility(){visible.value=!document.hidden;}
onMounted(()=>{
  document.addEventListener('visibilitychange',visibility);
  visibility();
});
onBeforeUnmount(()=>document.removeEventListener('visibilitychange',visibility));

// The parent keys the cover by recording. The only frame requested is the
// opening picture. Zooming, panning and resizing never sample the timeline.
watch([visible,()=>props.enabled],([active,enabled],_,onCleanup)=>{
  if(!enabled||!active||loaded||typeof VideoDecoder!=='function'||typeof EncodedVideoChunk!=='function')return;
  const controller=new AbortController();
  const timer=setTimeout(()=>loadCover(controller.signal),300);
  onCleanup(()=>{clearTimeout(timer);controller.abort();});
});
async function loadCover(cancelled){
  const signal=AbortSignal.any([cancelled,AbortSignal.timeout(1600)]);
  const decoder=createScrubDecoder();
  let picture;
  try{
    const response=await fetch('/api/sessions/'+encodeURIComponent(props.session)+'/filmstrip?at=0',{signal,cache:'no-store'});
    if(response.status!==200||Number(response.headers.get('Content-Length'))>limit)return;
    const base=Number(response.headers.get('X-Caibo-AVC-Base'));
    const bytes=new Uint8Array(await response.arrayBuffer());
    if(!Number.isFinite(base)||bytes.length>limit||signal.aborted)return;
    picture=await decoder.decode(bytes,base,base,signal);
    if(signal.aborted||!canvas.value)return;
    const frame=picture.frame,w=frame.displayWidth,h=frame.displayHeight;
    const scale=Math.min(1,1440/w,900/h);
    const cover=canvas.value;
    cover.width=Math.round(w*scale);cover.height=Math.round(h*scale);
    cover.getContext('2d',{alpha:false}).drawImage(frame,0,0,cover.width,cover.height);
    loaded=true;
    const icon=document.createElement('canvas');
    icon.width=icon.height=80;
    const side=Math.min(w,h);
    icon.getContext('2d',{alpha:false}).drawImage(frame,(w-side)/2,(h-side)/2,side,side,0,0,80,80);
    emit('poster',props.session,icon.toDataURL('image/jpeg',.74));
  }catch{
    // An unavailable cover must not interfere with playback.
  }finally{
    picture?.frame.close();
    decoder.close();
  }
}
</script>

<template>
  <canvas ref="canvas" class="preview-cover" aria-hidden="true"/>
</template>

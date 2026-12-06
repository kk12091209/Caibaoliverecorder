import { ref, computed, nextTick } from 'vue';
import { ui } from '../shared/ui-copy.js';
import { latestPreviewPosition } from './video-time.js';
import {previewFrameAt,nextPreviewPosition,stepPreviewPosition} from '../shared/preview-position.js';
import { previewStream } from './preview-stream.js';

/** Owns playback, transport invalidation and audio for one workbench window. */
export function usePreview({
  selected, detail, duration, canPreview, fps, tell, loadOverlay
}) {
  const video=ref(null),previewUrl=ref(''),position=ref(0),previewBase=ref(0),isPlaying=ref(false),loading=ref(false),previewEnded=ref(false),scrubbing=ref(false);
  let previewTransport,previewSourceId;
  const previewClient=crypto.randomUUID();
  const scrubFrame=ref(null),scrubGap=ref(false);
  let scrub,handoffTimer;
  const previewVolume=ref(1),previewMuted=ref(false);
  try{const saved=JSON.parse(localStorage.getItem('preview-audio')||'null');if(saved&&Number.isFinite(saved.volume))previewVolume.value=Math.min(1,Math.max(0,saved.volume));if(saved&&typeof saved.muted==='boolean')previewMuted.value=saved.muted;}catch{}
  let previewVolumeHold=previewVolume.value>0?previewVolume.value:1;
  const previewSlider=computed(()=>previewMuted.value?0:previewVolume.value);
  let generation=0;

  function containsTime(ranges,time){for(let i=0;i<ranges.length;i++)if(time>=ranges.start(i)&&time<ranges.end(i)-.05)return true;return false;}
  async function playFrom(time,play=true){
    if(scrub)return;
    if(!canPreview.value||!Number.isFinite(time)){clearScrubFrame();return;}
    const available=detail.value?.sources||[],requested=Math.max(0,Math.min(time,duration.value));
    let {time:target,source:s}=previewFrameAt(available,requested);
    if(!s){
      s=available.find(x=>x.start>target&&x.duration>0);
      if(!s){clearScrubFrame();tell(ui.workbench.该位置暂时没有录制画面);return;}
      target=s.start;tell(ui.workbench.已跳过直播断流的空缺区间,'success');
    }
    const player=video.value,version=++generation;
    // Paused seeks must update the controls immediately, including while buffering.
    if(!play)pausePreview();
    const local=target-previewBase.value;
    // Growing fragmented MP4 can have buffered data but an empty seekable range.
    if(player&&previewSourceId===s.id&&previewUrl.value&&!previewEnded.value&&containsTime(player.buffered,local)&&containsTime(player.seekable,local)){
      player.currentTime=local;position.value=target;
      if(!player.seeking)loaded();
      if(play){isPlaying.value=true;await player.play().catch(e=>{if(version===generation&&!scrub&&e.name!=='AbortError'){isPlaying.value=false;tell(e.message);}});}
      return;
    }
    previewSourceId=s.id;previewBase.value=target;position.value=target;loading.value=true;previewEnded.value=false;isPlaying.value=play;void loadOverlay();
    disposeTransport();
    previewTransport=previewStream(`/api/sessions/${selected.value}/preview?start=${target.toFixed(4)}&v=${version}`,{
      client:previewClient,sequence:version,
      onError(error){if(version===generation&&!scrub)failPreview(error.message);}
    });
    previewUrl.value=previewTransport.url;
    clearTimeout(handoffTimer);
    if(scrubFrame.value)handoffTimer=setTimeout(()=>{
      if(version===generation&&!scrub)failPreview(ui.workbench.预览尚未就绪请稍后重试);
    },8000);
    await nextTick();if(version!==generation||!video.value)return;
    video.value.load();applyPreviewAudio();previewTransport.start();
    if(play)await video.value.play().catch(e=>{if(version===generation&&!scrub&&e.name!=='AbortError'){isPlaying.value=false;tell(ui.workbench.预览尚未就绪请稍后重试);}});
  }
  function applyPreviewAudio(){
    const player=video.value;if(!player)return;
    player.volume=previewVolume.value;
    player.muted=!!scrub||!!scrubFrame.value||previewMuted.value||previewVolume.value===0;
  }
  function rememberPreviewAudio(){const volume=previewVolume.value>0?previewVolume.value:previewVolumeHold;try{localStorage.setItem('preview-audio',JSON.stringify({volume,muted:previewMuted.value}));}catch{}}
  function togglePreviewMute(){if(previewMuted.value||previewVolume.value===0){previewMuted.value=false;if(!(previewVolume.value>0))previewVolume.value=previewVolumeHold>0?previewVolumeHold:1;}else{previewVolumeHold=previewVolume.value;previewMuted.value=true;}applyPreviewAudio();rememberPreviewAudio();}
  function setPreviewVolume(event){const value=Math.min(1,Math.max(0,Number(event.target.value)/100));if(value>0){previewVolume.value=value;previewVolumeHold=value;previewMuted.value=false;}else{previewVolumeHold=previewVolumeDragging&&previewVolumeAtDrag>0?previewVolumeAtDrag:previewVolume.value>0?previewVolume.value:previewVolumeHold;previewVolume.value=previewVolumeHold>0?previewVolumeHold:1;previewMuted.value=true;}applyPreviewAudio();rememberPreviewAudio();}
  const previewVolumeOpen=ref(false);
  let previewVolumeInside=false,previewVolumeDragging=false,previewVolumeAtDrag=1;
  function openPreviewVolume(){previewVolumeInside=true;previewVolumeOpen.value=true;}
  function leavePreviewVolume(){previewVolumeInside=false;if(!previewVolumeDragging)closePreviewVolume();}
  function closePreviewVolume(){previewVolumeOpen.value=false;const active=document.activeElement;if(active instanceof HTMLElement&&active.closest('.preview-volume'))active.blur();}
  function previewVolumeDown(){previewVolumeDragging=true;previewVolumeAtDrag=previewVolume.value>0?previewVolume.value:previewVolumeHold;}
  function previewVolumeUp(){if(!previewVolumeDragging)return;previewVolumeDragging=false;if(!previewVolumeInside)closePreviewVolume();}
  function pausePreview(){isPlaying.value=false;video.value?.pause();}
  function clearScrubFrame(){
    clearTimeout(handoffTimer);
    handoffTimer=undefined;
    if(scrubFrame.value)URL.revokeObjectURL(scrubFrame.value.url);
    scrubFrame.value=null;
  }
  function stopScrub(){
    const current=scrub;
    scrub=null;
    scrubbing.value=false;
    scrubGap.value=false;
    clearTimeout(current?.timer);
    current?.controller?.abort();
    return current;
  }
  function startScrub(){
    if(!canPreview.value||scrub)return;
    clearTimeout(handoffTimer);
    handoffTimer=undefined;
    scrub={session:selected.value,origin:position.value,wasPlaying:isPlaying.value,lastRequest:-Infinity};
    scrubbing.value=true;
    applyPreviewAudio();
    pausePreview();
  }
  function moveScrub(time){
    if(!scrub)return;
    position.value=time;
    const target=Math.max(0,Math.min(time,duration.value));
    const match=previewFrameAt(detail.value?.sources||[],target);
    scrubGap.value=!match.source;
    scrub.pending=match.source?match.time:undefined;
    if(scrubGap.value){
      scrub.controller?.abort();
      clearScrubFrame();
    }
    queueScrubFrame(scrub);
  }
  function queueScrubFrame(current){
    if(current.pending===undefined||current.controller||current.timer)return;
    // Allow one frame to finish, then take the latest position. Restarting the
    // decoder on every move would prevent frames from appearing during a drag.
    current.timer=setTimeout(()=>{
      current.timer=null;
      if(scrub===current&&current.pending!==undefined)void loadScrubFrame(current);
    },Math.max(0,90-(performance.now()-current.lastRequest)));
  }
  async function loadScrubFrame(current){
    const time=current.pending,controller=new AbortController();
    current.pending=undefined;
    current.controller=controller;
    current.lastRequest=performance.now();
    if(previewTransport){
      current.releasedPlayback=true;
      disposeTransport();
      previewEnded.value=true;
      loading.value=false;
    }
    // A window owns one server producer. A frame request also supersedes any
    // buffered playback that has not finished releasing its decoder yet.
    const sequence=++generation;
    let url;
    try{
      const response=await fetch(`/api/sessions/${current.session}/preview?frame=1&start=${time.toFixed(4)}&client=${previewClient}&sequence=${sequence}`,
        {signal:AbortSignal.any([controller.signal,AbortSignal.timeout(3000)])});
      if(!response.ok||response.status===204)return;
      const frameTime=Number(response.headers.get('X-Caibo-Frame-Time')??time);
      url=URL.createObjectURL(await response.blob());
      const image=new Image();
      image.src=url;
      await image.decode();
      if(scrub!==current||scrubGap.value||controller.signal.aborted||selected.value!==current.session)return;
      clearScrubFrame();
      scrubFrame.value={url,time:Number.isFinite(frameTime)?frameTime:time,width:image.naturalWidth,height:image.naturalHeight};
      url=undefined;
    }catch{
      // A live tail or a gap can lack a decodable frame. Keep the last picture
      // until a later request succeeds or the normal seek handles the release.
    }finally{
      if(url)URL.revokeObjectURL(url);
      current.controller=null;
      if(scrub===current)queueScrubFrame(current);
    }
  }
  function commitScrub(time){
    const current=stopScrub();
    if(current&&current.session!==selected.value){clearScrubFrame();return;}
    void playFrom(time,current?.wasPlaying??isPlaying.value);
  }
  function cancelScrub(){
    const current=stopScrub();
    clearScrubFrame();
    if(!current)return;
    if(current.session!==selected.value)return;
    position.value=current.origin;
    applyPreviewAudio();
    if(current.releasedPlayback)void playFrom(current.origin,current.wasPlaying);
    else if(current.wasPlaying)void togglePlay();
  }
  function disposeTransport(){previewTransport?.dispose();previewTransport=undefined;}
  function disposePreview(){stopScrub();clearScrubFrame();disposeTransport();}
  function invalidatePreview(){generation++;}
  function releasePagePreview(){disposePreview();invalidatePreview();pausePreview();loading.value=false;previewEnded.value=true;}
  async function togglePlay(){if(scrub)return;if(isPlaying.value){pausePreview();return;}if(!previewUrl.value||previewEnded.value){await playFrom(position.value,true);return;}const version=generation;isPlaying.value=true;await video.value.play().catch(e=>{if(version===generation&&!scrub&&e.name!=='AbortError'){isPlaying.value=false;tell(ui.workbench.暂时无法播放请重新定位后重试);}});}
  function played(){if(scrub){pausePreview();return;}isPlaying.value=!!video.value&&!video.value.paused;}
  function loaded(){
    const player=video.value;
    if(scrub||!previewTransport||!player||player.readyState<2||player.seeking)return;
    loading.value=false;
    clearScrubFrame();
    applyPreviewAudio();
    if(!isPlaying.value)player.pause();
  }
  function failPreview(message){
    clearScrubFrame();
    disposeTransport();
    pausePreview();
    loading.value=false;
    previewEnded.value=true;
    tell(message);
  }
  function failed(){if(!scrub&&previewTransport)failPreview(ui.workbench.预览读取错误);}
  function waiting(){if(!scrub&&previewTransport&&!previewEnded.value)loading.value=true;}
  function paused(){if(video.value?.paused&&!loading.value&&!video.value.ended)isPlaying.value=false;}
  function updateTime(){if(video.value&&!scrubbing.value)position.value=Math.min(duration.value,previewBase.value+video.value.currentTime);}
  function step(direction){
    if(scrub)return;
    pausePreview();
    void playFrom(stepPreviewPosition(detail.value?.sources||[],position.value,direction/fps.value),false);
  }
  function returnToLatest(){
    const target=latestPreviewPosition(detail.value?.sources||[],duration.value);
    if(target!==null)void playFrom(target,true);
  }
  function playNext(){
    const target=nextPreviewPosition(detail.value?.sources||[],previewSourceId,previewBase.value,position.value,fps.value);
    if(target!==undefined)void playFrom(target,true);
  }
  function ended(){if(scrub||!previewTransport)return;updateTime();previewEnded.value=true;loading.value=false;if(isPlaying.value)playNext();}
  return {
    video, previewUrl, position, previewBase, isPlaying, loading, previewEnded, scrubbing, scrubFrame, scrubGap,
    previewVolume, previewMuted, previewSlider, previewVolumeOpen, setPreviewVolume, togglePreviewMute,
    openPreviewVolume, leavePreviewVolume, previewVolumeDown, previewVolumeUp,
    playFrom, playNext, pausePreview, togglePlay, played, loaded, paused, failed, waiting, updateTime, step, returnToLatest, ended,
    startScrub, moveScrub, commitScrub, cancelScrub, disposePreview, invalidatePreview, releasePagePreview
  };
}

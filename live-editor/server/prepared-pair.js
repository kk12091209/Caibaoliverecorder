import fs from 'node:fs/promises';
import path from 'node:path';
import { sameOriginalVideo } from './source-tracks.js';
import { sourceStream } from './source-stream.js';
import { frontIndexBytes, preparedVideoClock } from './export-encoding.js';
import { mediaFailure } from './media-retry.js';

const invalid=()=>new Error('同步封装未能验证两份成片，将分别封装。');
const concatPath=file=>path.resolve(file).replace(/\\/g,'/').replace(/'/g,"'\\''");
const step='prepared-pair-v1';

async function checkPair(media,dir,entry,first,fps,duration,reorder){
  const names=['final.mp4','final-danmaku.mp4'].map(file=>path.join(dir,file));
  const clean=await media.probe(names[0]),overlay=await media.probe(names[1]),raw=entry.info;
  if((entry.preserveAspect&&!sameOriginalVideo(clean,raw))||!clean.encodingSignature||clean.codec!==raw.codec||clean.width!==raw.width||clean.height!==raw.height||
    clean.fps!==raw.fps||clean.videoStreams!==1||clean.audioStreams!==raw.audioStreams||!Number.isFinite(clean.frames)||
    !Number.isFinite(clean.duration)||Math.abs(clean.duration-(entry.to-entry.from))>Math.max(.1,2/raw.fps)||
    overlay.encodingSignature!==first.encodingSignature||overlay.audioStreams!==raw.audioStreams||
    !preparedVideoClock(overlay,Math.round(duration*fps),fps,reorder))throw invalid();
  if(!raw.audioStreams)return;
  const a=await media.probeAudio(names[0]),b=await media.probeAudio(names[1]);
  if(a.codec_name!=='aac'||a.codec_name!==b.codec_name||!Number(a.sample_rate)||a.sample_rate!==b.sample_rate||
    a.channels!==b.channels||!(Number(a.nb_frames)>0)||!(Number(b.nb_frames)>0)||
    Math.abs(Number(a.nb_frames)-Number(b.nb_frames))>1||
    !(Math.abs(Number(a.start_time)-Number(b.start_time))<.002)||
    !(Math.abs(Number(a.duration)-Number(b.duration))<=1024/Number(a.sample_rate)+.002))throw invalid();
}

// Reuse the verified AVC parts and a single FLV reader. Each output gets
// its own index and time limit. The original AAC stream feeds both muxers,
// without opening the finished clean file a second time to extract audio.
export async function muxPreparedPair(renderer,sourcePlan,files,fps,checkpoint,resuming) {
  const media=renderer.media,entry=sourcePlan.entries?.[0],raw=entry?.info;
  if(!sourcePlan.canCopyOriginal||sourcePlan.entries?.length!==1||entry.seamEnd||raw?.bFrames!==0||
    files.length<2||media.isRecording?.()||resuming&&!checkpoint.hasStep?.(step))return false;
  const initial=entry.to-entry.from,duration=files.reduce((s,item)=>s+item.duration,0);
  if(Math.abs(initial-duration)>.5/fps+.00001)return false;
  const reorder=files[0].verified?.bFrames||0;
  const cleanIndex=frontIndexBytes(initial,raw.fps,!!raw.audioStreams);
  const chatIndex=frontIndexBytes(duration,fps,!!raw.audioStreams,reorder);
  if(!cleanIndex||!chatIndex)return false;
  const first=files[0].verified||renderer.encodedInfo.get(files[0].file);
  if(!first?.encodingSignature||!files.every(({file,verified})=>{
    const info=verified||renderer.encodedInfo.get(file);
    return info?.bFrames===reorder&&info.encodingSignature===first.encodingSignature;
  }))return false;
  const cwd=checkpoint.directory,operation=media.exportContext?.getStore();
  try {
    await checkpoint.run(step,async()=>{
      const list=files.map(part=>"file '"+concatPath(part.file)+"'\nduration "+part.duration);
      await fs.writeFile(path.join(cwd,'pair.txt'),'ffconcat version 1.0\n'+list.join('\n')+'\n');
      await media.process([...(reorder?['-xerror']:[]),'-fflags','+genpts','-threads','2','-f','flv','-i','pipe:0',
        '-f','concat','-safe','0','-auto_convert','0','-i','pair.txt',
        '-map','0:v:0','-map','0:a:0?','-c','copy','-t',String(initial),'-moov_size',String(cleanIndex),'-y','final.mp4',
        // The last picture begins before both ends. Do not extend the
        // AAC range when rounding the requested time up to a whole frame.
        '-map','1:v:0','-map','0:a:0?','-c','copy','-t',String(Math.min(duration,initial)),
        '-movie_timescale','60000','-moov_size',String(chatIndex),'-y','final-danmaku.mp4'],
      {cwd,stage:'mux',input:signal=>sourceStream(media.store,entry.source.id,entry.from,entry.to,
        {wholeSource:entry.wholeFromSource,signal})});
      await checkPair(media,cwd,entry,first,fps,duration,reorder);
    },['final.mp4','final-danmaku.mp4']);
    if(operation){operation.combinedMux=true;operation.frontIndexBytes=cleanIndex+chatIndex;}
    return true;
  }catch(error){
    media.assertExportActive();
    // An overdue watchdog may have interrupted only the combined mux.
    // The independent remux can still use all verified video. A normally
    // timed stall, explicit cancellation and storage failures remain terminal.
    if(media.closed||error.name==='AbortError'||(error.code==='MEDIA_STALLED'&&!error.lateDeadline)||
      ['action','temporary'].includes(mediaFailure(error)))throw error;
    // Reuse all previously verified pictures and let the independent
    // remux/audio paths recover a rejected index estimate or codec.
    if(operation)operation.combinedFallback=true;
    return false;
  }
}

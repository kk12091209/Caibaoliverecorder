import path from 'node:path';
import {preparedEncoderArguments} from './export-encoding.js';
import {sameOriginalVideo} from './source-tracks.js';
import {hasIdr,nalLengthWidth} from './recording-seams.js';
import {copyOriginal} from './export-plan.js';
import {sourceStream} from './source-stream.js';
import {mediaFailure} from './media-retry.js';

const miss=()=>Object.assign(new Error('局部纯净画面未通过拼接校验。'),{code:'CLEAN_SPLICE_MISS'});
function checkFailure(media,error){
  media.assertExportActive();
  if(media.closed||error.savePending||error.automaticYield||error.name==='AbortError'||
     ['MEDIA_STALLED','PREP_CANCELLED','EXPORT_CANCELLED','ABORT_ERR'].includes(error.code)||mediaFailure(error)!=='stop')throw error;
}
function active(media){
  media.assertExportActive();
  if(media.closed)throw new Error('视频服务已关闭。');
  if(media.isRecording?.()||media.previews?.size||media.interactiveChildren?.size)throw miss();
}

function verified(info,raw,frames,duration,audio) {
  return sameOriginalVideo(info,raw)&&info.bFrames===0&&info.audioStreams===(audio?1:0)&&
    info.frames===frames&&Math.abs(info.startTime)<=.001&&Math.abs(info.duration-duration)<=.002;
}

async function copySpan(media,part,fps,file){
  const {entry,from,to,frames}=part;
  const head=JSON.parse(entry.source.header);
  const width=head.video&&nalLengthWidth(head.video);
  if(!width)throw miss();
  let seen=0;
  const check=(pts,tag)=>{
    if((seen===0&&!hasIdr(tag,width))||tag.readIntBE(13,3)!==0)throw miss();
    const inside=pts<Math.round((to-from)*1000);
    if((seen<frames)!==inside||inside&&Math.abs(pts-seen*1000/fps)>1.01)throw miss();
    seen++;
  };
  await media.process(['-copyts','-xerror','-f','flv','-i','pipe:0','-map','0:v:0','-an','-frames:v',String(frames),
    '-c:v','copy','-video_track_timescale','60000','-movie_timescale','60000','-y',file],{
    stage:'copy',input:signal=>sourceStream(media.store,entry.source.id,from,to,{signal,onVideoPts:check})
  });
  if(seen<frames)throw miss();
}

// The picture can be left intact even if AAC failed and had to be repaired.
// Reconnected sources must first pass copyOriginal's per-track and aggregate
// frame-count checks. Neither this step nor a failed mux touches the overlay.
async function replaceAudio(media,plan,workDir,audio){
  if(!audio)return;
  const {source,from,to,wholeFromSource,info:raw}=plan.entries[0];
  const joined=plan.entries.length>1;
  let picture;
  if(joined){
    const name=await copyOriginal(media,plan,workDir,'original-picture.mp4',undefined,{videoOnly:true});
    picture=await media.probe(path.join(workDir,name));
    if(!sameOriginalVideo(picture,raw)||Math.abs(picture.startTime)>.002)throw miss();
  }
  const input=joined?['-i','original-picture.mp4']:['-fflags','+genpts','-f','flv','-i','pipe:0'];
  const options={cwd:workDir,stage:'copy'};
  if(!joined)options.input=signal=>sourceStream(media.store,source.id,from,to,{signal,wholeSource:wholeFromSource});
  await media.process(['-copyts',...input,'-i',audio,'-map','0:v:0','-map','1:a:0','-c','copy',
    '-t',String(plan.duration),'-movflags','+faststart','-y','final.mp4'],options);
  const file=path.join(workDir,'final.mp4'),info=await media.probe(file);
  if(!sameOriginalVideo(info,raw)||info.audioStreams!==1||info.audioCodec!=='aac'||
     !(info.frames>0)||joined&&info.frames!==picture.frames||!(Math.abs(info.duration-plan.duration)<=Math.max(.1,((raw.bFrames||0)+2)/raw.fps)))throw miss();
  const sound=await media.probeAudio(file);
  if(!(Math.abs(Number(sound.duration)-plan.duration)<.1)||!(Math.abs(Number(sound.start_time))<=.002))throw miss();
  return {videoOnly:true};
}

// Render the shortest changed interval first. Most camera encoders use a
// different SPS/PPS, so a miss must cost at most one small test encode.
// Keep all speculative files in a task-owned scratch directory; the outer
// clean-final receipt is written only after final track verification.
export async function spliceClean(pipeline,plan,job,workDir,audio){
  const {media}=pipeline,source=plan.sourceExport,proposal=source.cleanWindows;
  const operation=media.exportContext?.getStore();
  if(source.separatePicture&&(!source.canCopyOriginal||job.audioStreamCopyFallback)){
    try{return await replaceAudio(media,source,workDir,audio);}
    catch(error){checkFailure(media,error);if(operation)operation.cleanWindowMiss=true;return;}
  }
  if(!proposal||job.streamCopyFallback||media.isRecording?.()||plan.power==='conserve')return;
  const {raw,fps,parts,redraw}=proposal;
  if(plan.profile.width!==raw.width||plan.profile.height!==raw.height)return;
  const profile={...plan.profile,fps,reorderFrames:0,arguments:preparedEncoderArguments(plan.profile.encoder)};
  const clean={...plan,profile,cleanVideo:true};
  const dir=await media.temporaryDirectory('bili-export-',plan.id);
  const files=parts.map((p,i)=>({duration:p.duration,packetCopy:true,file:path.join(dir,'window-'+i+'.mp4')}));
  try{
    active(media);
    const first=source.entries[0];
    if(first.changed){
      // A different SPS can mean a different picture, not just a different
      // AVC level. The ordinary full decoder handles format changes.
      const local=await media.probeSource(first.source,first.changed.time,{fresh:true,signal:media.exportSignal()});
      if(['width','height','pixelFormat','sampleAspectRatio','fps','bFrames','hasAvcColorDescription']
        .some(field=>local[field]!==raw[field]))throw miss();
    }
    const order=parts.map((_,i)=>i).sort((a,b)=>Number(parts[a].copy)-Number(parts[b].copy)||parts[a].duration-parts[b].duration);
    const draw=(part,to,file)=>pipeline.renderVideo(clean,part.entry.source,part.from,to,file,{signal:media.exportSignal(),cleanRepair:true});
    let signature;
    for(const i of order){
      active(media);
      const part=parts[i],file=files[i].file;
      if(part.copy)await copySpan(media,part,fps,file);
      else{
        if(!signature&&part.duration>4){
          const sample=path.join(dir,'sample.mp4');
          const probe=await draw(part,part.from+1,sample);
          if(!sameOriginalVideo(probe,raw))throw miss();
          active(media);
        }
        await draw(part,part.to,file);
      }
      const info=await pipeline.inspect(file);
      if(!verified(info,raw,part.frames,part.duration,false)||signature&&signature!==info.encodingSignature)throw miss();
      signature=info.encodingSignature;
    }
    active(media);
    await pipeline.mux(files,audio,'final.mp4',workDir,'clean-windows.txt');
    const info=await media.probe(path.join(workDir,'final.mp4'));
    const frames=parts.reduce((n,p)=>n+p.frames,0);
    if(!verified(info,raw,frames,frames/fps,audio)||info.encodingSignature!==signature)throw miss();
    return {partial:true,rendered:redraw,copied:frames/fps-redraw};
  }catch(error){
    checkFailure(media,error);
    if(operation)operation.cleanWindowMiss=true;
  }finally{
    for(const name of pipeline.encodedInfo.keys())if(path.dirname(name)===dir)pipeline.encodedInfo.delete(name);
    await media.temporaryWorkspaces.finish(dir);
  }
}

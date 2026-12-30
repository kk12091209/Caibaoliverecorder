import fs from 'node:fs/promises';
import path from 'node:path';
import { sourceStream, seekBase } from './source-stream.js';
import { connectedClip, clipDecodeInput } from './export-plan.js';
import { copyFullAudio, audioSourceStream } from './export-audio.js';
import { mediaFailure } from './media-retry.js';
import { preparedVideoClock, frontIndexBytes, writeFrontIndex, preparedEncoderArguments, videoGeometryFilter, canCopyFullSource } from './export-encoding.js';
import { linkmicAss } from './linkmic.js';
import { avatarFilter, radioBackdropFilter } from './linkmic-avatars.js';
import { hasLinkmicOverlay } from '../shared/linkmic-labels.js';
import { originalRecordingStyle, blockCameraEvents } from '../shared/recording-style.js';
import { recordingLayoutFilter } from './recording-layout.js';
import { frameSpan, checkpointSpans, cleanCheckpointParts } from './render-timeline.js';
import { hashRender } from './render-layout.js';

const concatPath = file => path.resolve(file).replace(/\\/g,'/').replace(/'/g,"'\\''");

export async function audio(pipeline, segments,plan,workDir,job,checkpoint) {
  let infos=await Promise.all(segments.map(({source,from})=>source.id===plan.sources[0].id?plan.info:pipeline.media.probeSource(source,from)));
  if(infos.every(info=>info.audioStreams===0))return null;
  if(!job.audioStreamCopyFallback&&(plan.sourceExport?.canCopyAudio??plan.sourceExport?.canCopyStreams)){
    try{
      const copied=await copyFullAudio(pipeline.media,plan.sourceExport,plan.profile.fps,workDir);
      if(copied){job.audioStreamCopy=true;return copied;}
    }catch(error){
      pipeline.media.assertExportActive?.();
      if(pipeline.media.closed||error.savePending||error.automaticYield||error.name==='AbortError'||
        ['MEDIA_STALLED','EXPORT_CANCELLED','PREP_CANCELLED','ABORT_ERR'].includes(error.code)||
        ['action','temporary'].includes(mediaFailure(error)))throw error;
      if(error.code!=='AUDIO_COPY_UNSAFE'&&!/AAC|音轨|拼接|音频|视频处理失败/.test(error.message))throw error;
      job.audioCopyFallback=error.message;
    }
  }
  const single=segments[0],base=seekBase(pipeline.store,single.source.id,single.from);
  if(!job.audioCopyFallback&&!job.audioStreamCopyFallback&&(plan.sourceExport?.canCopyStreams??true)&&infos[0].audioCodec==='aac'&&canCopyFullSource(job,plan.sources,infos[0],base)) {
    await pipeline.media.process(['-copyts','-f','flv','-i','pipe:0','-map','0:a:0','-vn','-c:a','copy','-movflags','+faststart','-y','audio.m4a'],
      {cwd:workDir,stage:'audio',input:sourceStream(pipeline.store,single.source.id,single.from,single.to)});
    return 'audio.m4a';
  }
  const connected=job.scope==='clips'&&segments.length>1&&connectedClip(pipeline.store,plan.sources,segments,infos[0]);
  if(connected){
    await pipeline.media.process(['-copyts','-f','flv','-i','pipe:0','-ss',String(connected.start),'-t',String(connected.duration),'-map','0:a:0','-vn','-c:a','aac','-b:a','192k','-movflags','+faststart','-y','audio.m4a'],
      {cwd:workDir,stage:'audio',input:connected.open()});
    return 'audio.m4a';
  }
  // Repair/decode bounded lossless audio blocks, then encode AAC once. This
  // keeps sample continuity and avoids AAC priming at every video checkpoint.
  if(plan.cpuCheckpoints){
    const pieces=segments.flatMap((segment,i)=>checkpointSpans(segment.from,segment.to,plan.profile.fps).map(span=>({...span,source:segment.source,info:infos[i]})));
    segments=pieces;infos=pieces.map(piece=>piece.info);
  }
  const files=[];
  for(let i=0;i<segments.length;i++) {
    const {source,from,to}=segments[i],span=frameSpan(from,to,plan.profile?.fps),name=`audio-${i}.flac`;
    if(!span.frames)continue;
    const samples=Math.round(span.duration*48000);
    // Both supported frame rates (30/60) produce multiples of 800 samples at
    // 48 kHz. Uniform lossless blocks avoid a short final FLAC block changing
    // the decoder's block limit before the next concatenated file starts.
    const encoding=['-c:a','flac','-compression_level','0',...(segments.length>1?['-sample_fmt','s32','-frame_size','800']:[])];
    const render=async()=>{if(infos[i].audioStreams===0) {
      await pipeline.media.process(['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t',String(span.duration),...encoding,'-y',name],{cwd:workDir,stage:'audio'});
    } else {
      const base=seekBase(pipeline.store,source.id,Math.max(source.start,span.from));
      const filter=`aresample=48000:async=1:first_pts=0,atrim=start=${Math.max(0,span.from-base)}:end=${span.to-base},asetpts=PTS-STARTPTS,apad=whole_len=${samples},atrim=end_sample=${samples}`;
      await pipeline.media.process(['-copyts','-threads','2','-f','flv','-i','pipe:0','-map','0:a:0','-vn','-af',filter,'-ar','48000','-ac','2',...encoding,'-y',name],
        {cwd:workDir,stage:'audio',input:audioSourceStream(pipeline.store,source,Math.max(source.start,span.from),span.to)});
    }};
    if(checkpoint)await checkpoint.run(hashRender(['audio',source.id,span.from,span.to,name]),render,[name]);else await render();
    files.push(name);
  }
  await fs.writeFile(path.join(workDir,'audio-concat.txt'),files.map(name=>`file '${name}'`).join('\n'));
  await pipeline.media.process(['-xerror','-f','concat','-safe','1','-i','audio-concat.txt','-vn','-c:a','aac','-b:a','192k','-movflags','+faststart','-y','audio.m4a'],{cwd:workDir,stage:'audio'});
  return 'audio.m4a';
}

export async function cleanVideos(pipeline, segments,plan,encoder,workDir,job,checkpoint) {
  if(plan.cpuCheckpoints){
    const cleanPlan={...plan,cleanVideo:true,profile:{...plan.profile,fps:plan.sourceExport.cleanFps}};
    const parts=cleanCheckpointParts(segments,plan.profile.fps,cleanPlan.profile.fps);
    const total=parts.reduce((sum,p)=>sum+p.to-p.from,0),start=job.mode==='clean'?.1:.85,end=job.mode==='clean'?.9:.94;
    return (await pipeline.renderForegroundParts(cleanPlan,parts,workDir,{checkpoint,onProgress:processed=>
      pipeline.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',Math.min(end,start+(end-start)*processed/total),job.id)})).files;
  }
  const files=[];
  const op=pipeline.media.exportContext?.getStore();
  const total=segments.reduce((n,s)=>n+s.to-s.from,0);
  let offset=0;
  for(let i=0;i<segments.length;i++) {
    const {source,from,to}=segments[i],span=frameSpan(from,to,plan.profile?.fps),name=`part-${i}-danmaku.mp4`;
    const info=source.id===plan.sources[0].id?plan.info:await pipeline.media.probeSource(source,from);
    const exact=job.scope==='clips'&&segments.length===1&&info.bFrames!==0?clipDecodeInput(pipeline.store,plan.sources,[segments[i]],info):null;
    const base=exact?.base??seekBase(pipeline.store,source.id,from);
    const labels=(plan.linkmicEvents||[]).filter(e=>e.source===source.id&&e.time<to&&e.end>from&&hasLinkmicOverlay(e));
    if(!labels.length&&(plan.sourceExport?.canCopyOriginal??true)&&canCopyFullSource(job,plan.sources,info,base)) {
      await pipeline.media.process(['-copyts','-f','flv','-i','pipe:0','-map','0:v:0','-an','-c:v','copy','-movflags','+faststart','-y',name],
        {cwd:workDir,stage:'copy',input:sourceStream(pipeline.store,source.id,from,to)});
      files.push({file:path.join(workDir,name),duration:span.duration});continue;
    }
    const geometry=recordingLayoutFilter(blockCameraEvents(plan.cameraEvents,source.id,from,to),plan.recordingStyle??originalRecordingStyle(),plan.profile.width,plan.profile.height,
      {sourceWidth:info.width,sourceHeight:info.height,base,from,to,fallback:videoGeometryFilter(info,plan.profile.width,plan.profile.height)||'null'});
    const report=log=>{
      if(!op||!total)return;
      const match=[...log.matchAll(/(?:^|\n)out_time_us=(\d+)/g)].at(-1);
      const seconds=Number(match?.[1])/1000000;
      if(Number.isFinite(seconds))op.cleanPercent=Math.max(op.cleanPercent||0,Math.min(99,Math.floor((offset+seconds)*100/total)));
    };
    const labelFile=`clean-names-${i}.ass`;
    if(labels.length)await fs.writeFile(path.join(workDir,labelFile),linkmicAss(labels,plan.profile.width,plan.profile.height,{base,from,to,sourceWidth:info.width,sourceHeight:info.height}));
    const cards=await avatarFilter(pipeline.store,labels,plan.profile.width,plan.profile.height,workDir,{base,from,to,sourceWidth:info.width,sourceHeight:info.height});
    const filters=[geometry,radioBackdropFilter(labels,{base,from,to}),cards,labels.length?`ass=${labelFile}`:''].filter(Boolean).join(',');
    if(exact)await pipeline.media.encodeConnectedClip(exact,info,encoder,workDir,name,{withAudio:false,videoFilter:filters});
    else await pipeline.media.processExportVideo(['-copyts','-threads','2','-f','flv','-i','pipe:0','-ss',String(Math.max(0,span.from-base)),'-t',String(span.duration),'-map','0:v:0','-an',
      ...(filters?['-vf',filters]:[]),...preparedEncoderArguments(encoder),'-r',String(plan.sourceExport.cleanFps),'-movflags','+faststart','-y',name],
      {cwd:workDir,stage:'clean',progress:report,input:sourceStream(pipeline.store,source.id,from,to)});
    offset+=span.duration;
    files.push({file:path.join(workDir,name),duration:span.duration});
  }
  return files;
}

export async function mux(pipeline, files,audio,name,workDir,listName,fps,prefix) {
  if(files.length>1)await fs.writeFile(path.join(workDir,listName),'ffconcat version 1.0\n'+files.map((item,i)=>`file '${i===prefix?.gate?'pipe:0':concatPath(item.file)}'\nduration ${item.duration}`).join('\n'));
  const duration=files.reduce((sum,item)=>sum+item.duration,0);
  const reorder=files[0].verified?.bFrames||0;
  const clock=files.length>1&&files.find(item=>item.shortClock)?.shortClock;
  // Only independently encoded constant-rate CPU checkpoints use this
  // fix. Keep packet bytes and PTS, restore the common decode clock at
  // the join in the muxer's time base, including fractional frame rates.
  const align=clock?['-bsf:v',`setts=pts=PTS:dts=(N-${clock.lead})/(TB*${clock.fps})`]:[];
  const eligible=fps&&files.length>1&&(prefix||files.every(({file,verified})=>(verified||pipeline.encodedInfo.get(file))?.bFrames===reorder));
  const bytes=eligible?frontIndexBytes(duration,fps,!!audio,reorder):0;
  // All video parts are verified as one AVC configuration before they
  // reach publication. Keep their MP4 packet representation on long joins.
  const videoInput=files.length===1?['-i',files[0].file]:[...(prefix?['-protocol_whitelist','file,pipe']:[]),
    '-f','concat','-safe','0',...(bytes||reorder||files.every(item=>item.packetCopy)?['-auto_convert','0']:[]),'-i',listName];
  await writeFrontIndex(pipeline.media,bytes,flags=>pipeline.media.process([...(reorder||clock?['-xerror']:[]),'-copyts',...videoInput,...(audio?['-i',audio]:[]),
    '-map','0:v:0',...(audio?['-map','1:a:0']:['-an']),'-c','copy',...align,'-t',String(duration),'-movie_timescale','60000',
    ...flags,'-y',name],{cwd:workDir,stage:'mux',...(prefix?{input:prefix.input,signal:prefix.signal,spareCopy:true}:{})}));
  if(files[0].verified){
    const info=await pipeline.media.probe(path.join(workDir,name));
    if(!preparedVideoClock(info,Math.round(duration*fps),fps,reorder)||
      info.encodingSignature!==files[0].verified.encodingSignature||info.audioStreams!==(audio?1:0))
      throw Object.assign(new Error('弹幕成片的时长或编码信息不完整。'),{code:'PREP_INCOMPATIBLE'});
  }
}

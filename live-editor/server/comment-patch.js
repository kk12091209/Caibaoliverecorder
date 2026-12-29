import fs from 'node:fs/promises';
import path from 'node:path';
import {cachedVideoIndex} from './cached-video-slice.js';
import {assertRenderActive, commentSignature, visibleComments} from './render-layout.js';
import {frameSpan} from './render-timeline.js';
import {mediaFailure} from './media-retry.js';

// Full cache keys stay unchanged. This optional index carries only visual
// digests and is useful if *all* non-comment inputs still match.
export function commentWindows(plan,spec) {
  const fps=plan.profile?.fps;
  if(![30,60].includes(fps)||!spec.fixedHash||plan.cpuCheckpoints||plan.cleanVideo)return;
  const span=frameSpan(spec.startMs/1000,spec.endMs/1000,fps);
  if(span.duration<12||span.duration>120)return;
  // An interview elsewhere in the recording cannot affect this block.
  // Leave blocks touched by a dynamic layout on the regular renderer.
  const touches=e=>e.source===spec.sourceId&&e.time<span.to&&e.end>span.from;
  if(plan.linkmicEvents?.some(touches)||plan.cameraEvents?.some(touches))return;
  const cells=[];
  for(let frame=0;frame<span.frames;frame+=fps){
    const from=span.from+frame/fps,to=Math.min(span.to,from+1);
    cells.push(commentSignature(visibleComments(plan.layout,plan.snapshot,from,to)));
  }
  return {fixed:spec.fixedHash,cells};
}

export function changedSeconds(before,after){
  if(!before||!after||before.fixed!==after.fixed||before.cells.length!==after.cells.length)return;
  const seconds=[];
  for(let i=0;i<after.cells.length;i++)if(before.cells[i]!==after.cells[i])seconds.push(i);
  return seconds.length?seconds:undefined;
}

// Map dirty seconds onto the keyframes of this particular file. Never assume
// the encoder obeyed a requested GOP, and never copy across a dirty frame.
export function patchIntervals(index,seconds,fps) {
  if(!index||!seconds?.length)return;
  const spans=[];
  let cell=0,redraw=0;
  for(let i=0;i<index.keys.length;i++){
    const first=index.keys[i],last=index.keys[i+1]??index.frames;
    while(cell<seconds.length&&(seconds[cell]+1)*fps<=first)cell++;
    const changed=cell<seconds.length&&seconds[cell]*fps<last;
    if(changed)redraw+=last-first;
    if(spans.at(-1)?.changed===changed)spans.at(-1).last=last;
    else spans.push({first,last,changed});
  }
  // Prefer one ordinary render over many tiny processes or a mostly dirty block.
  if(!redraw||redraw>index.frames*.65||index.frames-redraw<5*fps||spans.length>9)return;
  return {spans,redraw};
}

const concatPath=file=>path.resolve(file).replace(/\\/g,'/').replace(/'/g,"'\\''");
const canRetry=(media,error)=>!media.closed&&error.name!=='AbortError'&&
  !['PREP_CANCELLED','EXPORT_CANCELLED','ABORT_ERR','MEDIA_STALLED','ENOSPC','EIO','EDQUOT','EACCES','EPERM'].includes(error.code)&&
  !['action','temporary'].includes(mediaFailure(error));

// Acquire through the ordinary manifest/identity check and hold the lease
// until FFmpeg has stopped reading. No published MP4 is ever an input here.
export async function repairCommentBlock(renderer,plan,block,spec,target,options={},windows) {
  const media=renderer.media,cache=media.renderCache;
  if(plan.live||plan.cpuCheckpoints||plan.cleanVideo||
    !block||!spec||!cache?.commentSources||typeof media.probePackets!=='function'||media.isRecording?.())return;
  const candidates=cache.commentSources(spec);
  if(!candidates.length)return;
  windows??=commentWindows(plan,spec);
  if(!windows)return;
  const matches=[];
  for(const entry of candidates){
    const original=entry.legacy&&renderer.originalLayouts.get(plan.layout);
    const before=original?commentWindows({...plan,layout:original},spec):entry.windows;
    const seconds=changedSeconds(before,windows);
    if(seconds&&seconds.length<=windows.cells.length*.65)matches.push({spec:entry.spec,seconds});
  }
  matches.sort((a,b)=>a.seconds.length-b.seconds.length);
  if(!matches.length)return;
  const {fps,reorderFrames=0}=plan.profile,span=frameSpan(block.startMs/1000,block.endMs/1000,fps);
  const {signal,background}=options;
  const active=()=>{assertRenderActive(signal);media.assertExportActive?.();};
  const probeOptions={signal,background};
  let lease,work;
  const temporary=[],extraLeases=[];
  try {
    active();
    let dirty;
    for(const match of matches.slice(0,3)){
      lease=await cache.acquire(match.spec);
      if(lease){dirty=match.seconds;break;}
    }
    if(!lease)return;
    active();
    const info=await renderer.inspect(lease.file,probeOptions);
    if(info.frames!==span.frames||info.audioStreams!==0||info.bFrames!==reorderFrames)return;
    const index=cachedVideoIndex(info,await media.probePackets(lease.file,probeOptions),fps,reorderFrames);
    const patch=patchIntervals(index,dirty,fps);
    if(!patch)return;
    // A second cached revision can already contain the replacement. For
    // example, removing A from A+B can use the empty block around A and
    // keep B from A+B. Require an independently decodable cut in both.
    let redraw=patch.redraw;
    for(const match of matches.slice(0,3)){
      if(match.seconds===dirty||!redraw)continue;
      const possible=patch.spans.filter(part=>part.changed&&!part.copy&&
        !match.seconds.some(s=>s*fps<part.last&&(s+1)*fps>part.first));
      if(!possible.length)continue;
      active();
      const other=await cache.acquire(match.spec);
      if(!other)continue;
      extraLeases.push(other);
      const meta=await renderer.inspect(other.file,probeOptions);
      if(meta.frames!==span.frames||meta.audioStreams!==0||meta.encodingSignature!==index.signature)continue;
      const extra=cachedVideoIndex(meta,await media.probePackets(other.file,probeOptions),fps,reorderFrames);
      if(!extra)continue;
      for(const part of possible){
        if(!extra.keys.includes(part.first)||part.last!==extra.frames&&!extra.keys.includes(part.last))continue;
        part.copy=other.file;
        redraw-=part.last-part.first;
      }
    }
    active();
    work=await media.temporaryDirectory('bili-export-',plan.id);
    const list=['ffconcat version 1.0'];
    for(const part of patch.spans){
      const start=part.first/fps,end=part.last/fps;
      if(part.changed&&!part.copy){
        const name='patch-'+part.first+'.mp4',file=path.join(work,name);
        temporary.push(file);
        const rendered=await renderer.renderVideo(plan,block.source,span.from+start,span.from+end,file,options);
        if(rendered.encodingSignature!==index.signature)return;
        list.push("file '"+name+"'");
      }else{
        // concat seeks to the presentation key, but outpoint is exclusive
        // in decode time. At EOF even a one-frame final GOP must survive.
        list.push("file '"+concatPath(part.copy||lease.file)+"'",'inpoint '+start);
        if(part.last<index.frames){
          if(part.last-part.first<=reorderFrames)return;
          // Stay between adjacent DTS ticks even after decimal rescaling.
          const stop=reorderFrames?part.last-reorderFrames-.5:part.last;
          list.push('outpoint '+(stop/fps));
        }
      }
      list.push('duration '+((part.last-part.first)/fps));
    }
    active();
    await fs.writeFile(path.join(work,'repair.txt'),list.join('\n')+'\n');
    await media.process(['-xerror','-copyts','-f','concat','-safe','0','-auto_convert','0','-i','repair.txt',
      '-map','0:v:0','-an','-c:v','copy','-video_track_timescale','60000','-movie_timescale','60000','-y',target],
    {cwd:work,signal,background,stage:'mux'});
    active();
    const final=await media.probe(target,probeOptions);
    if(final.audioStreams!==0||final.frames!==span.frames||final.encodingSignature!==index.signature||
      !Number.isFinite(final.duration)||Math.abs(final.duration-span.duration)>.00002||
      !Number.isFinite(final.startTime)||Math.abs(final.startTime)>.00001)return;
    const verified=cachedVideoIndex(final,await media.probePackets(target,probeOptions),fps,reorderFrames);
    if(!verified||!patch.spans.every(p=>verified.keys.includes(p.first)))return;
    active();
    renderer.encodedInfo.set(target,final);
    return {renderedSeconds:redraw/fps,reusedSeconds:(span.frames-redraw)/fps};
  }catch(error){
    active();
    if(!canRetry(media,error))throw error;
    // An incompatible donor or a muxer rejecting a precise splice is a miss.
    // The ordinary renderer replaces the private partial file, never a source.
  }finally{
    for(const file of temporary)renderer.encodedInfo.delete(file);
    try{await Promise.all([lease,...extraLeases].map(item=>item?.release()));}
    finally{if(work)await media.temporaryWorkspaces.finish(work);}
  }
}

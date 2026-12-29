import { sourcePlaybackEnd } from '../shared/recording-seams.js';
import { sourceStream, seekBase } from './source-stream.js';
import { availableSegments } from './export-plan.js';

export const CPU_CHECKPOINT_SECONDS = 60;

// Cached video is selected by presentation time. The FLV index and clean
// packet-copy bounds use DTS, which can precede an IDR's PTS on B-frame streams.
export function visibleSourceEnd(source) {
  const cut=sourcePlaybackEnd(source);
  return Math.min(source.start+source.duration,cut+Math.max(0,source.seamToNext?.compositionMs??0)/1000);
}

export function presentationSegments(segments) {
  const video=segments.map(s=>({...s}));
  for(let i=0;i+1<video.length;i++){
    const old=video[i],next=video[i+1],seam=old.seamEnd;
    if(!seam || seam.next!==next.source.id || next.from>seam.nextVideoStart+.001)continue;
    const shift=Math.min(Math.max(0,seam.compositionMs??0)/1000,old.source.start+old.source.duration-old.to,
      next.to-next.from);
    // Preserve the total selected A/V interval. Only move this boundary
    // if the right interval actually contains frames from the shared GOP.
    if(shift>0){old.to+=shift;next.from+=shift;}
  }
  return video.filter(segment=>segment.to>segment.from);
}

// The new file has its own wall-clock origin. Align its sampling phase to
// the shared keyframe so a 30→60 conversion chooses the same frames as a
// continuous decoder. Keep cache block and subtitle coordinates in wall time.
export function seamFramePhase(sources,source,fps) {
  let phase=0;
  for(let i=0;i<(sources?.length??0);i++){
    if(sources[i].id===source.id)return phase;
    const seam=sources[i].seamToNext;
    if(!seam || seam.next!==sources[i+1]?.id){phase=0;continue;}
    const cts=(seam.compositionMs??0)/1000;
    const old=seam.videoCut+cts+phase,next=seam.nextVideoStart+cts;
    phase=old-next+(Math.round(next*fps)-Math.round(old*fps))/fps;
  }
  return 0;
}

// Only a minute that already has short live pieces gets a finer grid after
// stop. The catalog is a hint for where to cut, never evidence of a hit.
// Every resulting interval goes through normal source, pixel and file checks.
function savedStep(candidates,id,from,to,step) {
  if(!candidates?.size||step!==60000||candidates.has(id+':'+from+':'+to))return step;
  for(const size of [12000,30000]){
    for(let start=from;start+size<=to;start+=size)
      if(candidates.has(id+':'+start+':'+(start+size)))return size;
  }
  return step;
}

export function renderBlocks(sources, seconds = 60, fps = 60, ranges, candidates) {
  const result = [];
  const selected = ranges && Map.groupBy(
    ranges.filter(r=>r.selected!==false).flatMap(r=>presentationSegments(availableSegments(sources,r))), segment=>segment.source.id);
  for (const source of sources) {
    const segments = selected?.get(source.id);
    if (selected && !segments) continue;
    const start = Math.round(source.start * 1000), end = Math.round(visibleSourceEnd(source) * 1000);
    for (let base = start; base < end; base += seconds * 1000) {
      const limit=Math.min(end,base+seconds*1000);
      const step=savedStep(candidates,source.id,base,limit,seconds*1000);
      for(let from=base;from<limit;from+=step){
        const to=Math.min(limit,from+step);
        if (segments && !segments.some(s => frameSpan(Math.max(s.from, from/1000), Math.min(s.to, to/1000), fps).frames)) continue;
        // Keep existing cache boundaries. A rounded zero-frame tail contributes
        // no output frames and must not become an impossible encoding task.
        if (frameSpan(from / 1000, to / 1000, fps).frames) result.push({ source, startMs: from, endMs: to });
      }
    }
  }
  return result;
}

// Verify only the covered source intervals. Adjacent selected blocks share a
// single audit, while a gap between selections never pulls in unrelated media.
export function preparationIntervals(plan, scoped) {
  if (!scoped && !plan.live) return plan.sources.map(source => ({source, from:source.start, to:visibleSourceEnd(source)}));
  const result = [];
  for (const block of plan.blocks) {
    const previous = result.at(-1), from = block.startMs / 1000, to = block.endMs / 1000;
    if (previous?.source.id === block.source.id && previous.to === from) previous.to = to;
    else result.push({source:block.source, from, to});
  }
  return result;
}

export function splitForCache(segment, blocks) {
  const result = [];
  for (const block of blocks) {
    if (block.source.id !== segment.source.id) continue;
    const from = Math.max(segment.from, block.startMs / 1000), to = Math.min(segment.to, block.endMs / 1000);
    if (to <= from) continue;
    result.push({ ...block, from, to, complete: Math.abs(from * 1000 - block.startMs) < .001 && Math.abs(to * 1000 - block.endMs) < .001 });
  }
  return result;
}

export function frameSpan(from, to, fps = 60) {
  const start = Math.round(from * fps), end = Math.round(to * fps);
  return { from: start / fps, to: end / fps, frames: Math.max(0, end - start), duration: Math.max(0, end - start) / fps };
}

export function balancedSpans(from,to,fps=60,pairWorkers=false) {
  const span=frameSpan(from,to,fps);if(!span.frames)return [];
  const minimum=Math.max(span.duration>=60?2:1,Math.ceil(span.duration/60)),first=Math.round(span.from*fps);
  // For an automatic pair, avoid a final wave with only one worker, keeping
  // every actual cut on the same frame grid as the original full interval.
  const count=pairWorkers&&minimum>2?minimum+minimum%2:minimum;
  return Array.from({length:count},(_,index)=>({
    from:(first+Math.round(span.frames*index/count))/fps,
    to:(first+Math.round(span.frames*(index+1)/count))/fps
  }));
}

export function checkpointSpans(from,to,fps=60) {
  const span=frameSpan(from,to,fps),first=Math.round(span.from*fps),step=Math.max(1,Math.floor(CPU_CHECKPOINT_SECONDS*fps)),result=[];
  for(let frame=first;frame<first+span.frames;frame+=step)
    result.push({from:frame/fps,to:Math.min(first+span.frames,frame+step)/fps});
  return result;
}

export function cleanCheckpointParts(segments,audioFps,fps) {
  let audioFrames=0,frames=0;
  return segments.flatMap(segment=>{
    audioFrames+=frameSpan(segment.from,segment.to,audioFps).frames;
    const end=Math.round(audioFrames*fps/audioFps),from=Math.round(segment.from*fps)/fps;
    const parts=checkpointSpans(from,from+(end-frames)/fps,fps);frames=end;
    // Distribute sub-frame rounding on the output clock, not once per source
    // or clip. Any last held frame comes from inside the selected interval.
    return parts.map(part=>({...part,source:segment.source,readTo:Math.min(part.to,segment.to)}));
  });
}

// Source.duration ends at a packet timestamp. At a sealed file's end this
// can be the *start* of the last video frame. Give that frame an output slot
// on the same audio/video clock when joining whole files with different rates.
export async function completeMixedSources(store,segments,sourcePlan,audioFps,signal) {
  const {cleanFps}=sourcePlan;
  if(sourcePlan.entries.every(entry=>entry.info.fps===cleanFps))return segments;
  const completed=[];
  for(const [i,segment] of segments.entries()){
    const {source,to}=segment;
    if(source.closed!==2||segment.seamEnd||Math.abs(to-source.start-source.duration)>.000001){completed.push(segment);continue;}
    const base=seekBase(store,source.id,to);
    let last=-Infinity;
    // Only the final GOP is read. The full export includes presentations
    // beginning at its last indexed packet, even if rounding puts it on EOF.
    const packets=sourceStream(store,source.id,to,to,{signal,onVideoPts:ms=>{
      last=Math.max(last,base+ms/1000);
    }});
    for await(const bytes of packets)void bytes;
    const info=sourcePlan.entries[i].info;
    // An invalid composition timestamp must not turn the tail into hours of padding.
    if(last>to+((info.bFrames||0)+2)/info.fps){completed.push(segment);continue;}
    const videoEnd=(Math.round(last*cleanFps)+1)/cleanFps;
    const end=Math.ceil(videoEnd*audioFps-.000001)/audioFps;
    completed.push(end>to?{...segment,to:end}:segment);
  }
  return completed;
}

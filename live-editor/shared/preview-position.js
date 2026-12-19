import {sourcePlaybackEnd,previewSeamPosition} from './recording-seams.js';

export const PREVIEW_WINDOW_SECONDS=90;
export const videoFrameRate=value=>Number.isFinite(value)&&value>0?value:30;

// Both the player and the preview endpoint must select the same independently
// decodable source when an old edit or marker points into a verified duplicate.
export function previewSourceAt(sources,requested,tolerance=.02) {
  const time=previewSeamPosition(sources,requested);
  const source=sources.find(item=>time>=item.start&&time<sourcePlaybackEnd(item))
    ??sources.find(item=>time>=item.start-tolerance&&(item.seamToNext
      ?time<sourcePlaybackEnd(item):time<=item.start+item.duration+tolerance));
  return {time,source};
}

export function lastPreviewFrame(source,end=sourcePlaybackEnd(source)) {
  return Math.max(source.start,end-1/videoFrameRate(source.metadata?.fps));
}

// An exact clip end can be saved at the exclusive edge of a source. Use
// its last frame for display, but don't fill the interior of a real gap.
export function previewFrameAt(sources,requested) {
  if(!Number.isFinite(requested))return {source:undefined,time:requested};
  const match=previewSourceAt(sources,requested,0);
  if(match.source&&match.time<sourcePlaybackEnd(match.source))return match;
  const previous=sources.find(source=>source.duration>0&&Math.abs(requested-sourcePlaybackEnd(source))<=.000001);
  return previous?{source:previous,time:lastPreviewFrame(previous)}:{source:undefined,time:match.time};
}

// A sealed response stops before the repeated suffix. Starting at the new
// source's head preserves its first keyframe and any preceding AAC packets.
export function nextPreviewPosition(sources,activeId,base,position,fps) {
  const active=sources.find(source=>source.id===activeId);
  const next=active?.seamToNext&&sources.find(source=>source.id===active.seamToNext.next);
  if(next){
    const cut=sourcePlaybackEnd(active);
    if(base+PREVIEW_WINDOW_SECONDS<cut)return base+PREVIEW_WINDOW_SECONDS;
    if(position>=cut-.15)return next.start;
  }
  const same=sources.find(source=>source.start<=position&&sourcePlaybackEnd(source)>position+.15);
  if(same)return position+1/fps;
  return sources.find(source=>source.start>base+.1&&source.start>=position-.3&&source.duration>0)?.start;
}

// Stepping back from the new head has to cross the same join as forward
// playback; the preceding wall-clock position may itself be a duplicate.
export function stepPreviewPosition(sources,position,step) {
  if(step>=0)return position+step;
  const nextIndex=sources.findIndex(source=>position>=source.start&&position+step<source.start);
  const previous=sources[nextIndex-1];
  if(!previous)return position+step;
  const next=sources[nextIndex],end=sourcePlaybackEnd(previous);
  const linked=previous.seamToNext&&previous.seamToNext.next===next.id;
  if(!linked&&Math.abs(end-next.start)>.000001)return position+step;
  return previous.metadata?.fps>0?lastPreviewFrame(previous,end):Math.max(previous.start,end+step);
}

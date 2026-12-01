import {sourcePlaybackEnd,previewSeamPosition} from './recording-seams.js';

export const PREVIEW_WINDOW_SECONDS=90;

// Both the player and the preview endpoint must select the same independently
// decodable source when an old edit or marker points into a verified duplicate.
export function previewSourceAt(sources,requested,tolerance=.02) {
  const time=previewSeamPosition(sources,requested);
  const source=sources.find(item=>time>=item.start&&time<sourcePlaybackEnd(item))
    ??sources.find(item=>time>=item.start-tolerance&&(item.seamToNext
      ?time<sourcePlaybackEnd(item):time<=item.start+item.duration+tolerance));
  return {time,source};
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
  if(!previous?.seamToNext||previous.seamToNext.next!==sources[nextIndex].id)return position+step;
  return Math.max(previous.start,previous.seamToNext.videoCut+step);
}

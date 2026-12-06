// Saved selections, XML and source indexes keep their original recording
// clock. A verified suffix has a second address at the next source's opening.
export function sourcePlaybackEnd(source) {
  return source.seamToNext?.videoCut ?? source.start + source.duration;
}

export function recordingSeamAliases(sources) {
  const aliases=new Map();
  for(let i=0;i+1<sources.length;i++){
    const source=sources[i],next=sources[i+1],seam=source.seamToNext;
    if(seam&&seam.next===next.id)aliases.set(source.id,{
      next:next.id,from:seam.videoCut,to:source.start+source.duration,
      shift:seam.nextVideoStart-seam.videoCut, nextStart:next.start
    });
  }
  return aliases;
}

export function projectedEventTime(aliases, source, time) {
  for(let alias=aliases.get(source); alias && time>=alias.from && time<alias.to; alias=aliases.get(alias.next))time+=alias.shift;
  return time;
}

export function previewSeamPosition(sources, time) {
  const aliases=recordingSeamAliases(sources);
  for(const [source,alias] of aliases){
    if(time>=alias.from && time<alias.to && time<alias.nextStart)return projectedEventTime(aliases,source,time);
  }
  return time;
}

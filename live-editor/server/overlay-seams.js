import {projectedEventTime,recordingSeamAliases} from '../shared/recording-seams.js';

// Query the canonical window as well as the old suffixes that now play in
// that window. Keep raw database rows and edit IDs on their original clock.
export function readSeamOverlay(sources,from,to,read,limit=Infinity) {
  const aliases=recordingSeamAliases(sources);
  if(!aliases.size)return read(from,to);
  const ranges=[{from,to}];
  for(const alias of [...aliases.values()].reverse()){
    for(const range of ranges.slice()){
      const left=Math.max(alias.from,range.from-alias.shift),right=Math.min(alias.to,range.to-alias.shift);
      if(left<right && !ranges.some(r=>r.from<=left && r.to>=right))ranges.push({from:left,to:right});
    }
  }
  const events=new Map();
  for(const range of ranges)for(const row of read(range.from,range.to)){
    const time=projectedEventTime(aliases,row.source,row.time);
    if(time<from||time>to||events.has(row.id))continue;
    const event={...row,time};
    if(row.updates)event.updates=row.updates.map(update=>({...update,time:projectedEventTime(aliases,row.source,update.time)}));
    events.set(row.id,event);
  }
  return [...events.values()].sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id)).slice(0,limit);
}

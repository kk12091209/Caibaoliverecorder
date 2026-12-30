import {hasLinkmicOverlay} from '../shared/linkmic-labels.js';
import {cameraLayout} from '../shared/recording-style.js';
import {frameSpan} from './render-timeline.js';
import {avcHash} from './source-tracks.js';
import {seekBase} from './source-stream.js';

// The same snapshot drives drawing and the cut list. Move both sides out to
// closed GOPs. The copy reader will also check the actual IDRs and timestamps.
function windows(store,entry,events,fps){
  const {source,from,to}=entry,spans=[];
  for(const e of events){
    if(e.source!==source.id||e.time>=to||e.end<=from)continue;
    if(!Number.isFinite(e.time)||!Number.isFinite(e.end)||e.end<=e.time)return;
    const last=spans.at(-1);
    if(last&&e.end<=last.to)continue;
    const start=seekBase(store,source.id,Math.max(e.time,from));
    const end=store.get('SELECT time FROM keyframes WHERE source=? AND time>=? ORDER BY time LIMIT 1',source.id,e.end)?.time??to;
    if(!Number.isFinite(start)||start<from||start>e.time+.001||end>to||end<=start)return;
    if(last&&start<=last.to)last.to=end;
    else spans.push({from:start,to:end});
    if(spans.length>24)return;
  }
  const result=[];
  let cursor=from;
  const push=(start,end,copy)=>{
    if(end<=start)return;
    const span=frameSpan(start,end,fps);
    // FLV boundaries are millisecond timestamps. At the tail, rounding the
    // length down to the nearest frame can exclude a still-selected picture.
    const frames=copy&&end===to&&Math.round(span.frames*1000/fps)<Math.round((end-start)*1000)
      ?span.frames+1:span.frames;
    result.push({entry,from:start,to:end,copy,frames,duration:frames/fps});
  };
  for(const cut of spans){push(cursor,cut.from,true);push(cut.from,cut.to,false);cursor=cut.to;}
  push(cursor,to,true);
  return result;
}

// A candidate is a forecast, never permission to splice a stream. Exclude
// timing repairs, open sources, B frames, ambiguous geometry and exact clips.
export function cleanWindows(store,job,plan){
  const {entries,cleanFps:fps}=plan;
  if(job.scope!=='full'||job.mode==='danmaku'||plan.canCopyOriginal||plan.canCopyVideo||
     plan.duration<10||entries.length>16||![24,25,30,50,60].includes(fps))return;
  const raw=entries[0].info,target=avcHash(raw);
  if(!target||raw.fps!==fps||raw.sampleAspectRatio!=='1:1'||raw.bFrames!==0||(entries[0].videoIssue&&!entries[0].changed))return;
  if((job.linkmicEvents?.length||0)+(job.cameraEvents?.length||0)>256)return;
  const events=(job.linkmicEvents||[]).filter(hasLinkmicOverlay);
  if(job.recordingStyle?.cameraPosition&&job.recordingStyle.cameraPosition!=='original')
    for(const e of job.cameraEvents||[])if(cameraLayout(e.layout))events.push(e);
  if(entries[0].changed)events.push(entries[0].changed);
  if(events.length>256)return;
  events.sort((a,b)=>a.time-b.time);
  const parts=[];
  for(const entry of entries){
    const {from,to,source,info}=entry;
    if(entry.seamEnd||source.closed!==2||source.error||(entry.videoIssue&&!entry.changed)||entry.wholeFromSource||
      Math.abs(from-source.start)>.001||Math.abs(to-from-source.duration)>.001||
      !(Math.abs(entry.base-from)<.001)||Math.abs(from*fps-Math.round(from*fps))>.001)return;
    if(avcHash(info)!==target||raw.width!==info.width||raw.height!==info.height||raw.fps!==info.fps){
      const {duration,frames}=frameSpan(from,to,fps);
      parts.push({entry,from,to,duration,frames,copy:false});
    }else{
      const split=windows(store,entry,events,fps);
      if(!split)return;
      parts.push(...split);
    }
  }
  if(parts.length>48||parts.some(p=>!p.frames||
     Math.abs(Math.round(p.from*fps)/fps-p.from)>.001))return;
  // Accumulated rounding must not move the sound at a reconnect.
  let drift=0;
  for(const [i,p] of parts.entries()){
    drift+=p.duration-(p.to-p.from);
    if(Math.abs(drift)>(i===parts.length-1?1/fps+.001:.001))return;
  }
  const redraw=parts.reduce((n,p)=>n+(p.copy?0:p.duration),0);
  if(!redraw||redraw>Math.min(180,plan.duration*.4))return;
  // The copy edges must be IDRs. Between two independent source renders
  // we may split on the output frame grid, with a fresh admission check.
  const bounded=[];
  for(const part of parts){
    if(part.copy||part.duration<=30){bounded.push(part);continue;}
    for(let n=0;n<part.frames;n+=30*fps){
      const frames=Math.min(30*fps,part.frames-n);
      bounded.push({...part,frames,from:part.from+n/fps,to:part.from+(n+frames)/fps,duration:frames/fps});
    }
  }
  return {parts:bounded,raw,fps,redraw};
}

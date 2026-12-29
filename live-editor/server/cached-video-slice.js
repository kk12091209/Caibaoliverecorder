import {PREPARED_REORDER, preparedVideoClock} from './export-encoding.js';

const timestamp=value=>typeof value==='number'||typeof value==='string'&&value.trim()?Number(value):NaN;

// Only the app's closed-GOP preparation profile opts into reordering.
// DTS must advance in decode order. PTS must be a permutation of exactly
// the same presentation frames, with no pictures crossing a cut boundary.
export function cachedVideoIndex(info,packets,fps,reorder=0){
  if(info?.codec!=='h264'||info.bFrames!==reorder||!Number.isFinite(fps)||fps<=0||info.fps!==fps||!info.encodingSignature||
    !Number.isInteger(info.frames)||info.frames<1||info.frames>36000||
    !Array.isArray(packets)||packets.length!==info.frames||
    reorder!==0&&(reorder!==PREPARED_REORDER||![30,60].includes(fps)||info.audioStreams!==0||
      !preparedVideoClock(info,info.frames,fps,reorder)))return null;
  const keys=[],seen=new Uint8Array(info.frames);
  let highest=-1;
  for(let frame=0;frame<packets.length;frame++){
    const p=packets[frame];
    const pts=timestamp(p?.pts_time),dts=timestamp(p?.dts_time),shown=Math.round(pts*fps);
    if(!Number.isFinite(pts)||!Number.isFinite(dts)||Math.abs(dts-(frame-reorder)/fps)>.00001||
      (!reorder&&Math.abs(pts-dts)>.00001)||Math.abs(pts-shown/fps)>.00001||shown<0||shown>=info.frames||seen[shown]||
      shown<frame-reorder||shown>frame+reorder||typeof p.flags!=='string'||/[DC]/.test(p.flags))return null;
    if(p.flags.includes('K')){
      if(shown!==frame||highest>=frame)return null;
      keys.push(frame);
    }
    if(!keys.length||reorder&&frame-keys.at(-1)>=120)return null;
    seen[shown]=1;
    highest=Math.max(highest,shown);
  }
  return {keys,frames:info.frames,signature:info.encodingSignature};
}

export function splitCachedVideo(part,index,fps){
  const origin=Math.round(part.startMs/1000*fps),from=Math.round(part.from*fps)-origin,to=Math.round(part.to*fps)-origin;
  if(from<0||to>index.frames||to<=from)return null;
  const start=index.keys.find(frame=>frame>=from)??index.frames;
  const end=to===index.frames?to:index.keys.findLast(frame=>frame<=to);
  // Tiny copies rarely repay the probe/mux cost. Short cuts keep one render.
  if(end===undefined||end-start<fps)return null;
  const span=(a,b,copy)=>({...part,from:(origin+a)/fps,to:(origin+b)/fps,
    ...(copy?{reuse:{file:part.cacheFile,from:a/fps,to:b/fps,frames:b-a,signature:index.signature}}:{})});
  return [...(start>from?[span(from,start,false)]:[]),span(start,end,true),...(end<to?[span(end,to,false)]:[])];
}

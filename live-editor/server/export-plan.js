import fs from 'node:fs/promises';
import path from 'node:path';
import {sourceStream,seekBase} from './ingest.js';
import {canCopyFullSource} from './export-encoding.js';
import {codecHeaderSignature,stableSourceRangeStatus} from './source-range-identity.js';
import {cameraLayout} from '../shared/recording-style.js';
import {videoReadStart} from './render-sequence.js';
import {hasLinkmicOverlay,isRadioStage} from '../shared/linkmic-labels.js';
import {CHORUS_SCENE} from '../shared/radio-layout.js';

// Select by the saved wall clock. Only a proved media overlap can bridge a
// delay between file openings when the selection has footage on both sides.
function recordedSegments(sources, range, checkGaps) {
  const result=[];
  let cursor=range.start;
  for(const [i,source] of sources.entries()) {
    const next=sources[i+1];
    // After the next file opens, an overlapping wall time names that file.
    // Older saved positions before the opening can still alias the same media.
    const end=next && source.seamToNext?.next===next.id
      ? Math.min(source.start+source.duration,next.start) : source.start+source.duration;
    const from=Math.max(cursor,source.start),to=Math.min(range.end,end);
    if(to<=from)continue;
    if(checkGaps && from-cursor>.15) {
      const previous=sources[i-1];
      if(previous?.seamToNext?.next!==source.id || result.at(-1)?.source!==previous)
        throw new Error('选段跨越直播断流空缺，请分别添加空缺前后的选段，避免伪造缺失画面。');
    }
    result.push({source,from,to});
    cursor=to;
  }
  return {result,cursor};
}

function projectSegments(sources, recorded) {
  if(!recorded.some(s=>s.source.seamToNext))return recorded;
  const intervals=new Map();
  function add(source,from,to) {
    if(to<=from)return;
    if(!intervals.has(source.id))intervals.set(source.id,[]);
    intervals.get(source.id).push({source,from,to});
  }
  for(const segment of recorded) {
    let {source,from,to}=segment;
    let index=sources.indexOf(source);
    // Follow the source chain as short successive recordings can overlap.
    while(source.seamToNext && source.seamToNext.next===sources[index+1]?.id) {
      const seam=source.seamToNext,cut=seam.videoCut;
      add(source,from,Math.min(cut,to));
      if(to<=cut){from=to;break;}
      from=seam.nextVideoStart+(Math.max(cut,from)-cut);
      to=seam.nextVideoStart+(to-cut);
      source=sources[++index];
      to=Math.min(to,source.start+source.duration);
    }
    add(source,from,to);
  }
  const result=[];
  for(const source of sources) {
    const list=intervals.get(source.id);
    if(!list)continue;
    for(const segment of list.sort((a,b)=>a.from-b.from)) {
      const last=result.at(-1);
      if(last?.source===source && segment.from<=last.to+.000001)last.to=Math.max(last.to,segment.to);
      else result.push(segment);
    }
    const last=result.at(-1);
    if(source.seamToNext && last.to===source.seamToNext.videoCut)last.seamEnd=source.seamToNext;
  }
  return result;
}

export function availableSegments(sources,range) {
  return projectSegments(sources,recordedSegments(sources,range,false).result);
}

// Douyin voice rooms can deliver square or 4:3 video behind a portrait stage.
// Choose a portrait canvas only when the entire selection is a verified stage;
// missing or conflicting stage evidence keeps the ordinary source dimensions.
export function exportPictureSize(info,sources,events=[],ranges) {
  const original={width:Math.max(2,Math.floor(info.width/2)*2),height:Math.max(2,Math.floor(info.height/2)*2)};
  const squarePlaceholder=info.width===info.height&&info.width<=360;
  if(!events.some(event=>isRadioStage(event)&&(squarePlaceholder||event.scene===CHORUS_SCENE)))return original;
  const segments=ranges?ranges.flatMap(r=>availableSegments(sources,r)):
    sources.map(source=>({source,from:source.start,to:source.start+source.duration}));
  if(!segments.length)return original;
  const bySource=Map.groupBy(events,event=>event.source);
  for(const {source,from,to} of segments){
    let through=from;
    const firstFrame=from===source.start&&info.fps>0?Math.min(.1,Math.ceil(1000/info.fps)/1000):0;
    for(const event of bySource.get(source.id)||[]){
      if(event.end<=from||event.time>=to)continue;
      // On stream opening the layout's presentation timestamp can follow
      // the first decoding timestamp by one frame. Only the canvas changes
      // ahead of it; portraits and backdrops still use the exact event range.
      const lead=through===from?firstFrame:0;
      if(!isRadioStage(event)){
        // A voice roster can precede the first layout on that same source.
        // It supplies no picture evidence, just like a missing startup event.
        if(lead>0&&event.end<=from+lead+.000001&&event.mode==='radio'&&!event.layout&&
          event.participants?.length&&event.participants.every(p=>p.audioOnly===true||p.empty===true))continue;
        return original;
      }
      if(event.time>through+lead+.000001)return original;
      through=Math.max(through,event.end);
    }
    if(through<to-.000001)return original;
  }
  return {width:720,height:1280};
}

export function exportSegments(sources,ranges,scope) {
  return ranges.flatMap(range=>{
    const {result,cursor}=recordedSegments(sources,range,scope!=='full');
    if(range.end-cursor>.15)throw new Error('选段末尾尚未完整写入，请稍后重新导出。');
    return projectSegments(sources,result);
  });
}

export async function sourceExportPlan(media,job,sources,firstInfo) {
  const segments=exportSegments(sources,job.ranges,job.scope),entries=[];
  // Radio seats force a video redraw. An unspecified video SAR does not
  // invalidate the original AAC track in an otherwise compatible full export.
  const keepUnspecifiedAspect=segments.some(segment=>segment.seamEnd)||job.linkmicEvents?.some(isRadioStage)===true;
  for(const segment of segments){
    const {source,from,to}=segment;
    const info=entries.length?await media.probeSource(source,from):firstInfo||await media.probeSource(source,from);
    const base=seekBase(media.store,source.id,from);
    const key=media.store.get('SELECT seq FROM keyframes WHERE source=? ORDER BY time LIMIT 1',source.id);
    // Whole-source reading retains AAC packets before the first video keyframe.
    // Only a small verified startup offset is eligible; sourceStream also
    // checks that the first stored video packet is a random-access frame.
    const wholeFromSource=base>source.start+.001&&base-source.start<=.1&&key?.seq===0;
    // A verified tail can be omitted without breaking decode dependencies.
    // All other whole-source requirements (closed, compatible, starts at IDR) still apply.
    const originalEnd=segment.seamEnd ? source.start+source.duration : to;
    entries.push({...segment,info,base,wholeFromSource,whole:canCopyFullSource({scope:'full',ranges:[{start:from,end:originalEnd}]},[source],info,wholeFromSource?source.start:base,{keepUnspecifiedAspect})});
  }
  let reason='';
  if(job.scope!=='full'||job.ranges.length!==1)reason='精确剪辑沿用逐帧处理。';
  else if(!entries.length||entries.some(e=>!e.whole))reason='来源不是完整、兼容且从首个关键帧开始的片段。';
  if(!reason){
    // A sample at the beginning cannot certify a later codec epoch. Require
    // sealed header history and matching decoder configuration across sources.
    let signature;
    for(const entry of entries){
      const rows=media.store.all('SELECT DISTINCT header FROM chunk_identities WHERE source=?',entry.source.id);
      const headers=new Set(rows.map(row=>codecHeaderSignature(row.header)));
      const current=JSON.stringify([entry.info.encodingSignature,entry.info.fps,...headers]);
      if(headers.size>1||(entries.length>1||entry.wholeFromSource)&&(!entry.info.encodingSignature||!rows.length||headers.size!==1||signature&&current!==signature)){reason='来源的编码参数或编码头不一致，沿用完整编码。';break;}
      signature=current;
    }
  }
  const canCopyStreams=!reason;
  if(!reason&&(job.linkmicEvents||[]).some(hasLinkmicOverlay))reason='需要把连麦标注绘入画面。';
  if(!reason&&job.recordingStyle&&job.recordingStyle.cameraPosition!=='original'&&(job.cameraEvents||[]).some(e=>cameraLayout(e.layout)&&segments.some(s=>s.source.id===e.source&&s.from<e.end&&s.to>e.time)))reason='需要按录制样式调整独立摄像头。';
  // A clean re-encode uses one output clock across all selected sources.
  // A lower first rate would discard distinct frames after a reconnect.
  const cleanFps=entries.reduce((rate,entry)=>Math.max(rate,entry.info.fps),0);
  return {entries,segments,cleanFps,duration:segments.reduce((sum,e)=>sum+e.to-e.from,0),canCopyStreams,canCopyOriginal:!reason,reason};
}

const concatPath=file=>path.resolve(file).replace(/\\/g,'/').replace(/'/g,"'\\''");

// A confirmed overlap shares an encoder clock across files. Continue the old
// clock on both tracks, retaining the new IDR's composition time and AAC lead.
async function* copyInput(store,group,exact,onVideoPts,firstBase=group[0].source.start,firstWhole=exact,signal) {
  let appendAt;
  for(let i=0;i<group.length;i++) {
    const entry=group[i];
    if(i){
      const old=group[i-1],cut=old.seamEnd;
      appendAt=(appendAt??0)+(cut.videoCut-(i===1?firstBase:old.source.start))-(cut.nextVideoStart-entry.source.start);
    }
    const from=i ? entry.source.start : entry.from;
    const wholeSource=((i ? exact : firstWhole)&&from===entry.source.start)||entry.wholeFromSource;
    yield* sourceStream(store,entry.source.id,from,entry.to,{wholeSource,seamEnd:entry.seamEnd,appendAt,onVideoPts,signal});
  }
}

function connectedDuration(segments) {
  const skipped=segments.slice(0,-1).reduce((total,s)=>total+s.seamEnd.nextVideoStart-s.seamEnd.videoCut,0);
  return segments.at(-1).to-segments[0].from-skipped;
}

// The FLV index stores decoding times. At the new source's first IDR the
// preceding GOP can still own displayed pictures, even for a selection that
// projects entirely onto the new file. Feed both sides to the same decoder.
export function clipPreroll(sources,source,from) {
  const group=[];
  for(let i=sources.findIndex(s=>s.id===source.id);i>0;i--){
    const previous=sources[i-1],seam=previous.seamToNext;
    if(seam?.next!==source.id || !(from<seam.nextVideoStart+seam.compositionMs/1000))break;
    from-=seam.nextVideoStart-seam.videoCut;source=previous;
    group.unshift({source,from,to:seam.videoCut,seamEnd:seam});
  }
  return group;
}

export function clipDecodeInput(store,sources,segments,info) {
  const first=segments[0],group=[...clipPreroll(sources,first.source,first.from),...segments.map(segment=>({...segment}))];
  const {source,from}=group[0],shift=first.from-from;
  const readFrom=videoReadStart(source,from,info);
  const key=seekBase(store,source.id,readFrom);
  if(key===undefined)throw new Error('选段没有可用关键帧。');
  const firstWhole=readFrom===source.start && source.closed===2 && store.get('SELECT seq FROM keyframes WHERE source=? ORDER BY time LIMIT 1',source.id)?.seq===0;
  const base=firstWhole?source.start:key;
  group[0].from=readFrom;
  // Negative composition offsets can place a required final frame later in
  // decode order. sourceStream already reads one tenth of a second of tail.
  if(info?.bFrames>0 && info.fps>0)group.at(-1).to+=Math.max(0,(info.bFrames+2)/info.fps-.1);
  return {base:base+shift,start:first.from-(base+shift),duration:connectedDuration(segments),singleSource:segments.length===1,
    open:signal=>copyInput(store,group,true,undefined,base,firstWhole,signal)};
}

export function connectedClip(store,sources,segments,info) {
  if(!segments.length || segments.length===1 && (!info || info.bFrames===0) || !segments.slice(1).every((part,i)=>{
    const seam=segments[i].seamEnd;
    return seam?.next===part.source.id && part.from<=seam.nextVideoStart+.000001;
  }))return null;
  if(segments.some(({source,from,to})=>!stableSourceRangeStatus(store,source,from,to).ready))return null;
  return clipDecodeInput(store,sources,segments,info);
}

// Independent reconnects still get separate containers, so a true media gap
// does not turn into a fabricated sequence of frames.
export async function copyOriginal(media,plan,workDir,name='final.mp4',spareSignal) {
  if(!plan.canCopyOriginal)throw new Error('原画面复制条件未通过。');
  const groups=[],parts=[];let frames=0,signature;
  for(const entry of plan.entries){
    const group=groups.at(-1);
    if(group?.at(-1).seamEnd?.next===entry.source.id)group.push(entry);
    else groups.push([entry]);
  }
  const exact=groups.some(group=>group.length>1);
  try{
    for(const [index,group] of groups.entries()){
      media.assertExportActive?.();
      const entry=group[0],single=groups.length===1,file=single?name:`original-${index}.mp4`;
      const duration=connectedDuration(group);
      let firstPts=Infinity,lastPts=-Infinity;
      const observe=exact&&!single ? pts=>{firstPts=Math.min(firstPts,pts);lastPts=Math.max(lastPts,pts);} : undefined;
      // For a verified chain sourceStream enforces the exact per-track bounds.
      // Applying -t to these streams would drop retained B frames / final AAC.
      await media.process(['-fflags','+genpts','-threads','2','-f','flv','-i','pipe:0',...(exact?[]:['-t',String(duration)]),
        '-map','0:v:0','-map','0:a:0?','-c','copy',...(single?['-movflags','+faststart']:[]),'-y',file],
      {cwd:workDir,stage:'copy',input:copyInput(media.store,group,exact,observe),...(spareSignal?{signal:spareSignal,spareCopy:true}:{})});
      const info=await media.probe(path.join(workDir,file));
      const tolerance=Math.max(.1,((info.bFrames||0)+2)/entry.info.fps);
      if(info.codec!==entry.info.codec||info.width!==entry.info.width||info.height!==entry.info.height||info.fps!==entry.info.fps||
        (exact && info.sampleAspectRatio!==entry.info.sampleAspectRatio)||
        info.audioStreams!==entry.info.audioStreams||!Number.isFinite(info.frames)||!Number.isFinite(info.duration)||
        Math.abs(info.duration-duration)>tolerance||
        !info.encodingSignature||signature&&info.encodingSignature!==signature)throw new Error('原画面封装后的时长或编码信息不一致。');
      const part={file,duration};
      if(observe){
        // A disconnected GOP can end with a P frame whose display timestamp
        // is several frame times beyond the container's reported duration.
        const audio=info.audioStreams ? await media.probeAudio(path.join(workDir,file)) : null;
        part.videoStart=info.startTime;
        part.videoEnd=info.startTime+(lastPts-firstPts)/1000+1/info.fps;
        part.audioStart=audio ? Number(audio.start_time) : 0;
        part.audioEnd=audio ? part.audioStart+Number(audio.duration) : 0;
        if(![part.videoStart,part.videoEnd,part.audioStart,part.audioEnd].every(Number.isFinite))throw new Error('原片缺少可验证的接缝时间戳。');
      }
      signature=info.encodingSignature;frames+=info.frames;parts.push(part);
    }
    if(parts.length>1){
      let muxDuration=parts.reduce((sum,part)=>sum+part.duration,0);
      if(exact){
        for(let i=0;i+1<parts.length;i++){
          const part=parts[i],next=parts[i+1];
          const spacing=Math.max(part.duration,part.videoEnd-next.videoStart,part.audioEnd-next.audioStart);
          muxDuration+=spacing-part.duration;
          part.duration=spacing;
        }
      }
      await fs.writeFile(path.join(workDir,'original-concat.txt'),'ffconcat version 1.0\n'+parts.map(p=>`file '${concatPath(path.join(workDir,p.file))}'\nduration ${p.duration}`).join('\n'));
      await media.process(['-f','concat','-safe','0',...(exact?['-auto_convert','0']:[]),'-i','original-concat.txt','-map','0:v:0','-map','0:a:0?','-c','copy',
        ...(exact?[]:['-t',String(plan.duration)]),'-movflags','+faststart','-y',name],{cwd:workDir,stage:'mux'});
      const info=await media.probe(path.join(workDir,name));
      if(info.frames!==frames||!Number.isFinite(info.duration)||Math.abs(info.duration-muxDuration)>Math.max(.1,((info.bFrames||0)+2)/plan.entries[0].info.fps))throw new Error('多段原画面拼接后的帧数或时长不一致。');
    }
    return name;
  }catch(error){media.assertExportActive?.();error.originalCopyFailure=true;throw error;}
}

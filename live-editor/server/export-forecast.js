import {savedRecordingStyle} from '../shared/recording-style.js';
import {savedDanmakuStyle} from '../shared/danmaku-style.js';
import {sourceExportPlan} from './export-plan.js';
import {readTrackScan} from './recording-track-scan.js';

// Small, local cohort key. Never retain stream identifiers or host names.
export function speedClass(info,mode,acceleration,overlayFps) {
  return [process.platform,process.arch,mode,acceleration,info.width,info.height,Math.round(info.fps),
    mode==='clean'?0:overlayFps].join('-');
}

// Do not inspect historical job payloads (they may contain megabytes of
// messages). Use only recent, successful, comparable full-length exports.
export function historicalInterval(records,{key,seconds,coverage,video,audio}){
  if(!(seconds>=30)||!key||video==='partial')return;
  const samples=[];
  for(const record of records){
    const t=record.timing;
    if(!t||record.scope!=='full'||t[9]!==key||t[5]!==video||t[6]!==audio||
       !(t[8]>=seconds*.5&&t[8]<=seconds*2)||!(t[0]>0&&Number.isFinite(t[0])))continue;
    if(coverage!==null&&(!Number.isFinite(t[1])||Math.abs(t[1]-coverage)>.1))continue;
    samples.push(t[0]/1000*seconds/t[8]);
    if(samples.length===8)break;
  }
  if(samples.length<2)return;
  samples.sort((a,b)=>a-b);
  if(samples.at(-1)>samples[0]*2)return;
  return {low:Math.max(1,Math.floor(samples[0]*.85)),high:Math.ceil(samples.at(-1)*1.2),samples:samples.length};
}

function history(store){
  return store.all(`SELECT s.details FROM (SELECT id FROM (SELECT id,status FROM jobs ORDER BY rowid DESC LIMIT 120) WHERE status='done' LIMIT 40) j
    JOIN export_job_summaries s ON s.job=j.id WHERE length(s.details)<8192`).flatMap(row=>{
    try{const item=JSON.parse(row.details);return Array.isArray(item?.timing)?[item]:[];}catch{return [];}
  });
}

// Display only candidate coverage. Do not lease files, generate a layout,
// launch FFmpeg, walk cache folders or interfere with the live worker.
function candidateSeconds(media,id){
  const ranges=new Map();
  const row=media.preparation?.row(id);
  const known=row?.scope==='full'&&row.prepared_seconds>0?row.prepared_seconds:0;
  const entries=media.renderCache?.entries;
  if(!entries||entries.size>10000)return known;
  for(const {spec,deleting,removing} of entries.values()){
    if(deleting||removing||spec.sessionId!==id)continue;
    if(!ranges.has(spec.sourceId))ranges.set(spec.sourceId,[]);
    ranges.get(spec.sourceId).push([spec.startMs,spec.endMs]);
  }
  let ms=0;
  for(const group of ranges.values()){
    let through=0;
    for(const [a,b] of group.sort((x,y)=>x[0]-y[0])){
      ms+=Math.max(0,b-Math.max(a,through));
      through=Math.max(through,b);
    }
  }
  return ms?ms/1000:known;
}

export async function exportForecast(media,id){
  const {store}=media,session=store.session(id);
  if(!session||session.status!=='finished'||!session.duration||media.closed)return {pending:true};
  const candidate=candidateSeconds(media,id);
  const provisional={pending:true,candidate:Math.min(session.duration,candidate),duration:session.duration};
  if(media.isRecording?.()||media.processing||media.closed)return provisional;
  const sources=store.sources(id);
  if(!sources.length||sources.length>16||sources.some(s=>s.closed!==2||s.error))return provisional;
  const metadata=store.settingsByKey(sources.map(s=>'metadata:'+s.id));
  if(sources.some(s=>!(metadata.get('metadata:'+s.id)?.metadataVersion>=2)))return provisional;
  // A forecast cannot justify reconstructing a dense multi-hour layout in
  // the UI turn. Keep the cost bounded even on a finished legacy source.
  if(store.linkmic&&sources.some(s=>store.setting('linkmic-index:'+s.id)?.staging))return provisional;
  if(store.linkmic&&['linkmic_frames','camera_frames','radio_rosters','radio_subtitles'].some(table=>
    store.get('SELECT COUNT(*) n FROM (SELECT 1 FROM '+table+
      ' f JOIN sources s ON s.id=f.source WHERE s.session=? LIMIT 513)',id).n>512))return provisional;
  const scans=sources.map(s=>readTrackScan(store,s));
  const recordingStyle=savedRecordingStyle(store);
  const job={scope:'full',mode:'dual',ranges:[{start:0,end:session.duration}],recordingStyle,
    cameraEvents:recordingStyle.cameraPosition==='original'?[]:store.linkmic?.cameraEvents?.(id)||[],
    linkmicEvents:store.linkmic?.events?.(id)||[]};
  const plan=await sourceExportPlan({store,probeSource:async s=>metadata.get('metadata:'+s.id)},job,sources);
  const video=plan.canCopyOriginal||plan.separatePicture?'copy':plan.cleanWindows?'partial':'encode';
  const audio=plan.silent?'none':!plan.canCopyAudio?'encode':scans.some(s=>s?.continuous===false)?'check':'copy';
  const recent=history(store),estimates={},fps=savedDanmakuStyle(store).fps;
  const {duration}=plan,ready=Math.min(candidate,duration);
  for(const mode of ['dual','clean','danmaku']){
    // A just-reopened cache can be present without an in-memory inventory.
    if(mode!=='clean'&&!ready&&!media.renderCache?.loaded?.has(id))continue;
    const key=speedClass(plan.entries[0].info,mode,media.exportAcceleration,fps);
    estimates[mode]=historicalInterval(recent,{key,seconds:duration,coverage:mode==='clean'?null:ready/duration,
      video:mode==='danmaku'?'none':video,audio});
  }
  return {video,audio,duration,candidate:ready,videoReason:plan.videoIssue||plan.reason,audioReason:plan.audioIssue,
    redraw:plan.cleanWindows?.redraw,estimates};
}

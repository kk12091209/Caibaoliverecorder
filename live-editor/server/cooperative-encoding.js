import { cooperativeRenderer } from './dense-ass.js';
import { appleWorkerBudget, userNeedsMedia } from './foreground-render-policy.js';
import { mediaFailure } from './media-retry.js';

const preset='stitchable=1:scenecut=0:ref=1:weightp=0:psy=0:8x8dct=1:cabac=1:chroma-qp-offset=0';
const version=1;

// These are closed, constant-frame-rate AVC exports only. Keep every
// prepared/cached frame on its original profile, including local repairs.
export function cooperativeLevel(plan){
  const {width,height,fps,encoder}=plan.profile,source=plan.sourceExport;
  if(!plan.fullExport||plan.live||plan.cpuCheckpoints||!encoder?.hardware||
     encoder.id!=='h264_videotoolbox'||encoder.maxSessions===1||fps!==60||
     !source?.canCopyStreams||source.entries?.length!==1||!(source.duration>=600)||
     plan.linkmicEvents?.length||plan.cameraEvents?.length||
     plan.info?.width!==width||plan.info?.height!==height||source.entries[0].source?.closed!==2)return;
  const long=Math.max(width,height),short=Math.min(width,height);
  if(long===1280&&short===720)return '3.2';
  if(long===1920&&short===1080)return '4.2';
}

export function resumeCooperation(job,plan){
  return !!job.processingRecovery&&job.cooperativeAvc===version&&!!cooperativeLevel(plan);
}

// Freeze one common AVC profile before signing the export checkpoint.
// A resumed job keeps the same GOP geometry and can finish on hardware
// alone, even if the optional helper has since disappeared.
export async function configureCooperation(media,job,plan,parts) {
  const level=cooperativeLevel(plan);
  if(!level||parts.length<10||parts.some(p=>p.file||p.cached||p.reuse||p.repairSpec))return;
  if(job.processingRecovery){
    if(!resumeCooperation(job,plan))return;
  }else{
    // The bundled stitchable x264 helper omits VUI. VideoToolbox can carry
    // the source colour description there, so those blocks cannot share an
    // AVC configuration. Avoid encoding a minute only to return it to the
    // hardware queue. A prior checkpoint retains its original configuration.
    if(plan.info.hasAvcColorDescription!==false)return;
    if(media.exportAcceleration!=='auto'||plan.power!=='normal')return;
    const tool=cooperativeRenderer(media,plan.info);
    if(!tool)return;
    const permit=await appleWorkerBudget(media,plan.profile,true);
    if(!permit)return;
    plan.assist={tool,level,permit};
    job.cooperativeAvc=version;
  }
  plan.profile={...plan.profile,cooperativeAvc:version,
    arguments:[...plan.profile.arguments,'-profile:v','high','-level:v',level]};
}

export function softwareAvcArguments(level,threads=3){
  return ['-c:v','libx264','-preset','veryfast','-crf','15','-threads',threads===1?'1':threads===2?'2':'3','-g','120','-bf','0',
    '-pix_fmt','yuv420p','-profile:v','high','-level:v',level,'-x264-params',preset,
    '-video_track_timescale','60000','-movie_timescale','60000'];
}

const miss=reason=>Object.assign(new Error('本段交回常规编码任务处理。'),{code:'COOPERATIVE_MISS',reason});

function watchSpareEncoder(media,permit,parent) {
  if(userNeedsMedia(media))throw miss('pressure');
  const controller=new AbortController(),signal=AbortSignal.any([controller.signal,parent]);
  let checking=false,ticks=0;
  const timer=setInterval(async()=>{
    if(userNeedsMedia(media)){controller.abort();return;}
    if(++ticks%8||checking)return;
    checking=true;
    try{if(!await permit('running'))controller.abort();}catch{controller.abort();}
    finally{checking=false;}
  },250);
  timer.unref();
  return {signal,close:()=>clearInterval(timer),interrupted:error=>controller.signal.aborted&&
    (error.name==='AbortError'||['ABORT_ERR','PREP_CANCELLED'].includes(error.code))};
}

// The second CPU worker uses exactly the prepared encoder profile. Yield
// only this worker under pressure and return its unfinished interval.
export async function renderPreparedCpu(renderer,plan,part,options,permit){
  const {media}=renderer;
  options.signal.throwIfAborted();
  const watch=watchSpareEncoder(media,permit,options.signal);
  try{
    await renderer.renderVideo(plan,part.source,part.from,part.to,part.file,{...options,signal:watch.signal});
    watch.signal.throwIfAborted();
  }catch(error){
    renderer.encodedInfo.delete(part.file);
    media.assertExportActive?.();
    options.signal.throwIfAborted();
    if(!media.closed&&watch.interrupted(error))throw miss('pressure');
    throw error;
  }finally{watch.close();}
}

// Only a validated private file may be marked complete. A yield/mismatch
// returns this exact interval to an ordinary worker, never to the muxer.
export async function renderAssisted(renderer,plan,part,reference,options) {
  const {media}=renderer,{tool,level,permit}=plan.assist;
  media.assertExportActive?.();
  options.signal.throwIfAborted();
  const watch=watchSpareEncoder(media,permit,options.signal),{signal}=watch;
  try{
    const meta=await renderer.renderVideo(plan,part.source,part.from,part.to,part.file,{
      ...options,signal,assisted:{tool,arguments:softwareAvcArguments(level,permit.threads)}
    });
    signal.throwIfAborted();
    if(!reference?.encodingSignature||reference.bFrames!==0||meta.encodingSignature!==reference.encodingSignature||
       meta.codec!=='h264'||meta.audioStreams!==0||meta.videoStreams!==1||meta.bFrames!==0||
       meta.fps!==plan.profile.fps||meta.frames!==Math.round(part.duration*meta.fps)||
       !Number.isFinite(meta.startTime)||Math.abs(meta.startTime)>.00001||
       !Number.isFinite(meta.duration)||Math.abs(meta.duration-part.duration)>.00002)throw miss('format');
    return {assisted:true};
  }catch(error){
    renderer.encodedInfo.delete(part.file);
    media.assertExportActive?.();
    options.signal.throwIfAborted();
    if(media.closed||error.code==='EXPORT_CANCELLED')throw error;
    // The renderer reports any interrupted filter graph as PREP_CANCELLED.
    // Only this worker's own controller may translate it into a local miss.
    if(watch.interrupted(error))throw miss('pressure');
    if(error.code==='PREP_CANCELLED')throw error;
    const missingTool=error.path===tool&&['ENOSYS','ENOENT','ENOEXEC','EACCES','EPERM'].includes(error.code);
    if(!missingTool&&(error.name==='AbortError'||error.code==='ABORT_ERR'||mediaFailure(error)!=='stop'))throw error;
    if(error.code==='COOPERATIVE_MISS')throw error;
    // A watchdog has stopped this optional encoder and drained its process.
    // Retry only its unfinished interval on the standard hardware path.
    throw miss(error.code==='MEDIA_STALLED'?'stalled':'encoder');
  }finally{watch.close();}
}

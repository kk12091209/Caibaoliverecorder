import {cachedVideoIndex} from './cached-video-slice.js';
import {preparedVideoClock} from './export-encoding.js';
import {mediaFailure} from './media-retry.js';

// The probe uses this tuple for exact compatibility. Diagnostics only expose
// field names, never encoder data, arbitrary stream tags or filesystem paths.
const fields=['编码','规格','级别','宽度','高度','像素格式','像素宽高比','时间基','编码头'];
const levels=new Set([10,11,12,13,20,21,22,30,31,32,40,41,42,50,51,52,60,61,62]);
function configuration(signature){
  if(typeof signature!=='string'||signature.length>512)return;
  try{
    const values=JSON.parse(signature);
    if(Array.isArray(values)&&values.length===fields.length)return values;
  }catch{ /* Unknown signatures still require exact equality. */ }
}

// Choose the largest common decoder configuration. A different MP4 time
// scale should not split a majority when the same pictures can be copied.
export function signatureGroup(signature) {
  const tuple=configuration(signature);
  if(!tuple||tuple[0]!=='h264'||!['1/60000','1/90000'].includes(tuple[7]))return signature;
  tuple[7]='1/60000';
  return JSON.stringify(tuple);
}

export function signatureDifferences(info,target){
  if(!info?.encodingSignature)return ['缺少编码信息'];
  if(info.encodingSignature===target)return ['帧数或时钟'];
  const actual=configuration(info.encodingSignature),reference=configuration(target);
  if(!actual||!reference)return ['编码配置'];
  return fields.filter((_,i)=>actual[i]!==reference[i]);
}

// Only change the MP4 track clock or raise an AVC level indication. Never
// lower a decoder requirement or infer that a different SPS/PPS is harmless.
// Metadata filters are optional. A miss goes back to the original pictures.
export function remuxOptions(info,target,part,profile){
  const a=configuration(info?.encodingSignature),b=configuration(target);
  const {fps,reorderFrames=0}=profile;
  if(!a||!b||b[0]!=='h264'||![30,60].includes(fps)||b[7]!=='1/60000'||
     ![0,1,3,4,5,6].every(i=>a[i]===b[i])||info.audioStreams!==0||
     !preparedVideoClock(info,Math.round(part.duration*fps),fps,reorderFrames))return;
  if(a[2]===b[2])return a[7]!==b[7]&&a[8]===b[8]?[]:undefined;
  if(levels.has(a[2])&&levels.has(b[2])&&a[2]<b[2])
    return ['-bsf:v','h264_metadata=level='+(b[2]/10).toFixed(1)];
}

// A higher x264 level can imply different VUI fields. When stream copy
// cannot reproduce them, use the reference level on a fresh source render.
// Do not force unverified driver options or relabel a higher-level stream.
export function repairPlan(plan,info,target) {
  const profile=plan.profile;
  if(profile.encoder.id!=='libx264'||!Array.isArray(profile.arguments))return plan;
  const a=configuration(info?.encodingSignature),b=configuration(target);
  if(!a||!b||b[0]!=='h264'||!levels.has(a[2])||!levels.has(b[2])||a[2]>=b[2]||
     ![0,1,3,4,5,6].every(i=>a[i]===b[i]))return plan;
  return {...plan,profile:{...profile,arguments:[...profile.arguments,'-level:v',(b[2]/10).toFixed(1)]}};
}

export async function remuxVerified(pipeline,part,file,target,profile,options){
  const {media}=pipeline,{fps,reorderFrames=0}=profile;
  const signal=media.exportSignal?.();
  try{
    await media.process(['-xerror','-copyts','-i',part.file,'-map','0:v:0','-an','-c:v','copy',...options,
      '-video_track_timescale','60000','-movie_timescale','60000','-y',file],{signal,stage:'copy'});
    const fresh=await pipeline.inspect(file);
    if(fresh.encodingSignature!==target||fresh.audioStreams!==0||
       !preparedVideoClock(fresh,Math.round(part.duration*fps),fps,reorderFrames))return false;
    const packets=await media.probePackets(file,{signal});
    return !!cachedVideoIndex(fresh,packets,fps,reorderFrames);
  }catch(error){
    media.assertExportActive?.();
    if(media.closed||signal?.aborted||error.savePending||error.automaticYield||error.name==='AbortError'||
        ['MEDIA_STALLED','ABORT_ERR','EXPORT_CANCELLED','PREP_CANCELLED'].includes(error.code)||
        mediaFailure(error)!=='stop')throw error;
    return false;
  }
}

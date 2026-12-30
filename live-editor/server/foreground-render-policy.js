import { setTimeout as delay } from 'node:timers/promises';
import { cpuTotals,liveSystemResources,measuredLoad } from './live-system-resources.js';
const GiB=1024**3;

// Independent VideoToolbox workers also spread the CPU subtitle renderer over
// several cores. Keep the existing two-worker budget on unmeasured devices.
export async function foregroundRenderConcurrency(plan,parts,{recording=false,resources,power}={}) {
  const encoder=plan.profile.encoder;
  if(!encoder.hardware||encoder.maxSessions===1||parts.length<2||recording||power==='conserve')return 1;
  if(plan.automatic){
    // A second encoder is productive on an idle host. Reserve memory for
    // preview and for a recorder that might open during this batch.
    let sample;
    try{sample=await resources?.();}catch{return 1;}
    const bytes=Math.max(256*1024**2,plan.profile.width*plan.profile.height*4*48);
    return sample?.cores>=4&&sample.total>=8*GiB&&sample.available>=2*GiB+bytes*2?2:1;
  }
  if(!resources)return 2;
  let sample;try{sample=await resources();}catch{return 2;}
  if(!sample)return 2;
  // Include decoder surfaces, subtitle buffers and headroom for the editor.
  // Never launch a second manual encoder under measured resource pressure.
  const bytes=Math.max(256*1024**2,plan.profile.width*plan.profile.height*4*48);
  if(sample.cores<4||sample.total<6*GiB||sample.available<GiB+2*bytes)return 1;
  if(encoder.id!=='h264_videotoolbox'||encoder.maxSessions===2||parts.length<4||power==='unknown')return 2;
  if(!Number.isFinite(sample.cores)||sample.cores<8||!Number.isFinite(sample.total)||sample.total<8*GiB)return 2;
  if(!Number.isFinite(sample.available)||!Number.isFinite(bytes))return 2;
  const capacity=Math.floor((sample.available-2*GiB)/bytes);
  return Math.max(2,Math.min(4,encoder.maxSessions??4,Math.floor(sample.cores/2),capacity));
}

// Native samplers report battery saver on Windows and Mac. An unavailable
// sample is not evidence of headroom. Never infer Windows temperatures.
export async function exportPower(media,encoder) {
  if(!encoder?.hardware||!['h264_videotoolbox','h264_nvenc','h264_qsv','h264_amf'].includes(encoder.id))return;
  const load=media.exportLoad??=liveSystemResources();
  try{
    const sample=await load();
    if(!sample?.supported||!Number.isFinite(sample.sampledAt)||Math.abs(Date.now()-sample.sampledAt)>20000||
       typeof sample.acPower!=='boolean'||typeof sample.lowPowerMode!=='boolean')return 'unknown';
    if(!sample.acPower||sample.lowPowerMode)return 'conserve';
    if(encoder.id==='h264_videotoolbox'){
      if(sample.source!=='macos-native')return 'unknown';
      if(['serious','critical'].includes(sample.thermal))return 'conserve';
      if(!['nominal','fair'].includes(sample.thermal))return 'unknown';
    }else if(sample.source!=='windows-native')return 'unknown';
    return 'normal';
  }catch{return 'unknown';}
}

// Only long, uncached Apple hardware exports were measured with four
// workers. Check once before admitting them, and again at every handoff.
// Extra workers retire for the rest of this export on any loss of headroom.
export async function automaticExtraWorkers(media,plan,parts) {
  const {encoder,width,height,fps}=plan.profile;
  if(!plan.automatic||!plan.fullExport||!encoder.hardware||encoder.id!=='h264_videotoolbox'||
    (encoder.maxSessions??4)<4||fps!==60||!(width*height<=1920*1080)||
    parts.length<12||!(plan.sourceExport?.duration>=600)||parts.some(p=>p.file||p.repairSpec||p.reuse||p.cached)||
    ['single','legacy'].includes(media.idlePolicy?.mode))return;
  return appleWorkerBudget(media,plan.profile,false);
}

export async function resumeHardwarePair(media,plan,remaining) {
  if(remaining.length<2||userNeedsMedia(media))return false;
  try{
    const sample=await media.livePreparationResources?.();
    if(!sample?.supported||!measuredLoad(sample)||sample.acPower!==true||sample.lowPowerMode!==false||
       !Number.isFinite(sample.sampledAt)||Math.abs(Date.now()-sample.sampledAt)>20000||
       sample.cpuUsage>.65||sample.source==='macos-native'&&sample.thermal!=='nominal'||
       !(sample.totalMemoryBytes>=8*GiB&&sample.availableMemoryBytes>=2*GiB))return false;
    const limit=await foregroundRenderConcurrency(plan,remaining,{resources:media.idlePolicy?.resources,power:'normal'});
    return limit>=2&&!userNeedsMedia(media);
  }catch{return false;}
}

export function userNeedsMedia(media){
  return media.closed||media.isRecording?.()||media.canStartAutomaticMedia?.()===false||
    media.previews?.size||media.interactiveChildren?.size||
    media.scheduler?.queue?.some(item=>item.kind==='interactive')||
    [...(media.scheduler?.active||[])].some(item=>item.kind==='interactive');
}

// A partial CPU cache normally reduces the remaining foreground encoder to
// two threads. On an idle, measured host that had four foreground threads
// available, share that original budget across two independent intervals.
// Never add an encoder during capture or on unmeasured/battery-powered PCs.
export async function preparedCpuWorker(media,plan,parts) {
  const {encoder,width,height,fps}=plan.profile;
  if(encoder.id!=='libx264'||encoder.hardware!==false||!(encoder.threads>=4)||plan.live||plan.cpuCheckpoints||
      !plan.fullExport||plan.preparing||media.idlePolicy?.threads!==2||media.idlePolicy.mode!=='adaptive'||
      !(width*height<=1920*1080&&fps>0&&fps<=60)||!media.livePreparationResources||
      !parts.some(p=>p.cached)||parts.some(p=>p.reuse||p.repairSpec)||
      parts.filter(p=>!p.cached&&p.to-p.from>=10).length<2||userNeedsMedia(media))return;
  const reserve=3*GiB+2*Math.max(256*1024**2,width*height*4*48);
  let retired=false;
  const permit=async phase=>{
    if(retired||userNeedsMedia(media))return false;
    try{
      const sample=await media.livePreparationResources();
      if(!sample?.supported||!measuredLoad(sample)||sample.cores<8||sample.acPower!==true||sample.lowPowerMode!==false||
         sample.source==='macos-native'&&sample.thermal!=='nominal'||!Number.isFinite(sample.sampledAt)||
         Math.abs(Date.now()-sample.sampledAt)>20000||!(sample.totalMemoryBytes>=12*GiB&&sample.availableMemoryBytes>=reserve)||
         sample.cpuUsage>(phase==='start' ? .30 : .80)||userNeedsMedia(media))retired=true;
    }catch{retired=true;}
    return !retired;
  };
  if(await permit('start'))return permit;
}

// Reserve at least two idle cores (and 20% on larger machines) for
// other work. Charge one more for this producer's decode and filters.
export function softwareThreadBudget(cores,usage){
  if(!Number.isInteger(cores)||cores<10||!Number.isFinite(usage)||usage<0||usage>.65)return 0;
  const room=cores*(1-usage)-Math.max(2,cores*.20)-1;
  return Math.max(0,Math.min(3,Math.floor(room+1e-6)));
}

// A single low-priority CPU producer uses at most three x264 threads. It
// replaces a hardware lane on four-slot hosts, and can be interrupted even
// part-way through a GOP. Keep headroom for the editor and live recording.
export async function appleWorkerBudget(media,{width,height},cooperate) {
  const busy=()=>userNeedsMedia(media);
  if(busy()||['single','legacy'].includes(media.idlePolicy?.mode))return;
  const buffers=Math.max(256*1024**2,width*height*4*48);
  const needed=3*GiB+4*buffers;
  const read=media.exportLoad??=liveSystemResources();
  let allowed=true,sampledAt,load;
  const suitable=(sample,reserve=needed)=>sample?.supported&&sample.source==='macos-native'&&
    (sample.thermal==='nominal'||cooperate&&sample.thermal==='fair')&&
    sample.acPower===true&&sample.lowPowerMode===false&&sample.totalMemoryBytes>=16*GiB&&
    sample.availableMemoryBytes>=Math.max(reserve,sample.totalMemoryBytes*.2)&&
    Number.isFinite(sample.sampledAt)&&Math.abs(Date.now()-sample.sampledAt)<=20000;
  let initial;
  const check=async(running=false)=>{
    if(!allowed)return false;
    try{
      if(busy())return allowed=false;
      const sample=await read();
      // At startup all workers need buffers. At a handoff the OS free
      // figure already excludes the active hardware workers' buffers.
      // Charge only the pending allocation, keeping the same system floor.
      const reserve=cooperate?3*GiB+(running?0:buffers):needed;
      if(!suitable(sample,reserve))return allowed=false;
      if(sample.sampledAt!==sampledAt){
        let usage=sample.cpuUsage;
        if(usage==null){
          const a=initial??cpuTotals();
          if(!initial)await delay(90);
          const b=cpuTotals();
          usage=b.total>a.total?1-(b.idle-a.idle)/(b.total-a.total):null;
        }
        if(!Number.isFinite(usage)||usage<0||usage>1)return allowed=false;
        sampledAt=sample.sampledAt;load=usage;
      }
      if(busy()||(!cooperate&&load>.55))allowed=false;
      return allowed;
    }catch{return allowed=false;}
  };
  try{
    const resources=await media.idlePolicy.resources({maxAgeMs:5000});
    if(!(resources.cores>=(cooperate?10:8)&&resources.total>=16*GiB&&resources.available>=needed))return;
    if(cooperate){
      // Start the CPU interval here. Only decide after the first real
      // hardware block: 90 ms during source indexing is not representative.
      if(!suitable(await read())||busy())return;
      initial=cpuTotals();
      let cooling=false,ceiling=3;
      const permit=async phase=>{
        if(!await check(phase==='running'))return false;
        // A short peak can be the software encoder's own work. Finish
        // that block, then wait for a quiet hardware handoff. Interaction,
        // heat, missing memory or severe pressure interrupt immediately.
        if(!initial&&!cooling&&load>.78){
          cooling=true;
          ceiling=Math.max(1,permit.threads-1);
        }
        if(phase==='running'){
          if(load>.93)allowed=false;
          return allowed;
        }
        if(initial||cooling){
          const threads=Math.min(ceiling,softwareThreadBudget(resources.cores,load));
          if(!threads)return phase==='next'?null:(allowed=false);
          permit.threads=threads;
        }
        initial=null;cooling=false;
        return true;
      };
      return permit;
    }
  }catch{return;}
  if(await check()&&load<=.35)return check;
}

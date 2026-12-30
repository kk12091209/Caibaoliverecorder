import {validateLegacyVideo} from './cache-integrity.js';
import {frameSpan} from './render-timeline.js';

const labels={
  missing:'无匹配文件',profile:'画面或编码配置变化',source:'素材指纹变化',
  layout:'弹幕或画面变化',invalid:'文件身份或凭据不符',digestMismatch:'内容校验失败',
  unavailable:'录制优先或复核暂不可用',legacyFailed:'旧片段解码或时钟不符',
  legacy:'旧缓存核验恢复',digest:'摘要核验恢复',promoted:'导出补存',skipped:'补存让位'
};

export function recordCacheSeconds(audit,kind,duration){
  if(audit&&duration>0&&Object.hasOwn(labels,kind))audit[kind]=(audit[kind]??0)+duration;
}

// Measure coverage once. Several generations and profiles for the same time
// interval must never inflate the amount on disk.
export function cacheInventory(cache,id,operation){
  if(!operation||operation.cacheAudit||!(cache.entries instanceof Map))return;
  const bySource=new Map();
  for(const e of cache.entries.values()){
    if(e.spec.sessionId!==id||e.removing||e.deleting)continue;
    const {sourceId,startMs,endMs}=e.spec;
    if(!bySource.has(sourceId))bySource.set(sourceId,[]);
    bySource.get(sourceId).push([startMs,endMs]);
  }
  let ms=0;
  for(const spans of bySource.values()){
    let end=0;
    for(const [a,b] of spans.sort((x,y)=>x[0]-y[0])){
      ms+=Math.max(0,b-Math.max(a,end));end=Math.max(b,end);
    }
  }
  return operation.cacheAudit={inventory:ms/1000};
}

export function cacheNotes(audit){
  const stats={inventory:Math.round(audit.inventory*1000)/1000};
  const notes=['缓存清单覆盖 '+stats.inventory+' 秒'];
  for(const [name,label] of Object.entries(labels)){
    if(!(audit[name]>0))continue;
    stats[name]=Math.round(audit[name]*1000)/1000;
    notes.push(label+' '+stats[name]+' 秒');
  }
  return {stats,notes};
}

function miss(cache,spec){
  let reason='missing';
  for(const e of cache.entries.values()){
    const s=e.spec;
    if(e.deleting||e.removing||s.sessionId!==spec.sessionId||s.sourceId!==spec.sourceId||
       s.startMs!==spec.startMs||s.endMs!==spec.endMs)continue;
    if(s.profileHash!==spec.profileHash){if(reason==='missing')reason='profile';continue;}
    if(s.sourceFingerprint!==spec.sourceFingerprint){if(reason!=='layout')reason='source';continue;}
    if(s.assHash!==spec.assHash){reason='layout';continue;}
    return 'invalid';
  }
  return reason;
}

export async function acquireForExport(pipeline,plan,part,spec,audit){
  const {media}=pipeline,cache=media.renderCache,signal=media.exportSignal?.();
  const span=frameSpan(part.from,part.to,plan.profile.fps);
  const options={
    signal,
    available:()=>!media.closed&&!media.isRecording?.()&&!signal?.aborted,
    recover:file=>validateLegacyVideo(pipeline,plan,file,
      frameSpan(part.startMs/1000,part.endMs/1000,plan.profile.fps).frames,signal)
  };
  const lease=await cache.acquire(spec,options);
  if(audit)recordCacheSeconds(audit,lease?options.recovered:options.reason??miss(cache,spec),span.duration);
  const op=media.exportContext?.getStore();
  if(options.recovered&&op?.duration>0&&op.job?.id&&audit){
    const seconds=(audit.legacy||0)+(audit.digest||0);
    try{
      pipeline.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=? AND status IN (\'queued\',\'running\')',
        Math.min(.5,.5*seconds/op.duration),op.job.id);
    }catch{/* Progress display cannot invalidate an already checked lease. */}
  }
  return lease;
}

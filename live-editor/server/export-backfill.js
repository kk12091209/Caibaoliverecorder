import path from 'node:path';
import {checkedFile} from './storage-files.js';
import {commentWindows} from './comment-patch.js';
import {hashRender} from './render-layout.js';
import {recordCacheSeconds} from './export-cache-audit.js';

// Fill gaps only for sessions already opted in for whole-recording preparation.
// An explicit pause, new recording or generation change wins immediately.
export function backfillPermit(media,plan,job) {
  const preparation=media.preparation;
  if(!plan.fullExport||job.mode==='clean'||job.processingRecovery||plan.cpuCheckpoints||
     !preparation?.enabled||media.isRecording?.())return;
  const row=preparation.row?.(plan.id);
  if(row?.scope!=='full'||row.paused)return;
  return ()=>{
    if(!preparation.enabled||preparation.closed||media.closed||media.isRecording?.()||
       media.previews?.size||media.interactiveChildren?.size||media.exportSignal?.()?.aborted)return false;
    const current=preparation.row(plan.id);
    return current?.scope==='full'&&!current.paused&&current.generation===row.generation;
  };
}

// Cache only fully verified foreground blocks. Keep the job's originals and
// its resume checkpoints intact; a cache failure must never fail the export.
export async function backfillExport(pipeline,plan,parts,checkpoint,outputs) {
  if(!plan.backfill||!parts?.length||!checkpoint?.ownsRendered)return;
  const workDir=checkpoint.directory;
  const {media}=pipeline,cache=media.renderCache,signal=media.exportSignal();
  const audit=media.exportContext?.getStore()?.cacheAudit;
  let current,reserve;
  for(const part of parts){
    const spec=part.cacheSpec;
    if(!spec||part.cached||part.reuse||part.assisted||part.patch||!part.complete||
       path.dirname(part.file)!==workDir||!/^part-\d+\.mp4$/.test(path.basename(part.file)))continue;
    try {
      if(!plan.backfill())break;
      current??=await pipeline.describe(plan.id,pipeline.store.edit(plan.id),plan.profile.encoder,{signal});
      const fresh=await pipeline.spec(current,part);
      if(hashRender(spec)!==hashRender(fresh))continue;
      const file=part.file,stat=await checkedFile(workDir,file);
      if(stat.nlink!==1n||!checkpoint.ownsRendered(file,stat)||!plan.backfill())break;
      // Publication may still need a full copy on the same volume.
      if(reserve===undefined){
        reserve=0;
        for(const result of outputs)reserve+=Number((await checkedFile(workDir,path.join(workDir,result.temporary))).size);
      }
      const stamp=pipeline.renderInputToken(plan.id,part);
      const lease=await cache.build(spec,null,{
        signal,estimatedBytes:Number(stat.size),commentWindows:commentWindows(plan,spec),
        rendered:{root:workDir,file,stat,reserve,allowed:plan.backfill},
        verifySource:async()=>plan.backfill()&&stamp===pipeline.renderInputToken(plan.id,part)&&
          hashRender(await pipeline.spec(plan,part))===hashRender(spec)
      });
      lease.release();
      recordCacheSeconds(audit,'promoted',part.duration);
    } catch(error) {
      media.assertExportActive?.();
      recordCacheSeconds(audit,'skipped',part.duration);
      if(media.closed||signal?.aborted||error.code==='PREP_SPACE'||error.code==='PREP_CANCELLED')break;
    }
  }
}

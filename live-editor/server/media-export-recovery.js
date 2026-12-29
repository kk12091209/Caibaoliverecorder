import fs from 'node:fs/promises';
import path from 'node:path';
import { exportSegments } from './export-plan.js';
import { writableDirectory } from './directories.js';
import { clipFile } from './output-names.js';

export async function recoverPendingSaves(media, ) {
  for(const row of media.store.all("SELECT id,status,data FROM jobs WHERE status IN ('failed','saving','save_failed','finalizing','running','interrupted') OR (status='done' AND data LIKE '%replacedStages%')")) {
    if(media.closed)break;
    const job=media.store.jobDetails(row);if(job.recoveryInvalid)continue;
    if(row.status==='done'){
      if(job.replacedStages?.length&&await media.publication.verifyPublished(job))await media.cleanReplacedStages(job);
      continue;
    }
    const saving=row.status==='saving'||row.status==='save_failed'||!!job.pendingPublication||!!job.publishedFiles?.length;
    try {
    const pending=await media.recoverExportStage(job);
    if(media.closed)break;
    if(!pending) {
      if(await media.publication.verifyPublished(job)){
        if(!media.closed)await media.completeSave(job);
      }else if(saving){
        // No verified receipt: retain any surviving output and stop reporting a live writer.
        delete job.resumeOnLaunch;
        job.canRetrySave=false;
        media.store.run("UPDATE jobs SET status='save_failed',data=?,error=? WHERE id=?",JSON.stringify(job),
          '保存中断，无法核实成片。请检查暂存文件和导出目录。',row.id);
      }else if(row.status==='finalizing'){
        // The muxer was interrupted before publication. Resume only the
        // original checkpointed job, otherwise leave a manual retry.
        const resume=job.resumeOnLaunch===true&&job.processingRecovery?.version===1;
        media.store.run('UPDATE jobs SET status=?,error=? WHERE id=?',resume?'interrupted':'failed',
          '上次导出在合并时中断，可继续导出。',row.id);
      }
      continue;
    }
    const stage=await media.publication.stagedFiles(job,pending);
    job.pendingPublication=pending;job.canRetrySave=stage==='complete'||stage==='publishing';
    if(!job.canRetrySave)delete job.resumeOnLaunch;
    const message=stage==='changed'?'暂存成片已被更改，请先检查文件。':job.canRetrySave?'视频已处理完成，请重试保存。':'暂存成片不完整，请从原素材重新导出。';
    media.store.run("UPDATE jobs SET status='save_failed',progress=.98,data=?,error=? WHERE id=?",JSON.stringify(job),message,row.id);
    }catch(error){if(!media.closed){
      let retry=false;try{retry=(await media.publication.recoveryIntent(job.pendingPublication?.directory||job.processingRecovery?.directory,row.id))?.phase==='staging';}catch{}
      job.canRetrySave=retry;
      if(!retry)delete job.resumeOnLaunch;
      media.store.run('UPDATE jobs SET status=?,data=?,error=? WHERE id=?',retry||saving?'save_failed':'failed',JSON.stringify(job),'恢复未完成，暂存文件已保留：'+error.message,row.id);
      media.store.diagnostics?.record('任务恢复',error,{level:'警告'});
    }}
  }
}

export async function recoverInterruptedExports(media, ){
  for(const row of media.store.all("SELECT * FROM jobs WHERE status IN ('interrupted','save_failed') OR (status='failed' AND data LIKE '%processingRecovery%')")){
    if(media.closed)break;
    const job=media.store.jobDetails(row);
    if(job.recoveryInvalid)continue;
    if(job.resumeOnLaunch!==true)continue;
    const stalled=row.status==='save_failed'?'save_failed':'failed';
    if((job.recoveryAttempts||0)>=3){delete job.resumeOnLaunch;media.store.run("UPDATE jobs SET status=?,error='导出已多次异常中断，请检查设备与磁盘后点击继续导出。',data=? WHERE id=?",stalled,JSON.stringify(job),row.id);continue;}
    if(!media.store.session(job.session)){
      delete job.resumeOnLaunch;
      media.store.run("UPDATE jobs SET status=?,error='素材不存在，无法恢复导出。',data=? WHERE id=?",stalled,JSON.stringify(job),row.id);continue;
    }
    if(row.status==='save_failed'){
      try{await media.retrySave(row.id);}catch(error){delete job.resumeOnLaunch;media.store.run("UPDATE jobs SET data=?,error=? WHERE id=?",JSON.stringify(job),error.message,row.id);}continue;
    }
    try{
      await media.checkpoints.forgetMissing(job);
      job.recoveryAttempts=(job.recoveryAttempts||0)+1;
      const occupied=async file=>{try{await fs.access(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}};
      if(job.scope==='full'||!job.output||await occupied(job.output.file)||job.output.danmakuFile&&await occupied(job.output.danmakuFile)){
        await media.releaseReservation(job);
        job.output=await media.reserveOutput(job,media.store.session(job.session),media.store.sources(job.session));
        Object.assign(job.output,{namingVersion:2,sidecars:false});
        if(job.mode!=='clean')job.output.danmakuFile=clipFile(job.output.file,'danmaku');
      }
      if(media.closed)break;
      media.store.run("UPDATE jobs SET status='queued',progress=0,error='',data=?,file=? WHERE id=?",JSON.stringify(job),job.mode==='danmaku'?job.output.danmakuFile:job.output.file,row.id);
    }catch(error){if(media.closed)break;delete job.resumeOnLaunch;media.store.run("UPDATE jobs SET status='failed',error=?,data=? WHERE id=?",error.message,JSON.stringify(job),row.id);}
  }
}

export async function assertRetrySources(media, job,sources){
  const segments=exportSegments(sources, job.ranges, job.scope);
  if(!segments.length)throw new Error('原素材不可用，无法重新导出。');
  for(const {source,from,to,seamEnd} of segments) {
    const direct=media.store.get('SELECT mode FROM source_storage WHERE source=?',source.id)?.mode==='direct';
    const key=media.store.get('SELECT seq FROM keyframes WHERE source=? AND time<=? ORDER BY time DESC LIMIT 1',source.id,from)
      ||media.store.get('SELECT seq FROM keyframes WHERE source=? ORDER BY time LIMIT 1',source.id);
    const through=seamEnd?Math.max(to,seamEnd.audioCut,seamEnd.videoCut):to;
    const chunks=!direct&&key?media.store.all('SELECT path FROM chunks WHERE source=? AND seq>=? AND start<=? ORDER BY seq',source.id,key.seq,through+.1):[];
    const files=chunks.length?chunks.map(chunk=>chunk.path):[source.path];
    for(const file of files)try{await fs.access(file,fs.constants.R_OK);}catch(error){
      if(error.code!=='ENOENT')throw error;
      throw new Error('原素材不可用，无法重新导出。');
    }
  }
}

export async function retryExport(media, id){
  if(media.closed)throw new Error('视频服务已关闭。');
  if(media.store.deletingJobs?.has(id))throw new Error('该任务正在删除，请等待完成。');
  const row=media.store.get('SELECT * FROM jobs WHERE id=?',id);
  if(!row||!['failed','interrupted','save_failed'].includes(row.status)||media.exportOperations.has(id)||media.retrying.has(id)||media.saves.has(id))throw new Error('该任务当前不能重试导出。');
  const job=media.store.jobDetails(row);if(job.recoveryInvalid)throw new Error('任务记录损坏，请重新创建导出。');
  media.assertSessionAvailable(job.session);
  const pending=await media.recoverExportStage(job);
  const stageState=pending&&await media.publication.stagedFiles(job,pending);
  if(stageState==='changed')throw new Error('暂存成片已被更改，已保留文件，请检查后重试。');
  const replaceStage=stageState==='partial'||stageState==='missing';
  const saving=row.status==='save_failed'||!!job.pendingPublication||!!job.publishedFiles?.length;
  const rebuild=!pending&&!saving&&await media.checkpoints.forgetMissing(job);
  // Recheck after async filesystem validation: a second request may already
  // have claimed this job, or a deletion may have removed the material.
  media.assertSessionAvailable(job.session);
  if(media.store.deletingJobs?.has(id))throw new Error('该任务正在删除，请等待完成。');
  if(!['failed','interrupted','save_failed'].includes(media.store.get('SELECT status FROM jobs WHERE id=?',id)?.status))throw new Error('任务已开始恢复，请等待完成。');
  if (media.retrying.has(id)||media.saves.has(id)||media.store.get('SELECT data FROM jobs WHERE id=?',id)?.data!==row.data) throw new Error('任务已开始恢复，请等待完成。');
  if(pending&&!replaceStage){job.pendingPublication=pending;job.canRetrySave=true;media.store.run("UPDATE jobs SET status='save_failed',data=?,error='成片已完成，请重试保存。' WHERE id=?",JSON.stringify(job),id);return {ok:true,status:'save_failed'};}
  if (saving||replaceStage) {
    if (await media.publication.verifyPublished(job)) {
      if (media.store.get('SELECT data FROM jobs WHERE id=?',id)?.data!==row.data || media.retrying.has(id)||media.saves.has(id)) throw new Error('任务已开始恢复，请等待完成。');
      await media.completeSave(job);
      return {ok:true,status:'done'};
    }
    await media.publication.assertRecoveryStorage(job);
    // Replace only the inspected stage. Any other lingering workspace still needs review.
    for (const directory of new Set([job.pendingPublication?.directory,job.processingRecovery?.directory].filter(Boolean))) {
      if(replaceStage&&directory===pending.directory)continue;
      try { await media.publication.checkDirectory(directory); }
      catch(error) { if(error.code==='ENOENT') continue; throw error; }
      throw new Error('暂存目录仍在，已保留其中的文件，请检查后再试。');
    }
    media.assertSessionAvailable(job.session);
    const sources=media.store.sources(job.session);
    await media.assertRetrySources(job,sources);
    const next=await media.reserveOutput(job,media.store.session(job.session),sources);
    const current=media.store.get('SELECT status,data FROM jobs WHERE id=?',id);
    if(media.closed||media.store.deletingJobs?.has(id)||media.retrying.has(id)||media.saves.has(id)||current?.status!==row.status||current.data!==row.data){
      await media.releaseReservation({...job,output:next});
      throw new Error('任务已开始恢复，请等待完成。');
    }
    job.output={...next,namingVersion:2,sidecars:false};
    if(job.mode!=='clean')job.output.danmakuFile=clipFile(job.output.file,'danmaku');
    // Keep the surviving old result until replacement publication commits.
    // This same DB write also excludes it from crash-time stage discovery.
    if(replaceStage)job.replacedStages=[...(job.replacedStages||[]),pending.directory];
    delete job.pendingPublication;
    delete job.processingRecovery;
    delete job.publishedFiles;
    delete job.canRetrySave;
  }
  job.recoveryAttempts=0;job.automaticRetries=0;job.resumeOnLaunch=true;job.resumedExportSteps=0;
  media.store.run("UPDATE jobs SET status='queued',error='',progress=0,data=?,file=? WHERE id=?",JSON.stringify(job),job.mode==='danmaku'?job.output?.danmakuFile||row.file:job.output?.file||row.file,id);
  void media.work();return {ok:true,status:'queued',...(rebuild?{checkpointMissing:true}:{})};
}

export async function retrySaveInternal(media, id,input={}) {
  if(media.closed)throw new Error('视频服务已关闭。');
  if(media.store.deletingJobs?.has(id)||media.retrying.has(id)||media.saves.has(id))throw new Error('这个任务正在处理，请稍候。');
  const row=media.store.get('SELECT * FROM jobs WHERE id=?',id);
  if(!row||row.status!=='save_failed')throw new Error('这个任务没有可以重试保存的视频。');
  const job=JSON.parse(row.data);media.assertSessionAvailable(job.session);
  if(!media.store.session(job.session))throw new Error('素材不存在或已删除。');
  media.retrying.add(id);
  let newReservation;
  try {
    const pending=await media.publication.recoverStage(job);
    if(media.closed)throw new Error('视频服务已关闭。');
    if(!pending) {
      if(await media.publication.verifyPublished(job)) {
        const file=await media.completeSave(job);
        return {...row,status:'done',file,progress:1,data:JSON.stringify(job)};
      }
      throw new Error('已处理的视频不存在或已发生变化，无法重试保存。');
    }
    const stage=await media.publication.stagedFiles(job,pending);
    if(stage==='partial'||stage==='missing'){
      job.canRetrySave=false;
      const message='暂存成片不完整，请从原素材重新导出。';
      media.store.run("UPDATE jobs SET data=?,error=? WHERE id=? AND status='save_failed'",JSON.stringify(job),message,id);
      throw new Error(message);
    }
    if(input.exportDirectory!==undefined) {
      const next=await writableDirectory(input.exportDirectory);
      if(media.closed)throw new Error('视频服务已关闭。');
      const key=value=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
      if(key(next)!==key(job.outputRoot)) {
        job.outputRoot=next;
        job.output=await media.reserveOutput(job,media.store.session(job.session),media.store.sources(job.session));
        newReservation=job.output.reservation;
        Object.assign(job.output,{namingVersion:2,sidecars:false});
        if(['danmaku','dual'].includes(job.mode))job.output.danmakuFile=clipFile(job.output.file,'danmaku');
      }
    }
    media.assertSessionAvailable(job.session);
    if(media.closed)throw new Error('视频服务已关闭。');
    job.pendingPublication=pending;job.canRetrySave=true;
    media.store.run("UPDATE jobs SET status='saving',data=?,error='',progress=.98 WHERE id=?",JSON.stringify(job),id);
    const done=Promise.resolve().then(async()=>{
      try {
        await media.publishEncoded(job,pending.directory);
      }catch(error) {
        media.store.run("UPDATE jobs SET status='save_failed',error=? WHERE id=?",error.message,id);
      }finally {
        media.saves.delete(id);
        await media.releaseReservation(job);
      }
    });
    media.saves.set(id,done);
    return {...row,status:'saving',data:JSON.stringify(job)};
  }catch(error){
    if(newReservation)await media.releaseReservation(job);
    throw error;
  }finally{media.retrying.delete(id);}
}

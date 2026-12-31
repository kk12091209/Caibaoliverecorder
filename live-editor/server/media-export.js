import { beginAssSample } from './dense-ass.js';
import { recordingSeamKey } from './recording-seams.js';
import { sourceExportPlan, exportSegments } from './export-plan.js';
import { validateRanges } from './store.js';
import { directories } from './directories.js';
import { softwareEncoder } from './export-encoding.js';
import { CPU_EXPORT_ROUTE, CPU_CHECKPOINT_SECONDS } from './render-plan.js';
import { restoreLinkmicEvents } from './export-linkmic-snapshot.js';
import { avatarBudgetExceeded } from './linkmic-avatars.js';
import { speedClass } from './export-forecast.js';
import { recordPreparationFallback } from './export-metrics.js';
import { mediaFailure } from './media-retry.js';
import { GIFT_LAYOUT_VERSION } from '../shared/gifts.js';

export function selectedExportPreparation(media, job) {
  const preparation = media.preparation;
  if (!preparation?.enabled || media.isRecording?.() || job.autoPost || job.processingRecovery ||
      job.scope !== 'clips' || job.mode === 'clean' || (job.gifts?.length&&job.giftLayoutVersion!==GIFT_LAYOUT_VERSION)) return null;
  const target = preparation.row(job.session);
  if (target?.scope !== 'selection' || target.paused) return null;
  const edit = media.store.edit(job.session);
  if (edit.revision !== job.revision || !job.ranges.every(part => edit.ranges.some(range =>
    range.selected !== false && range.start <= part.start && range.end >= part.end))) return null;
  // A queued export owns its snapshot, but may only publish new cache files
  // while that material still wants these blocks.
  return () => {
    const current = preparation.row(job.session);
    return preparation.enabled && !preparation.closed && !media.isRecording?.() &&
      current?.scope === 'selection' && current.generation === target.generation && !current.paused;
  };
}

export async function performExportJob(media, job) {
  try {
  if(media.closed)throw new Error('视频服务已关闭。');
  media.assertSessionAvailable(job.session);
  restoreLinkmicEvents(job);
  const handoff=media.preparationHandoffs?.get(job.id);
  if(handoff){
    const signal=media.exportSignal();
    await new Promise((resolve,reject)=>{
      const abort=()=>reject(Object.assign(new Error('导出已取消。'),{code:'EXPORT_CANCELLED'}));
      signal?.addEventListener('abort',abort,{once:true});
      Promise.resolve(handoff.done).then(resolve,reject).finally(()=>signal?.removeEventListener('abort',abort));
      if(signal?.aborted)abort();
    });
    media.assertExportActive();job.preparationHandoff=true;
  }
  await media.store.indexRecordingSeams?.(job.session);
  job.scope??='clips';if(!['clips','full'].includes(job.scope))throw new Error('导出范围无效。');
  job.outputRoot??=directories(media.store).exports;
  if(job.scope==='full') {
    const session=media.store.session(job.session);media.assertFullReady(session,media.store.sources(job.session));
    job.ranges=validateRanges([{start:0,end:session.duration}],session.duration);
  }
  if(!['clean','danmaku','dual'].includes(job.mode))throw new Error('导出版本无效，请重新创建导出任务。');
  const sources=media.store.sources(job.session);
  if(job.scope==='full')job.recordingSeamKey=recordingSeamKey(sources);
  const firstSegment=exportSegments(sources,job.ranges,job.scope)[0];
  if(!firstSegment)throw new Error('选段中没有已录制的画面。');
  const cpuStart=process.platform==='darwin' && media.exportAcceleration!=='software' &&
    job.mode!=='clean' && !job.autoPost && !job.gifts?.length && firstSegment.source.closed===2 &&
    firstSegment.to-firstSegment.from>=10 && job.danmakuStyle?.fps!==30 ? beginAssSample() : undefined;
  const first=firstSegment.source;
  let info,detected;
  // A manual overlay always needs an encoder. On an idle Mac let the
  // existing two foreground slots probe the source and the GPU together.
  // Do not speculate on copy-only jobs or compete with a writer or preview.
  if (process.platform==='darwin' && media.exportAcceleration==='auto' &&
      !media.exportEncoder && !media.encoderProbe && !job.autoPost && !job.processingRecovery &&
      job.mode!=='clean' && first.closed===2 && !media.previews.size && !media.children.size &&
      !media.scheduler?.queue?.length && !media.scheduler?.active?.size && !media.isRecording?.()) {
    const controller=new AbortController();
    const signal=controller.signal;
    const probes=[media.probeSource(first,firstSegment.from,{signal}),media.selectExportEncoder({signal})];
    try { [info,detected]=await Promise.all(probes); }
    catch(error) {
      controller.abort();
      await Promise.allSettled(probes);
      throw error;
    }
  } else info=await media.probeSource(first,firstSegment.from);
  const sourcePlan=await sourceExportPlan(media,job,sources,info);
  const copyClean=sourcePlan.canCopyOriginal;
  const operation=media.exportContext?.getStore();
  if(operation){
    operation.duration=sourcePlan.duration;
    operation.hasAudio=sourcePlan.entries.some(e=>e.info.audioStreams>0);
    if(!copyClean&&job.mode!=='danmaku')operation.copyRestriction=sourcePlan.reason;
    operation.audioRestriction=sourcePlan.audioIssue;
    operation.headerChanges=sourcePlan.entries.reduce((n,e)=>n+(e.changes||0),0);
    if(job.scope==='full'&&!job.processingRecovery&&!job.autoPost&&!media.isRecording?.())
      operation.speedClass=speedClass(info,job.mode,media.exportAcceleration,job.danmakuStyle?.fps??60);
  }
  if(job.scope==='full'&&job.mode!=='danmaku'){
    job.cleanStreamCopy=false;
    job.cleanStreamCopyEligible=copyClean;
    if(!copyClean)job.cleanEncodingReason=sourcePlan.reason;
  }
  const cleanOnly=job.mode==='clean';
  // Older versions may already have finished an entire regular-path source.
  // Finish that existing job without discarding its validated large files.
  const legacyRecovery=job.processingRecovery?.route==='regular-v1'||job.requireRegularExport===true;
  let encoder;
  if(copyClean&&cleanOnly||job.processingRecovery?.route===CPU_EXPORT_ROUTE||legacyRecovery&&job.encoder==='libx264')encoder=softwareEncoder();
  else {
    encoder=detected??await media.selectExportEncoder();
  }
  if(media.closed)throw new Error('视频服务已关闭。');
  const recordEncoder=()=>{job.encoder=encoder.id;job.encoderLabel=encoder.label;media.store.run('UPDATE jobs SET data=? WHERE id=?',JSON.stringify(job),job.id);};
  const fallBackToSoftware=()=>{
    encoder=softwareEncoder();
    media.exportEncoder=Promise.resolve(encoder);
    job.encoderFallback=true;
    recordEncoder();
  };
  recordEncoder();
  // Historical jobs retain their original renderer and snapshot semantics.
  const legacyGifts=job.gifts?.length&&job.giftLayoutVersion!==GIFT_LAYOUT_VERSION;
  const selectedDuration=sourcePlan.segments.reduce((sum,segment)=>sum+segment.to-segment.from,0);
  const finished=media.store.session(job.session)?.status==='finished'&&sources.every(source=>source.closed===2);
  // A mixed set is terminal inside a block (never retry the same concat),
  // but recoverable here after the renderer released its readers and leases.
  // This also handles pre-upgrade failures without matching translated errors.
  const requireRegular=error=>{
    if(error.code!=='PREP_INCOMPATIBLE')return false;
    media.assertExportActive();
    if(media.closed||error.savePending||job.pendingPublication||job.publishedFiles?.length||
      error.name==='AbortError'||error.automaticYield)throw error;
    job.requireRegularExport=true;
    job.preparationFallback=error.message;
    media.persistExportJob?.(job);
    return true;
  };
  const cpuCheckpointed=()=>!job.requireRegularExport&&!legacyGifts&&!legacyRecovery&&!encoder.hardware&&finished&&(selectedDuration>=CPU_CHECKPOINT_SECONDS||job.processingRecovery?.route===CPU_EXPORT_ROUTE);
  const exportCpu=async(plan=sourcePlan)=>{
    job.output??=await media.reserveOutput(job,media.store.session(job.session),sources);
    Object.assign(job.output,{namingVersion:2,sidecars:false});
    const started=performance.now();
    try {return await media.renderer.exportJob(job,encoder,plan,{cpuCheckpoints:true});}
    catch(error) {
      if(!requireRegular(error)&&![avatarBudgetExceeded,'EXPORT_OVERLAY_EXPRESSION','CAMERA_LAYOUT_COMPLEX'].includes(error.code))throw error;
      media.assertExportActive();
      recordPreparationFallback(operation,error,started);
      return media.encodeJob(job,encoder,{first,info,copyClean,sourcePlan:plan});
    }
  };
  const immediateParallel=encoder.hardware&&(selectedDuration>=60||encoder.maxSessions===1&&job.mode==='dual'&&!copyClean);
  const prepareSelected = finished && media.selectedExportPreparation(job);
  const separate=job.mode!=='danmaku'&&(!media.isRecording?.()&&sourcePlan.cleanWindows||
    sourcePlan.separatePicture&&!copyClean||!cleanOnly&&sourcePlan.entries[0]?.preserveAspect&&sourcePlan.entries[0].wholeFromSource);
  const prepared=!legacyGifts&&!legacyRecovery&&finished&&(separate||job.processingRecovery?.route==='prepared-v9'||
    !cleanOnly&&(prepareSelected||immediateParallel||await media.renderCache.hasReady(job.session)||
      (media.renderCache.emptySession&&!await media.renderCache.emptySession(job.session))));
  if(operation&&!prepared&&finished&&!legacyGifts&&!legacyRecovery&&!cleanOnly&&media.renderCache.emptySession)
    operation.emptyInventory=true;
  // Keep existing prepared blocks when available. A cold CPU export gets its
  // regular foreground budget and persists each minute independently instead
  // of silently returning to a whole-source encode after a failed block.
  if(cpuCheckpointed()&&(job.processingRecovery?.route===CPU_EXPORT_ROUTE||!prepared&&!(copyClean&&cleanOnly)))return await exportCpu();
  if(prepared) {
    const started=performance.now();
    try {
      job.output??=await media.reserveOutput(job,media.store.session(job.session),sources);
      Object.assign(job.output,{namingVersion:2,sidecars:false});
      return await media.renderer.exportJob(job,encoder,sourcePlan,{prepareSelected});
    }catch(error) {
      media.assertExportActive();
      // A stalled process says nothing about block compatibility. Keep its
      // verified checkpoints for retry instead of re-encoding both versions.
      if(error.savePending||media.closed||error.name==='AbortError'||error.automaticYield||
         ['MEDIA_STALLED','PREP_CANCELLED','EXPORT_CANCELLED','ABORT_ERR'].includes(error.code)||
         (!requireRegular(error)&&['action','temporary'].includes(mediaFailure(error))))throw error;
      // Missing, changed or incompatible cache is only an optimization miss.
      // A publication failure must keep its finished video and never re-encode.
      recordPreparationFallback(operation,error,started);
      job.preparationFallback=error.message;
      if(encoder.hardware&&error.hardwareEncoderFailure)fallBackToSoftware();
    }
  }
  if(cpuCheckpointed()&&!(copyClean&&cleanOnly))return await exportCpu();
  try { return await media.encodeJob(job,encoder,{first,info,copyClean,sourcePlan,cpuStart}); }
  catch(e) {
    media.assertExportActive();
    if(['action','temporary'].includes(mediaFailure(e)))throw e;
    if(e.originalCopyFailure&&!e.savePending&&!media.closed){
      job.streamCopyFallback=true;job.cleanStreamCopy=false;job.cleanEncodingReason=e.message;
      encoder=await media.selectExportEncoder();recordEncoder();
      const fallbackPlan={...sourcePlan,canCopyOriginal:false,canCopyVideo:false,canCopyStreams:false};
      if(cpuCheckpointed())return await exportCpu(fallbackPlan);
      const withoutCopy={first,info,sourcePlan:fallbackPlan,disableStreamCopy:true};
      try{return await media.encodeJob(job,encoder,withoutCopy);}
      catch(retry){
        if(!encoder.hardware||!retry.hardwareEncoderFailure||retry.savePending)throw retry;
        fallBackToSoftware();
        if(cpuCheckpointed())return await exportCpu(fallbackPlan);
        return await media.encodeJob(job,encoder,withoutCopy);
      }
    }
    if(media.closed||!encoder.hardware||!e.hardwareEncoderFailure)throw e;
    // Rebuild every part with the same software encoder. Mixing partially
    // completed GPU and CPU parts can make the final concatenation unreliable.
    fallBackToSoftware();
    if(cpuCheckpointed()&&!(copyClean&&cleanOnly))return await exportCpu();
    return await media.encodeJob(job,encoder,{first,info,copyClean,sourcePlan});
  }
  } finally {
    await media.releaseReservation(job);
  }
}

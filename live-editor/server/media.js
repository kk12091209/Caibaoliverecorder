import { exportForecast } from './export-forecast.js';
import { stopChild } from './child-stop.js';
import fs from 'node:fs/promises';
import { DanmakuFonts } from './danmaku-font.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sourceStream } from './source-stream.js';
import { connectedClip, clipPreroll } from './export-plan.js';
import { directories, exportScopeDirectory } from './directories.js';
import { outputSpan, reserveClip, reserveFull, clipFile } from './output-names.js';
import { TemporaryWorkspaces } from './temp-workspaces.js';
import { deferOrphanCleanup, temporaryCleanupOptions } from './storage-cleanup.js';
import { runSpareCopy } from './export-overlap.js';
import { ExportPublication } from './export-publication.js';
import { exportMetrics } from './export-metrics.js';
import { recordingPlatform } from './recording-origins.js';
import { stopAutoPostExport } from './publication-cleanup.js';
import { RenderCache } from './render-cache.js';
import { recoveryReceipts } from './cache-integrity.js';
import { RenderPipeline, hashRender } from './render-plan.js';
import { PreviewRequests } from './preview-requests.js';
import { hasLinkmicOverlay } from '../shared/linkmic-labels.js';
import { MediaScheduler } from './media-scheduler.js';
import { IdleRenderPolicy } from './idle-render-policy.js';
import { ExportCheckpoints } from './export-checkpoints.js';
import { retryMedia as retryMediaWork } from './media-retry.js';
import { combinedSignal, spawnTracked, processExportVideo, processInternal, probeInternal, runBatch } from './media-process.js';
import { previewVideoGeometry, previewPicture, previewInternal } from './media-preview.js';
import { presentationClock, assText, encodeConnectedClip, encodeJob } from './encode-job.js';
import { enqueueInternal } from './media-enqueue.js';
import { recoverPendingSaves, recoverInterruptedExports, assertRetrySources, retryExport, retrySaveInternal } from './media-export-recovery.js';
import { liveEncoderMode, startEncoderProbe, selectExportEncoder } from './media-encoder.js';
import { selectedExportPreparation, performExportJob } from './media-export.js';

export { assText };
export { presentationClock };

export class Media {
  exportContext = new AsyncLocalStorage();
  preparationContext = new AsyncLocalStorage();
  preparationShutdown = new AbortController();
  preparationCalls = new Map();
  preparationMetrics = new Map();
  backgroundBatches = new Set();
  foregroundBatches = new Set();
  exportOperations = new Map();
  preparationHandoffs = new Map();
  checkpoints = new ExportCheckpoints(this);
  previewRequests = new PreviewRequests();
  exportSignal(signal) { return combinedSignal(this,signal); }
  assertExportActive() {
    if(this.exportContext?.getStore()?.controller.signal.aborted)throw Object.assign(new Error('导出已取消。'),{code:'EXPORT_CANCELLED'});
  }
  persistExportJob(job){
    if(!this.closed&&typeof job?.id==='string'&&this.store.get('SELECT id FROM jobs WHERE id=?',job.id))
      this.store.run('UPDATE jobs SET data=? WHERE id=?',JSON.stringify(job),job.id);
  }
  retryMedia(work,options={}){
    const operation=this.exportContext?.getStore(),signal=this.exportSignal(options.signal);
    const retries=operation?Math.min(options.retries??2,Math.max(0,6-(operation.job.automaticRetries||0))):options.retries;
    return retryMediaWork(work,{...options,...(retries===undefined?{}:{retries}),signal,allowRetry:()=>!operation||(operation.job.automaticRetries||0)<6,report:event=>{
      if(operation){operation.job.automaticRetries=(operation.job.automaticRetries||0)+1;try{this.persistExportJob(operation.job);}catch{}}
      this.store.diagnostics?.record('媒体自动重试',`临时读写故障 ${event.code}，重试 ${event.attempt}/${event.retries}`,{level:'警告'});
      options.report?.(event);
    }});
  }
  async exportWorkspace(job,details){
    const operation=this.exportContext?.getStore();
    if(operation)operation.route=details.route;
    this.store.exportCheckpoints=this.checkpoints;
    const sources=this.store.sources(job.session);
    const temporary=async()=>{const directory=await this.temporaryDirectory('bili-export-',job.session);return {directory,run:(_key,work)=>this.retryMedia(work),finish:()=>this.temporaryWorkspaces.finish(directory)};};
    if(!this.checkpoints||sources.some(s=>s.closed!==2)||!this.store.get('SELECT id FROM jobs WHERE id=?',job.id)){
      return temporary();
    }
    const inputs=[];
    const readRanges=details.segments.flatMap(segment=>[
      ...clipPreroll(sources,segment.source,segment.from).filter(prior=>prior.to>prior.source.start)
        .map(prior=>({...prior,from:Math.max(prior.source.start,prior.to-.001)})),segment
    ]);
    for(const {source,from,to,seamEnd} of readRanges){
      let fingerprint;
      try{fingerprint=await this.renderer.sourceFingerprint(source,from,to);}
      catch(error){
        if(error.code!=='PREP_SOURCE_STALE')throw error;
        // An unverifiable optimization index must not block a normal export
        // from readable original material. Never reuse an old checkpoint here.
        await this.checkpoints.discard(job);job.checkpointWarning='来源索引无法用于断点复用，本次从原素材重新处理。';this.persistExportJob(job);return temporary();
      }
      inputs.push([source.id,from,to,fingerprint,...(seamEnd?[seamEnd]:[])]);
    }
    const snapshot=[job.mode,job.scope,job.ranges,job.excluded,job.filterLottery,job.font,job.danmakuStyle,job.danmakuPerSecond,job.linkmicEvents,job.highlightStyle,job.highlighted,job.messageEdits];
    if(job.customMessages?.length)snapshot.push(job.customMessages);
    if(job.scope==='clips'&&details.segments.some(({source})=>this.store.setting('metadata:'+source.id)?.bFrames!==0))snapshot.push('presentation-preroll-v1');
    if(Object.hasOwn(job,'recordingStyle'))snapshot.push(job.recordingStyle,job.cameraEvents);
    if(job.gifts?.length)snapshot.push(job.gifts,job.giftIcons);
    if(job.giftLayoutVersion)snapshot.push(job.giftLayoutVersion,job.giftStyle,job.giftCameras);
    const checkpoint=await this.checkpoints.open(job,hashRender([details.route,details.encoder,details.profile,details.comments,inputs,snapshot]));
    job.processingRecovery.route=details.route;
    if(details.profile?.reorderFrames)job.processingRecovery.reorderFrames=details.profile.reorderFrames;
    if(details.profile?.gopFrames)job.processingRecovery.gopFrames=details.profile.gopFrames;
    this.persistExportJob(job);return checkpoint;
  }
  async cancelExport(id) {
    const row=this.store.get('SELECT * FROM jobs WHERE id=?',id);
    if(!row)throw new Error('导出任务不存在。');
    if(['cancelled','canceled'].includes(row.status)){
      stopAutoPostExport(this.store,row,{cancelled:true});
      return {ok:true,status:'cancelled'};
    }
    const operation=this.exportOperations.get(id);
    if(row.status!=='queued'&&(!['running','finalizing','cancelling'].includes(row.status)||!operation)){
      throw new Error(row.status==='saving'?'成片正在保存，完成后可删除。':'该导出任务当前无法取消。');
    }
    this.store.transaction(()=>{
      const status=row.status==='queued'?'cancelled':'cancelling';
      if(!this.store.run("UPDATE jobs SET status=?,error='' WHERE id=? AND status=?",status,id,row.status).changes)throw new Error('导出状态已变化，请重新确认。');
      stopAutoPostExport(this.store,row,{cancelled:true});
    });
    if(row.status==='queued') {
      const handoff=this.preparationHandoffs?.get(id);this.preparationHandoffs?.delete(id);await handoff?.release(id);
      const job=JSON.parse(row.data);await this.checkpoints?.discard(job);this.persistExportJob(job);
      await this.releaseReservation(job);
      return {ok:true,status:'cancelled'};
    }
    operation.controller.abort();
    await operation.done.catch(()=>{});
    this.store.run("UPDATE jobs SET status='cancelled',error='' WHERE id=? AND status='cancelling'",id);
    return {ok:true,status:this.store.get('SELECT status FROM jobs WHERE id=?',id)?.status};
  }
  exportForecast(id){return exportForecast(this,id);}
  exportJob(job) {
    if(this.exportOperations.has(job.id))throw new Error('这个导出任务正在执行。');
    const operation={job,controller:new AbortController(),done:null,started:performance.now(),stages:{}};
    this.exportOperations.set(job.id,operation);
    operation.done=this.exportContext.run(operation,()=>Promise.resolve().then(()=>{this.assertExportActive();return this.performExportJob(job);}))
      .catch(error=>{operation.failed=true;if(operation.yielded)error.automaticYield=true;throw error;})
      .finally(async()=>{
        const handoff=this.preparationHandoffs?.get(job.id);this.preparationHandoffs?.delete(job.id);await handoff?.release(job.id);
        if(operation.controller.signal.aborted&&!operation.yielded&&!this.suspendedJobs?.has(job.id)&&job.processingRecovery)
          await this.checkpoints?.discard(job).catch(()=>{});
        this.exportOperations.delete(job.id);
        // Timing is diagnostic metadata; it must never mask an export failure
        // (including a call rejected before it has a persisted job id).
        try {
          operation.platform=recordingPlatform(this.store,this.store.session?.(job.session));
          operation.emptyLiveReason=this.preparation?.emptyLiveReasons?.get(job.session);
          const {metrics,summary}=exportMetrics(job,operation);
          job.performance=metrics;
          this.store.diagnostics?.record?.('导出性能',summary,{important:true});
          const row=typeof job.id==='string'?this.store.get('SELECT data FROM jobs WHERE id=?',job.id):null;
          if(typeof row?.data==='string'){const saved=JSON.parse(row.data);saved.performance=job.performance;this.store.run('UPDATE jobs SET data=? WHERE id=?',JSON.stringify(saved),job.id);}
        } catch { /* Shutdown or a removed job can make diagnostics unavailable. */ }
      });
    return operation.done;
  }
  constructor(store, { ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', exportAcceleration = process.env.EXPORT_ACCELERATION || 'auto', renderBlockSeconds = 60, renderCacheOptions, idleRenderOptions } = {}) {
    this.store = store;
    store.exportCheckpoints=this.checkpoints;
    this.fonts = new DanmakuFonts(store);
    this.temporaryRoot = path.join(store.root,'temp');
    this.temporaryWorkspaces = new TemporaryWorkspaces(this.temporaryRoot, temporaryCleanupOptions(store));
    this.publication = new ExportPublication(this.temporaryWorkspaces);
    this.ffmpeg = ffmpeg;
    this.ffprobe = ffprobe;
    this.previews = new Map();
    this.enqueues = new Set();
    this.probes = new Set();
    this.saves = new Map();
    this.savePreparations = new Set();
    this.retrying = new Set();
    this.blockedSessions = new Map();
    this.processing = false;
    this.children = new Set();
    this.backgroundChildren = new Set();
    this.exportAcceleration = exportAcceleration;
    this.exportEncoder = null;
    this.closed = false;
    this.idlePolicy=new IdleRenderPolicy(idleRenderOptions);
    this.renderCache=new RenderCache(store.root,{receipts:recoveryReceipts(store),...renderCacheOptions,deferOrphanCleanup:id=>deferOrphanCleanup(store,id)});
    this.renderer=new RenderPipeline(this,assText,{blockSeconds:renderBlockSeconds});
  }
  prepareNext(id,options={}){
    if(this.closed)return Promise.reject(Object.assign(new Error('后台预处理已停止。'),{name:'AbortError'}));
    if(this.preparationCalls.has(id))return this.preparationCalls.get(id);
    const operation={started:performance.now(),stages:{},live:!!options.live,automatic:!!options.automatic,
      onLiveFrames:options.live?options.onLiveFrames:undefined};
    const signal=options.signal?AbortSignal.any([options.signal,this.preparationShutdown.signal]):this.preparationShutdown.signal;
    const task=this.preparationContext.run(operation,()=>Promise.resolve().then(()=>this.renderer.prepareNext(id,{...options,signal})))
      .then(result=>({...result,...(operation.patchCount?{patchCount:operation.patchCount,patchSeconds:operation.patchSeconds}:{}),performance:{elapsedMs:Math.round(performance.now()-operation.started),stages:operation.stages,policy:operation.policy}}))
      .finally(()=>{this.preparationCalls.delete(id);this.preparationMetrics.set(id,{elapsedMs:Math.round(performance.now()-operation.started),stages:operation.stages,policy:operation.policy});while(this.preparationMetrics.size>8)this.preparationMetrics.delete(this.preparationMetrics.keys().next().value);});
    this.preparationCalls.set(id,task);return task;
  }
  withBackgroundBatch(capacity,work) {
    return runBatch(this,this.backgroundBatches,capacity,2,work);
  }
  withForegroundBatch(capacity,work) {
    return runBatch(this,this.foregroundBatches,capacity,4,work);
  }
  invalidatePreparation(id,options){this.renderer.invalidate(id,options);}
  discardPendingPreparation(id){return this.renderCache.dropPending(entry=>!id||entry.spec.sessionId===id);}
  async liveHardwareAvailable(){
    return await this.liveEncoderMode({allowSoftware:false})==='hardware';
  }
  liveEncoderMode(options) {
    return liveEncoderMode(this, options);
  }
  // Preview and audio analysis can run beside preparation. Cleanup still uses
  // the default broad check, so their readers/processes remain protected.
  interactiveChildren = new Set();
  hasForegroundWork({includeInteractive=true}={}){return this.processing||this.enqueues.size>0||(includeInteractive&&this.previews.size>0)||[...this.probes].some(probe=>!probe.background)||this.saves.size>0||this.savePreparations.size>0||[...this.children].some(child=>!this.backgroundChildren.has(child)&&(includeInteractive||!this.interactiveChildren.has(child)));}
  assertSessionAvailable(id) {if(this.closed)throw new Error('视频服务已关闭。');if(this.blockedSessions.has(id)||this.store.deletions?.has(id))throw new Error('素材正在删除，请稍后再试。');if(!this.store.session(id))throw new Error('找不到录像，素材不存在或已删除。');}
  async cancelPreviews(id) {
    this.blockedSessions.set(id,(this.blockedSessions.get(id)||0)+1);
    const queued=this.previewRequests?.cancelSession(id);
    const active=[...this.previews.values()].filter(item=>item.sessionId===id);
    for(const item of [...active,...this.probes].filter(item=>item.sessionId===id))item.controller?.abort();
    await Promise.allSettled([queued,...[...active,...[...this.enqueues,...this.probes].filter(item=>item.sessionId===id)].map(item=>item.done)]);
  }
  allowSession(id) {const count=this.blockedSessions.get(id)||0;if(count>1)this.blockedSessions.set(id,count-1);else this.blockedSessions.delete(id);}
  temporaryDirectory(prefix, sessionId) { return this.temporaryWorkspaces.create(prefix, sessionId); }
  cleanupStaleTemporary() { return this.temporaryWorkspaces.cleanupStale(); }
  spawnTracked(executable,args,options,directory,registerLive) {
    return spawnTracked(this,executable,args,options,directory,registerLive);
  }
  schedulingLane(kind) {
    const operation=this.exportContext?.getStore()||this.preparationContext?.getStore();
    if(kind!=='interactive'&&(operation?.automatic||operation?.job?.autoPost))return 'automatic';
    return kind==='background'&&operation?.live?'live-background':kind;
  }
  scheduled(kind,signal,work,stage=kind) {
    if(this.closed)return Promise.reject(new Error('视频服务已关闭。'));
    this.scheduler??=new MediaScheduler({recording:()=>this.isRecording?.()===true,automaticAllowed:()=>this.canStartAutomaticMedia(),
      backgroundLimit:()=>Math.max(1,...[...(this.backgroundBatches||[])].map(batch=>batch.capacity)),
      automaticLimit:()=>Math.max(1,...[...this.backgroundBatches,...this.foregroundBatches].map(batch=>batch.capacity)),
      foregroundLimit:()=>Math.max(2,...[...(this.foregroundBatches||[])].map(batch=>batch.capacity))});
    const operation=this.exportContext?.getStore()||this.preparationContext?.getStore();
    const tracked=operation&&stage==='render'?async()=>{
      operation.rendering=(operation.rendering||0)+1;
      operation.peak=Math.max(operation.peak||0,operation.rendering);
      try{return await work();}finally{operation.rendering--;}
    }:work;
    return this.scheduler.run(this.schedulingLane(kind),signal,tracked,({waitMs,workMs})=>{
      if(!operation)return;
      const timings=operation.stages[stage]??={count:0,waitMs:0,workMs:0};
      timings.count++;timings.waitMs+=Math.round(waitMs);timings.workMs+=Math.round(workMs);
    });
  }
  process(args, options={}) {
    const signal=combinedSignal(this,options.signal),{background,interactive}=options;
    if(options.spareCopy)return runSpareCopy(this,args,{...options,signal});
    if(interactive)this.spareCopy?.abort();
    return this.scheduled(interactive?'interactive':background?'background':'foreground',signal,
      ()=>{
        options.parallelAss?.checkStart();
        return this.processInternal(args,{...options,signal});
      },options.stage||'media');
  }
  processExportVideo(args,options) {
    return processExportVideo(this,args,options);
  }
  processInternal(args,options) {
    return processInternal(this,args,options);
  }
  async probe(file,{signal,background=false}={}) {
    signal=this.exportSignal(signal);
    return this.scheduled(background?'background':'foreground',signal,()=>this.probeInternal(file,{signal,background}),'probe');
  }
  async probeAudio(file,{signal}={}) {
    signal=this.exportSignal(signal);
    return this.scheduled('foreground',signal,()=>this.probeInternal(file,{signal,kind:'audio'}),'probe');
  }
  async probePackets(file,{signal,background=false}={}) {
    signal=this.exportSignal(signal);
    return this.scheduled(background?'background':'foreground',signal,()=>this.probeInternal(file,{signal,background,kind:'packets'}),'probe');
  }
  probeInternal(file,options) {
    return probeInternal(this,file,options);
  }
  requestSourceMetadata(source) {
    this.passiveProbes ??= new Map();
    if (this.closed || !source || this.preparation?.active?.id === source.session) return;
    const preparation = this.preparation?.row(source.session);
    if (['queued','preparing'].includes(preparation?.status)) return;
    const version = JSON.stringify([source.path, source.start, source.closed, source.header]);
    const previous = this.passiveProbes.get(source.id);
    if (previous?.pending || (previous?.version === version && previous.retryAt > Date.now())) return;
    if (this.passiveProbes.size >= 128 && !previous) {
      const oldest = [...this.passiveProbes].find(([, probe]) => !probe.pending);
      if (!oldest) return;
      this.passiveProbes.delete(oldest[0]);
    }
    // A preview/export may be probing the same source already.
    if ([...this.probes].some(probe => probe.sourceId === source.id)) return;
    const probe = { version, pending: true, retryAt: 0 };
    this.passiveProbes.set(source.id, probe);
    void this.probeSource(source, source.start, { background: true }).then(() => {
      this.passiveProbes.delete(source.id);
    }, error => {
      probe.pending = false;
      probe.retryAt = Date.now() + 30000;
      if (error?.name !== 'AbortError') this.store.diagnostics?.record('素材信息',
        `录像 ${source.session}；来源 ${source.id}；探测未完成，30 秒后可重查`, {level:'警告'});
    });
  }
  async probeSource(source,time=source.start,options={}) {
    const controller=new AbortController();
    options={...options,signal:options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal};
    const operation={sessionId:source.session,sourceId:source.id,controller,background:options.background,done:this.probeSourceInternal(source,time,options)};this.probes.add(operation);
    try{return await operation.done;}finally{this.probes.delete(operation);}
  }
  async probeSourceInternal(source,time,options={}) {
    this.assertSessionAvailable(source.session);
    const cached=this.store.setting('metadata:'+source.id);
    if(!options.fresh&&cached?.metadataVersion>=2&&cached.width>0&&cached.height>0&&Number.isFinite(cached.fps)&&cached.fps>0)return cached;
    const stream=()=>sourceStream(this.store,source.id,time,Math.min(source.start+source.duration,time+5),{signal:options.signal});
    // A growing recording must still be read afresh. Only a byte-identical
    // verified sample may reuse the last live ffprobe result.
    const live=options.live && options.background && options.fresh;
    const last=live && this.liveSample;
    let dir;
    try{
      if(last && last.id===source.id && last.time===time && last.probe===this.ffprobe) {
        const hash=createHash('sha256');
        for await(const bytes of stream())hash.update(bytes);
        options.signal?.throwIfAborted();
        this.assertSessionAvailable(source.session);
        if(last.key===hash.digest('hex'))return {...last.info};
      }
      dir=await this.temporaryDirectory('bili-probe-',source.session);
      const file=path.join(dir,'sample.flv');
      const digest=live ? createHash('sha256') : null;
      const handle=await fs.open(file,'wx');
      try{
        for await(const bytes of stream()){
          digest?.update(bytes);
          await handle.writeFile(bytes);
        }
      }finally{await handle.close();}
      const info=await this.probe(file,options);
      if(digest && !options.signal?.aborted && !this.closed && !this.blockedSessions.has(source.session))
        this.liveSample={id:source.id,time,probe:this.ffprobe,key:digest.digest('hex'),info:{...info}};
      // A historical live range can belong to a different codec epoch. Do not
      // replace the legacy whole-source metadata with a range-specific sample.
      if(!options.fresh&&!this.blockedSessions.has(source.session)&&this.store.session(source.session))this.store.setting('metadata:'+source.id,info);
      return info;
    }catch(e){if(e.code==='ENOENT')throw new Error('内部素材片段缺失，无法读取视频信息。请恢复该素材的内部文件后再导出。');throw e;}
    finally{if(dir)await this.temporaryWorkspaces.finish(dir);}
  }
  async preview(sessionId, start, response, signal, {client,sequence,frame=false}={}) {
    if(client)return this.previewRequests.run(client,sequence,sessionId,signal,activeSignal=>this.previewInternal(sessionId,start,response,activeSignal,frame));
    return this.previewInternal(sessionId,start,response,signal,frame);
  }
  previewVideoGeometry(source,start,end,signal) {
    return previewVideoGeometry(this,source,start,end,signal);
  }
  previewPicture(source,start,signal) {
    return previewPicture(this,source,start,signal);
  }
  previewInternal(sessionId,start,response,signal,frame) {
    return previewInternal(this,sessionId,start,response,signal,frame);
  }
  async enqueue(id, input, options) {
    const operation={sessionId:id,done:this.enqueueInternal(id,input,options)};this.enqueues.add(operation);
    try{return await operation.done;}finally{this.enqueues.delete(operation);}
  }
  enqueueInternal(id, input, options) {
    return enqueueInternal(this, id, input, options);
  }
  assertFullReady(session,sources) {
    if(session?.status!=='finished'||!sources.length||sources.some(source=>source.closed!==2))throw new Error('请等待录制结束、素材整理完成后再导出完整素材。');
  }
  async reserveOutput(job,session,sources) {
    const root=exportScopeDirectory(job.outputRoot||directories(this.store).exports,job.scope);
    const span=outputSpan(session,sources,job.ranges);
    return job.scope==='full'?reserveFull(root,span,this.temporaryRoot):reserveClip(root,span);
  }
  canStartAutomaticMedia(){
    return this.automaticMediaAllowed?.()!==false;
  }
  maintainAutomaticExports(){
    if(this.closed)return;
    const queued=!this.processing&&this.store.get("SELECT 1 FROM jobs WHERE status='queued' LIMIT 1");
    if(!queued&&![...this.exportOperations.values()].some(operation=>operation.job.autoPost))return;
    if(this.canStartAutomaticMedia()){
      if(queued)void this.work();
      return;
    }
    for(const [id,operation] of this.exportOperations){
      if(!operation.job.autoPost||operation.controller.signal.aborted||
        this.store.get('SELECT status FROM jobs WHERE id=?',id)?.status!=='running')continue;
      operation.yielded=true;
      operation.controller.abort();
    }
  }
  async work() {
    if(this.processing) return;
    this.processing=true;
    try {
      // Manual exports keep their normal priority. An automatic export that
      // yields to a recorder keeps its row and any verified render checkpoints.
      let job;
      while(!this.closed&&(job=this.store.get(`SELECT *,CASE WHEN json_valid(data) THEN json_extract(data,'$.autoPost') END AS automatic
        FROM jobs WHERE status='queued' AND (? OR automatic IS NULL)
        ORDER BY automatic IS NOT NULL,created,rowid LIMIT 1`,+this.canStartAutomaticMedia()))) {
        this.store.run("UPDATE jobs SET status='running',progress=.01 WHERE id=?",job.id);
        let details;
        try{details=JSON.parse(job.data);await this.exportJob(details);}
        catch(error){
          const suspended=this.suspendedJobs?.has(job.id),status=this.store.get('SELECT status FROM jobs WHERE id=?',job.id)?.status;
          const yielded=!suspended&&status==='running'&&error.automaticYield===true&&!error.savePending;
          const cancelled=error.code==='EXPORT_CANCELLED'||status==='cancelling';
          if(details){if(suspended)details.resumeOnLaunch=true;else delete details.resumeOnLaunch;}
          this.store.run("UPDATE jobs SET status=?,error=?,data=? WHERE id=?",
            suspended?'interrupted':yielded?'queued':cancelled?'cancelled':error.savePending?'save_failed':'failed',
            suspended||yielded||cancelled?'':error.message,details===undefined?job.data:JSON.stringify(details),job.id);
          if(yielded)break;
        }
      }
    } finally {this.processing=false;}
  }
  async recoverExportStage(job) {
    return await this.publication.recoverStage(job) ?? this.checkpoints.recoverStaging(job);
  }
  recoverPendingSaves() {
    return recoverPendingSaves(this, );
  }
  suspendForExit(){
    const suspended=[];
    this.store.transaction(()=>{
      for(const row of this.store.all("SELECT * FROM jobs WHERE status IN ('queued','running','finalizing','saving','save_failed')")){
        if(row.status==='save_failed'&&!this.retrying.has(row.id))continue;
        const job={...(this.exportOperations.get(row.id)?.job??JSON.parse(row.data)),resumeOnLaunch:true};
        suspended.push(row.id);
        this.store.run("UPDATE jobs SET status='interrupted',error='',data=? WHERE id=?",JSON.stringify(job),row.id);
      }
    });
    this.closed=true;this.suspendedJobs??=new Set();
    for(const id of suspended){this.suspendedJobs.add(id);const operation=this.exportOperations.get(id);if(operation)operation.job.resumeOnLaunch=true;}
    for(const operation of this.exportOperations.values())operation.controller.abort();
    this.close();
  }
  recoverInterruptedExports() {
    return recoverInterruptedExports(this, );
  }
  async retrySave(id,input={}) {
    const operation=this.retrySaveInternal(id,input);this.savePreparations.add(operation);
    try{return await operation;}finally{this.savePreparations.delete(operation);}
  }
  assertRetrySources(job, sources) {
    return assertRetrySources(this, job, sources);
  }
  retryExport(id) {
    return retryExport(this, id);
  }
  retrySaveInternal(id, input) {
    return retrySaveInternal(this, id, input);
  }
  async waitForSaves() {
    while(this.savePreparations.size||this.saves.size)await Promise.allSettled([...this.savePreparations,...this.saves.values()]);
  }
  async releaseReservation(job) {
    const reservation=job.output?.reservation;
    if(reservation&&path.dirname(reservation)===this.temporaryRoot&&path.basename(reservation).startsWith('bili-full-'))await fs.rmdir(reservation).catch(()=>{});
  }
  async publishEncoded(job,directory) {
    const started=performance.now(),operation=this.exportContext?.getStore();
    try {
      const result=await this.publication.publish(job.id,directory,{outputRoot:job.outputRoot,output:job.output});
      job.publishedFiles=result.publishedFiles;
      if(this.suspendedJobs?.has(job.id))job.resumeOnLaunch=true;
      this.store.run('UPDATE jobs SET data=?,file=? WHERE id=?',JSON.stringify(job),result.file,job.id);
      await this.publication.commit(job.id,directory,result.publishedFiles);
      return this.completeSave(job,result.file);
    }catch(error){error.savePending=true;error.directory=directory;throw error;}
    finally {if(operation){const stage=operation.stages.save??={count:0,waitMs:0,workMs:0};stage.count++;stage.workMs+=Math.round(performance.now()-started);}}
  }
  async completeSave(job,file=job.mode==='danmaku'?clipFile(job.output.file,'danmaku'):job.output.file) {
    delete job.pendingPublication;delete job.resumeOnLaunch;delete job.processingRecovery;job.canRetrySave=false;
    this.store.run("UPDATE jobs SET status='done',progress=1,error='',data=?,file=? WHERE id=?",JSON.stringify(job),file,job.id);
    this.preparation?.wake();
    if(job.replacedStages?.length)await this.cleanReplacedStages(job);
    return file;
  }
  async cleanReplacedStages(job){
    const previous=JSON.stringify(job);
    for(const directory of [...job.replacedStages]){
      try{await this.publication.releaseReplacedStage(job,directory);}
      catch(error){
        if(error.code!=='ENOENT'){this.store.diagnostics?.record('旧导出暂存',error,{level:'警告'});continue;}
      }
      job.replacedStages=job.replacedStages.filter(item=>item!==directory);
    }
    if(!job.replacedStages.length)delete job.replacedStages;
    this.store.run("UPDATE jobs SET data=? WHERE id=? AND status='done' AND data=?",JSON.stringify(job),job.id,previous);
  }
  async publishFiles(job,workDir,results) {
    this.assertExportActive();
    const operation=this.exportContext?.getStore();
    if(operation)operation.output={reused:job.reusedVideoSeconds,rendered:job.renderedVideoSeconds??operation.duration};
    await this.temporaryWorkspaces.retain(workDir,job.id);
    job.pendingPublication={directory:workDir,jobId:job.id,state:'staging'};job.canRetrySave=true;
    this.persistExportJob(job);
    this.store.run("UPDATE jobs SET status='saving',progress=.98 WHERE id=?",job.id);
    try{
      job.pendingPublication=await this.retryMedia(()=>this.publication.stage(job,workDir,results));
      this.store.run("UPDATE jobs SET status='saving',progress=.98,data=? WHERE id=?",JSON.stringify(job),job.id);
      return await this.publishEncoded(job,workDir);
    }catch(error){error.savePending=true;error.directory=workDir;throw error;}
  }
  startEncoderProbe(priority, background, ownerSignal) {
    return startEncoderProbe(this, priority, background, ownerSignal);
  }
  selectExportEncoder(options) {
    return selectExportEncoder(this, options);
  }
  selectedExportPreparation(job) {
    return selectedExportPreparation(this, job);
  }
  performExportJob(job) {
    return performExportJob(this, job);
  }
  connectedCleanClip(job,sources,segments,info) {
    const needsClean=job.mode==='clean'||job.mode==='dual';
    const originalCamera=!job.cameraEvents?.length||!job.recordingStyle||job.recordingStyle.cameraPosition==='original';
    return needsClean&&job.scope==='clips'&&originalCamera&&!job.linkmicEvents?.some(hasLinkmicOverlay)&&connectedClip(this.store,sources,segments,info);
  }
  encodeConnectedClip(plan,info,encoder,workDir,file,options) {
    return encodeConnectedClip(this,plan,info,encoder,workDir,file,options);
  }
  encodeJob(job,encoder,prepared) {
    return encodeJob(this,job,encoder,prepared);
  }
  close(){this.closed=true;this.stripReading?.controller.abort();this.preparationShutdown?.abort();this.scheduler?.close();this.previewRequests?.close();for(const active of this.previews.values())active.controller.abort();for(const child of this.children)stopChild(child);
    for(const [id,handoff] of this.preparationHandoffs||[]){void handoff.release(id).catch(()=>{});}this.preparationHandoffs?.clear();}
}

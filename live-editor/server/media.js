import { stopChild } from './child-stop.js';
import { beginAssSample } from './dense-ass.js';
import fs from 'node:fs/promises';
import { DanmakuFonts } from './danmaku-font.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sourceStream } from './source-stream.js';
import { snapshotGifts } from './gift-export.js';
import { recordingSeamKey } from './recording-seams.js';
import { sourceExportPlan, connectedClip, clipPreroll, exportSegments, availableSegments } from './export-plan.js';
import { validateRanges } from './store.js';
import { directories, writableDirectory, exportScopeDirectory } from './directories.js';
import { outputSpan, reserveClip, reserveFull, clipFile } from './output-names.js';
import { detectExportEncoder, softwareEncoder } from './export-encoding.js';
import { TemporaryWorkspaces } from './temp-workspaces.js';
import { deferOrphanCleanup, temporaryCleanupOptions } from './storage-cleanup.js';
import { runSpareCopy } from './export-overlap.js';
import { ExportPublication } from './export-publication.js';
import { exportMetrics } from './export-metrics.js';
import { stopAutoPostExport } from './publication-cleanup.js';
import { RenderCache } from './render-cache.js';
import { RenderPipeline, presentationSegments, CPU_EXPORT_ROUTE, CPU_CHECKPOINT_SECONDS, hashRender } from './render-plan.js';
import { savedDanmakuStyle } from '../shared/danmaku-style.js';
import { savedRecordingStyle } from '../shared/recording-style.js';
import { chatRate } from './chat-rules.js';
import { PreviewRequests } from './preview-requests.js';
import { freezeLinkmicEvents, restoreLinkmicEvents } from './export-linkmic-snapshot.js';
import { avatarBudgetExceeded } from './linkmic-avatars.js';
import { hasLinkmicOverlay } from '../shared/linkmic-labels.js';
import { MediaScheduler } from './media-scheduler.js';
import { IdleRenderPolicy } from './idle-render-policy.js';
import { ExportCheckpoints } from './export-checkpoints.js';
import { retryMedia as retryMediaWork, mediaFailure } from './media-retry.js';
import { savedAppearance } from './gift-appearance.js';
import { prepareSuperChats } from './super-chat-history.js';
import { GIFT_LAYOUT_VERSION, savedGiftStyle } from '../shared/gifts.js';
import { savedHighlightStyle } from '../shared/highlight-style.js';
import { combinedSignal, spawnTracked, processExportVideo, processInternal, probeInternal, runBatch } from './media-process.js';
import { previewVideoGeometry, previewPicture, previewInternal } from './media-preview.js';
import { presentationClock, assText, encodeConnectedClip, encodeJob } from './encode-job.js';

export { assText };
export { presentationClock };

function checkExportRevision(expected,current){
  if(expected===undefined)return; // Automatic exports and older clients have no confirmation snapshot.
  if(!Number.isSafeInteger(expected)||expected<0)throw new Error('剪辑版本无效。');
  if(expected!==current)throw Object.assign(new Error('剪辑已更改，请核对最新内容后重新导出。'),{status:409});
}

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
    this.renderCache=new RenderCache(store.root,{...renderCacheOptions,deferOrphanCleanup:id=>deferOrphanCleanup(store,id)});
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
  async liveEncoderMode({allowSoftware=true}={}){
    if(this.closed||(!allowSoftware&&this.exportAcceleration==='software'))return null;
    // Use the same bounded low-priority lane and the export encoder actually
    // selected on this device. A failed GPU probe alone never grants CPU work.
    const operation={started:performance.now(),stages:{},live:true};
    try {
      return await this.preparationContext.run(operation,async()=>{
        const shutdown=this.preparationShutdown.signal;
        const encoder=await this.renderer.encoder({background:true,signal:shutdown});
        if(this.closed)return null;
        if(encoder.hardware===true&&['h264_videotoolbox','h264_nvenc','h264_qsv','h264_amf'].includes(encoder.id))return 'hardware';
        if(!allowSoftware||encoder.hardware!==false||encoder.id!=='libx264'||this.idlePolicy.threads>2)return null;
        const signal=AbortSignal.any([shutdown,AbortSignal.timeout(3000)]);
        await this.process(['-readrate','1','-f','lavfi','-i','color=c=black:size=160x90:rate=30',
          '-frames:v','2','-an','-c:v','libx264','-threads','1','-f','null','-'],{background:true,signal});
        return signal.aborted||this.closed?null:'software';
      });
    }catch{return null;}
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
  async enqueueInternal(id, input, {autoPost,overlapUpload=false} = {}) {
    this.assertSessionAvailable(id);
    const session=this.store.session(id); if(!session) throw new Error('找不到录像。');
    const appearance=savedAppearance(this.store);
    const scope=input.scope??'clips';if(!['clips','full'].includes(scope))throw new Error('请选择有效的导出范围。');
    await this.store.indexRecordingSeams?.(id);
    const sources=this.store.sources(id);if(scope==='full')this.assertFullReady(session,sources);
    const edit=this.store.edit(id);
    const expectedRevision=input.mode==='clean'?undefined:input.expectedRevision;
    checkExportRevision(expectedRevision,edit.revision);
    const requested=scope==='full'?[{start:0,end:session.duration}]:input.ranges??edit.ranges;
    if(!Array.isArray(requested)||requested.some(r=>!r||typeof r!=='object'))throw new Error('请选择有效的导出选段。');
    const ranges=validateRanges(requested.filter(r=>r.selected!==false),session.duration);
    if(['includeDanmaku','burn','danmakuFps'].some(key=>key in input))throw new Error('不支持的导出选项，请使用纯净版、弹幕版或双文件模式。');
    const mode=input.mode??'dual';if(!['clean','danmaku','dual'].includes(mode))throw new Error('请选择纯净版、弹幕版或双文件版本。');
    if('giftsEnabled' in input&&typeof input.giftsEnabled!=='boolean')throw new Error('请选择是否在弹幕版显示礼物。');
    if('superChatEnabled' in input&&typeof input.superChatEnabled!=='boolean')throw new Error('请选择是否显示醒目留言。');
    const giftStyle=savedGiftStyle(this.store),giftsEnabled=mode!=='clean'&&(input.giftsEnabled??giftStyle.export);
    const superChatEnabled=mode!=='clean'&&(input.superChatEnabled??giftStyle.scExport);
    if (superChatEnabled) await prepareSuperChats(this.store,id);
    await this.store.linkmic?.ensure(id);
    // Reserve the entire selection before publishing any task. A failed batch
    // must not leave an invisible subset exporting in the background.
    const batchId=randomUUID(),jobs=(scope==='full'?[ranges]:ranges.map(range=>[range])).map((part,index)=>({id:randomUUID(),session:id,ranges:part,excluded:[...edit.excluded],highlighted:[...(edit.highlighted||[])],highlightStyle:savedHighlightStyle(this.store),messageEdits:edit.messageEdits||{},...(mode!=='clean'&&edit.customMessages?.length?{customMessages:edit.customMessages}:{}),filterLottery:edit.filterLottery!==false,revision:edit.revision,font:this.fonts.selected(),danmakuStyle:savedDanmakuStyle(this.store),danmakuPerSecond:chatRate(this.store),mode,scope,batchId,clipIndex:index+1,clipCount:scope==='full'?1:ranges.length}));
    for(const job of jobs) {
      if(autoPost)job.autoPost=autoPost;
      if(job.highlighted?.length||job.customMessages?.length||Object.keys(job.messageEdits).length)job.localCommentPlacement=1;
      // Saved wall-clock positions in an overlapping tail can select pictures
      // from the next file. Freeze each clip's overlays on those pictures.
      const segments=job.ranges.flatMap(range=>availableSegments(sources,range));
      const pictures=presentationSegments(segments);
      const eventsFor=(read)=>job.scope==='full'
        ? (read(0,session.duration)||[]).filter(event=>event.time<session.duration&&event.end>0)
        : pictures.flatMap(({source,from,to})=>(read(from,to)||[])
          .filter(event=>event.source===source.id&&event.time<to&&event.end>from)).sort((a,b)=>a.time-b.time);
      freezeLinkmicEvents(job,eventsFor((from,to)=>this.store.linkmic?.events(id,from,to))
        .filter(hasLinkmicOverlay));
      job.recordingStyle=savedRecordingStyle(this.store);
      const readCameras=(from,to)=>this.store.linkmic?.cameraEvents?.(id,from,to);
      job.cameraEvents=eventsFor(readCameras);
      if(giftsEnabled||superChatEnabled)await snapshotGifts(this.store,job,sources,segments,
        {...giftStyle,export:giftsEnabled,scExport:superChatEnabled},appearance);
    }
    try {
      const handoff=this.preparation?.yieldForExport?await this.preparation.yieldForExport(id,jobs):await this.preparation?.yieldForForeground();
      if(handoff)for(const job of jobs)this.preparationHandoffs.set(job.id,handoff);
      const outputRoot=await writableDirectory(input.exportDirectory??directories(this.store).exports);
      for(const job of jobs){
        job.outputRoot=outputRoot;
        this.assertSessionAvailable(id);
        job.output=await this.reserveOutput(job,session,sources);
        Object.assign(job.output,{namingVersion:2,sidecars:false});
        if(mode!=='clean')job.output.danmakuFile=clipFile(job.output.file,'danmaku');
      }
      // Only an explicitly authorized automatic pair may expose a finished
      // P2 before P1. Both rows and snapshots are inserted in one transaction.
      // Retain the normal dual route when a clean remux is not possible.
      if(overlapUpload&&autoPost===id&&scope==='full'&&mode==='dual'&&session.duration>=60&&!handoff){
        const main=jobs[0];
        const plan=await sourceExportPlan(this,main,sources);
        if(plan.canCopyOriginal){
          const clean={...main,id:randomUUID(),mode:'clean',pairedDanmakuId:main.id,output:{...main.output}};
          delete clean.output.danmakuFile;
          delete clean.output.reservation; // Owned by the main job through the second save.
          for(const key of ['gifts','giftStyle','giftLayoutVersion','giftIcons','giftCameras'])delete clean[key];
          main.mode='danmaku';
          main.pairedCleanId=clean.id;
          jobs.unshift(clean);
        }
      }
      this.assertSessionAvailable(id);
      if(!this.store.session(id))throw new Error('素材不存在，无法导出。');
      const created=new Date().toISOString();
      this.store.transaction(()=>{
        // Art preparation and output reservations can yield to another edit.
        // Reject the entire batch before the first insert, releasing reservations below.
        if(expectedRevision!==undefined)checkExportRevision(expectedRevision,this.store.get('SELECT revision FROM edits WHERE session=?',id)?.revision??0);
        for(const job of jobs)this.store.run('INSERT INTO jobs(id,session,created,status,data,file,mode) VALUES(?,?,?,?,?,?,?)',job.id,id,created,'queued',JSON.stringify(job),job.mode==='danmaku'?clipFile(job.output.file,'danmaku'):job.output.file,job.mode);
      });
      void this.work();
      return jobs.at(-1).pairedCleanId?jobs.at(-1):jobs.length===1?jobs[0]:{jobs};
    }catch(error){
      for(const job of jobs){
        const handoff=this.preparationHandoffs?.get(job.id);this.preparationHandoffs?.delete(job.id);await handoff?.release(job.id);
        if(job.output?.reservation)await fs.rmdir(job.output.reservation).catch(()=>{});
        else if(job.scope==='clips'&&job.output?.dir)await fs.rmdir(job.output.dir).catch(()=>{});
      }
      throw error;
    }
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
  async recoverPendingSaves() {
    for(const row of this.store.all("SELECT id,status,data FROM jobs WHERE status IN ('failed','saving','save_failed','finalizing','running','interrupted') OR (status='done' AND data LIKE '%replacedStages%')")) {
      if(this.closed)break;
      const job=this.store.jobDetails(row);if(job.recoveryInvalid)continue;
      if(row.status==='done'){
        if(job.replacedStages?.length&&await this.publication.verifyPublished(job))await this.cleanReplacedStages(job);
        continue;
      }
      const saving=row.status==='saving'||row.status==='save_failed'||!!job.pendingPublication||!!job.publishedFiles?.length;
      try {
      const pending=await this.recoverExportStage(job);
      if(this.closed)break;
      if(!pending) {
        if(await this.publication.verifyPublished(job)){
          if(!this.closed)await this.completeSave(job);
        }else if(saving){
          // No verified receipt: retain any surviving output and stop reporting a live writer.
          delete job.resumeOnLaunch;
          job.canRetrySave=false;
          this.store.run("UPDATE jobs SET status='save_failed',data=?,error=? WHERE id=?",JSON.stringify(job),
            '保存中断，无法核实成片。请检查暂存文件和导出目录。',row.id);
        }else if(row.status==='finalizing'){
          // The muxer was interrupted before publication. Resume only the
          // original checkpointed job, otherwise leave a manual retry.
          const resume=job.resumeOnLaunch===true&&job.processingRecovery?.version===1;
          this.store.run('UPDATE jobs SET status=?,error=? WHERE id=?',resume?'interrupted':'failed',
            '上次导出在合并时中断，可继续导出。',row.id);
        }
        continue;
      }
      const stage=await this.publication.stagedFiles(job,pending);
      job.pendingPublication=pending;job.canRetrySave=stage==='complete'||stage==='publishing';
      if(!job.canRetrySave)delete job.resumeOnLaunch;
      const message=stage==='changed'?'暂存成片已被更改，请先检查文件。':job.canRetrySave?'视频已处理完成，请重试保存。':'暂存成片不完整，请从原素材重新导出。';
      this.store.run("UPDATE jobs SET status='save_failed',progress=.98,data=?,error=? WHERE id=?",JSON.stringify(job),message,row.id);
      }catch(error){if(!this.closed){
        let retry=false;try{retry=(await this.publication.recoveryIntent(job.pendingPublication?.directory||job.processingRecovery?.directory,row.id))?.phase==='staging';}catch{}
        job.canRetrySave=retry;
        if(!retry)delete job.resumeOnLaunch;
        this.store.run('UPDATE jobs SET status=?,data=?,error=? WHERE id=?',retry||saving?'save_failed':'failed',JSON.stringify(job),'恢复未完成，暂存文件已保留：'+error.message,row.id);
        this.store.diagnostics?.record('任务恢复',error,{level:'警告'});
      }}
    }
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
  async recoverInterruptedExports(){
    for(const row of this.store.all("SELECT * FROM jobs WHERE status IN ('interrupted','save_failed') OR (status='failed' AND data LIKE '%processingRecovery%')")){
      if(this.closed)break;
      const job=this.store.jobDetails(row);
      if(job.recoveryInvalid)continue;
      if(job.resumeOnLaunch!==true)continue;
      const stalled=row.status==='save_failed'?'save_failed':'failed';
      if((job.recoveryAttempts||0)>=3){delete job.resumeOnLaunch;this.store.run("UPDATE jobs SET status=?,error='导出已多次异常中断，请检查设备与磁盘后点击继续导出。',data=? WHERE id=?",stalled,JSON.stringify(job),row.id);continue;}
      if(!this.store.session(job.session)){
        delete job.resumeOnLaunch;
        this.store.run("UPDATE jobs SET status=?,error='素材不存在，无法恢复导出。',data=? WHERE id=?",stalled,JSON.stringify(job),row.id);continue;
      }
      if(row.status==='save_failed'){
        try{await this.retrySave(row.id);}catch(error){delete job.resumeOnLaunch;this.store.run("UPDATE jobs SET data=?,error=? WHERE id=?",JSON.stringify(job),error.message,row.id);}continue;
      }
      try{
        await this.checkpoints.forgetMissing(job);
        job.recoveryAttempts=(job.recoveryAttempts||0)+1;
        const occupied=async file=>{try{await fs.access(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}};
        if(job.scope==='full'||!job.output||await occupied(job.output.file)||job.output.danmakuFile&&await occupied(job.output.danmakuFile)){
          await this.releaseReservation(job);
          job.output=await this.reserveOutput(job,this.store.session(job.session),this.store.sources(job.session));
          Object.assign(job.output,{namingVersion:2,sidecars:false});
          if(job.mode!=='clean')job.output.danmakuFile=clipFile(job.output.file,'danmaku');
        }
        if(this.closed)break;
        this.store.run("UPDATE jobs SET status='queued',progress=0,error='',data=?,file=? WHERE id=?",JSON.stringify(job),job.mode==='danmaku'?job.output.danmakuFile:job.output.file,row.id);
      }catch(error){if(this.closed)break;delete job.resumeOnLaunch;this.store.run("UPDATE jobs SET status='failed',error=?,data=? WHERE id=?",error.message,JSON.stringify(job),row.id);}
    }
  }
  async retrySave(id,input={}) {
    const operation=this.retrySaveInternal(id,input);this.savePreparations.add(operation);
    try{return await operation;}finally{this.savePreparations.delete(operation);}
  }
  async assertRetrySources(job,sources){
    const segments=exportSegments(sources, job.ranges, job.scope);
    if(!segments.length)throw new Error('原素材不可用，无法重新导出。');
    for(const {source,from,to,seamEnd} of segments) {
      const direct=this.store.get('SELECT mode FROM source_storage WHERE source=?',source.id)?.mode==='direct';
      const key=this.store.get('SELECT seq FROM keyframes WHERE source=? AND time<=? ORDER BY time DESC LIMIT 1',source.id,from)
        ||this.store.get('SELECT seq FROM keyframes WHERE source=? ORDER BY time LIMIT 1',source.id);
      const through=seamEnd?Math.max(to,seamEnd.audioCut,seamEnd.videoCut):to;
      const chunks=!direct&&key?this.store.all('SELECT path FROM chunks WHERE source=? AND seq>=? AND start<=? ORDER BY seq',source.id,key.seq,through+.1):[];
      const files=chunks.length?chunks.map(chunk=>chunk.path):[source.path];
      for(const file of files)try{await fs.access(file,fs.constants.R_OK);}catch(error){
        if(error.code!=='ENOENT')throw error;
        throw new Error('原素材不可用，无法重新导出。');
      }
    }
  }
  async retryExport(id){
    if(this.closed)throw new Error('视频服务已关闭。');
    if(this.store.deletingJobs?.has(id))throw new Error('该任务正在删除，请等待完成。');
    const row=this.store.get('SELECT * FROM jobs WHERE id=?',id);
    if(!row||!['failed','interrupted','save_failed'].includes(row.status)||this.exportOperations.has(id)||this.retrying.has(id)||this.saves.has(id))throw new Error('该任务当前不能重试导出。');
    const job=this.store.jobDetails(row);if(job.recoveryInvalid)throw new Error('任务记录损坏，请重新创建导出。');
    this.assertSessionAvailable(job.session);
    const pending=await this.recoverExportStage(job);
    const stageState=pending&&await this.publication.stagedFiles(job,pending);
    if(stageState==='changed')throw new Error('暂存成片已被更改，已保留文件，请检查后重试。');
    const replaceStage=stageState==='partial'||stageState==='missing';
    const saving=row.status==='save_failed'||!!job.pendingPublication||!!job.publishedFiles?.length;
    const rebuild=!pending&&!saving&&await this.checkpoints.forgetMissing(job);
    // Recheck after async filesystem validation: a second request may already
    // have claimed this job, or a deletion may have removed the material.
    this.assertSessionAvailable(job.session);
    if(this.store.deletingJobs?.has(id))throw new Error('该任务正在删除，请等待完成。');
    if(!['failed','interrupted','save_failed'].includes(this.store.get('SELECT status FROM jobs WHERE id=?',id)?.status))throw new Error('任务已开始恢复，请等待完成。');
    if (this.retrying.has(id)||this.saves.has(id)||this.store.get('SELECT data FROM jobs WHERE id=?',id)?.data!==row.data) throw new Error('任务已开始恢复，请等待完成。');
    if(pending&&!replaceStage){job.pendingPublication=pending;job.canRetrySave=true;this.store.run("UPDATE jobs SET status='save_failed',data=?,error='成片已完成，请重试保存。' WHERE id=?",JSON.stringify(job),id);return {ok:true,status:'save_failed'};}
    if (saving||replaceStage) {
      if (await this.publication.verifyPublished(job)) {
        if (this.store.get('SELECT data FROM jobs WHERE id=?',id)?.data!==row.data || this.retrying.has(id)||this.saves.has(id)) throw new Error('任务已开始恢复，请等待完成。');
        await this.completeSave(job);
        return {ok:true,status:'done'};
      }
      await this.publication.assertRecoveryStorage(job);
      // Replace only the inspected stage. Any other lingering workspace still needs review.
      for (const directory of new Set([job.pendingPublication?.directory,job.processingRecovery?.directory].filter(Boolean))) {
        if(replaceStage&&directory===pending.directory)continue;
        try { await this.publication.checkDirectory(directory); }
        catch(error) { if(error.code==='ENOENT') continue; throw error; }
        throw new Error('暂存目录仍在，已保留其中的文件，请检查后再试。');
      }
      this.assertSessionAvailable(job.session);
      const sources=this.store.sources(job.session);
      await this.assertRetrySources(job,sources);
      const next=await this.reserveOutput(job,this.store.session(job.session),sources);
      const current=this.store.get('SELECT status,data FROM jobs WHERE id=?',id);
      if(this.closed||this.store.deletingJobs?.has(id)||this.retrying.has(id)||this.saves.has(id)||current?.status!==row.status||current.data!==row.data){
        await this.releaseReservation({...job,output:next});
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
    this.store.run("UPDATE jobs SET status='queued',error='',progress=0,data=?,file=? WHERE id=?",JSON.stringify(job),job.mode==='danmaku'?job.output?.danmakuFile||row.file:job.output?.file||row.file,id);
    void this.work();return {ok:true,status:'queued',...(rebuild?{checkpointMissing:true}:{})};
  }
  async retrySaveInternal(id,input={}) {
    if(this.closed)throw new Error('视频服务已关闭。');
    if(this.store.deletingJobs?.has(id)||this.retrying.has(id)||this.saves.has(id))throw new Error('这个任务正在处理，请稍候。');
    const row=this.store.get('SELECT * FROM jobs WHERE id=?',id);
    if(!row||row.status!=='save_failed')throw new Error('这个任务没有可以重试保存的视频。');
    const job=JSON.parse(row.data);this.assertSessionAvailable(job.session);
    if(!this.store.session(job.session))throw new Error('素材不存在或已删除。');
    this.retrying.add(id);
    let newReservation;
    try {
      const pending=await this.publication.recoverStage(job);
      if(this.closed)throw new Error('视频服务已关闭。');
      if(!pending) {
        if(await this.publication.verifyPublished(job)) {
          const file=await this.completeSave(job);
          return {...row,status:'done',file,progress:1,data:JSON.stringify(job)};
        }
        throw new Error('已处理的视频不存在或已发生变化，无法重试保存。');
      }
      const stage=await this.publication.stagedFiles(job,pending);
      if(stage==='partial'||stage==='missing'){
        job.canRetrySave=false;
        const message='暂存成片不完整，请从原素材重新导出。';
        this.store.run("UPDATE jobs SET data=?,error=? WHERE id=? AND status='save_failed'",JSON.stringify(job),message,id);
        throw new Error(message);
      }
      if(input.exportDirectory!==undefined) {
        const next=await writableDirectory(input.exportDirectory);
        if(this.closed)throw new Error('视频服务已关闭。');
        const key=value=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
        if(key(next)!==key(job.outputRoot)) {
          job.outputRoot=next;
          job.output=await this.reserveOutput(job,this.store.session(job.session),this.store.sources(job.session));
          newReservation=job.output.reservation;
          Object.assign(job.output,{namingVersion:2,sidecars:false});
          if(['danmaku','dual'].includes(job.mode))job.output.danmakuFile=clipFile(job.output.file,'danmaku');
        }
      }
      this.assertSessionAvailable(job.session);
      if(this.closed)throw new Error('视频服务已关闭。');
      job.pendingPublication=pending;job.canRetrySave=true;
      this.store.run("UPDATE jobs SET status='saving',data=?,error='',progress=.98 WHERE id=?",JSON.stringify(job),id);
      const done=Promise.resolve().then(async()=>{
        try {
          await this.publishEncoded(job,pending.directory);
        }catch(error) {
          this.store.run("UPDATE jobs SET status='save_failed',error=? WHERE id=?",error.message,id);
        }finally {
          this.saves.delete(id);
          await this.releaseReservation(job);
        }
      });
      this.saves.set(id,done);
      return {...row,status:'saving',data:JSON.stringify(job)};
    }catch(error){
      if(newReservation)await this.releaseReservation(job);
      throw error;
    }finally{this.retrying.delete(id);}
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
  startEncoderProbe(priority,background,ownerSignal) {
    const controller=new AbortController();
    const signal=ownerSignal?AbortSignal.any([ownerSignal,controller.signal]):controller.signal;
    const probe=this.encoderProbe={priority,controller,started:false};
    // Start the per-device timeout only after admission. A queue drain may run
    // in another export's async context, so keep the probe owner's cancellation.
    const run=AsyncLocalStorage.bind(()=>{
      probe.started=true;
      return detectExportEncoder((args,options)=>this.processInternal(args,{...options,background}),{signal,allowSingle:process.platform==='win32'||process.platform==='darwin'});
    });
    probe.done=this.scheduled(background?'background':'foreground',signal,run,'media').then(encoder=>{
      if(!signal.aborted&&!this.closed&&this.encoderProbe===probe)this.exportEncoder??=Promise.resolve(encoder);
    }).catch(error=>{
      if(!signal.aborted)throw error;
    }).finally(()=>{
      if(this.encoderProbe===probe)this.encoderProbe=null;
    });
    return probe.done;
  }
  async selectExportEncoder({background=false,signal}={}) {
    signal=this.exportSignal(signal);
    const lane=this.schedulingLane(background?'background':'foreground');
    const priority=['background','live-background','automatic','foreground'].indexOf(lane);
    for(;;){
      this.assertExportActive();
      signal?.throwIfAborted();
      if(this.closed)throw new Error('视频服务已关闭。');
      if(this.exportAcceleration==='software')this.exportEncoder??=Promise.resolve(softwareEncoder());
      if(this.exportEncoder)return this.exportEncoder;
      const probe=this.encoderProbe;
      if(!probe||(!probe.started&&priority>probe.priority)){
        // A recording can hold the ordinary background lane indefinitely.
        // Move queued detection to the caller's lane, but share a running probe.
        probe?.controller.abort();
        await this.startEncoderProbe(priority,background,signal);
      }else if(signal){
        // A waiter may leave without stopping somebody else's FFmpeg process.
        const cancelled=Promise.withResolvers();
        signal.addEventListener('abort',cancelled.resolve,{once:true});
        try{await Promise.race([probe.done,cancelled.promise]);}
        finally{signal.removeEventListener('abort',cancelled.resolve);}
      }else await probe.done;
      // If the owner was interrupted, the next live caller retries the probe.
    }
  }
  selectedExportPreparation(job) {
    const preparation = this.preparation;
    if (!preparation?.enabled || this.isRecording?.() || job.autoPost || job.processingRecovery ||
        job.scope !== 'clips' || job.mode === 'clean' || (job.gifts?.length&&job.giftLayoutVersion!==GIFT_LAYOUT_VERSION)) return null;
    const target = preparation.row(job.session);
    if (target?.scope !== 'selection' || target.paused) return null;
    const edit = this.store.edit(job.session);
    if (edit.revision !== job.revision || !job.ranges.every(part => edit.ranges.some(range =>
      range.selected !== false && range.start <= part.start && range.end >= part.end))) return null;
    // A queued export owns its snapshot, but may only publish new cache files
    // while that material still wants these blocks.
    return () => {
      const current = preparation.row(job.session);
      return preparation.enabled && !preparation.closed && !this.isRecording?.() &&
        current?.scope === 'selection' && current.generation === target.generation && !current.paused;
    };
  }
  async performExportJob(job) {
    try {
    if(this.closed)throw new Error('视频服务已关闭。');
    this.assertSessionAvailable(job.session);
    restoreLinkmicEvents(job);
    const handoff=this.preparationHandoffs?.get(job.id);
    if(handoff){
      const signal=this.exportSignal();
      await new Promise((resolve,reject)=>{
        const abort=()=>reject(Object.assign(new Error('导出已取消。'),{code:'EXPORT_CANCELLED'}));
        signal?.addEventListener('abort',abort,{once:true});
        Promise.resolve(handoff.done).then(resolve,reject).finally(()=>signal?.removeEventListener('abort',abort));
        if(signal?.aborted)abort();
      });
      this.assertExportActive();job.preparationHandoff=true;
    }
    await this.store.indexRecordingSeams?.(job.session);
    job.scope??='clips';if(!['clips','full'].includes(job.scope))throw new Error('导出范围无效。');
    job.outputRoot??=directories(this.store).exports;
    if(job.scope==='full') {
      const session=this.store.session(job.session);this.assertFullReady(session,this.store.sources(job.session));
      job.ranges=validateRanges([{start:0,end:session.duration}],session.duration);
    }
    if(!['clean','danmaku','dual'].includes(job.mode))throw new Error('导出版本无效，请重新创建导出任务。');
    const sources=this.store.sources(job.session);
    if(job.scope==='full')job.recordingSeamKey=recordingSeamKey(sources);
    const firstSegment=exportSegments(sources,job.ranges,job.scope)[0];
    if(!firstSegment)throw new Error('选段中没有已录制的画面。');
    const cpuStart=process.platform==='darwin' && this.exportAcceleration!=='software' &&
      job.mode!=='clean' && !job.autoPost && !job.gifts?.length && firstSegment.source.closed===2 &&
      firstSegment.to-firstSegment.from>=10 && job.danmakuStyle?.fps!==30 ? beginAssSample() : undefined;
    const first=firstSegment.source;
    let info,detected;
    // A manual overlay always needs an encoder. On an idle Mac let the
    // existing two foreground slots probe the source and the GPU together.
    // Do not speculate on copy-only jobs or compete with a writer or preview.
    if (process.platform==='darwin' && this.exportAcceleration==='auto' &&
        !this.exportEncoder && !this.encoderProbe && !job.autoPost && !job.processingRecovery &&
        job.mode!=='clean' && first.closed===2 && !this.previews.size && !this.children.size &&
        !this.scheduler?.queue?.length && !this.scheduler?.active?.size && !this.isRecording?.()) {
      const controller=new AbortController();
      const signal=controller.signal;
      const probes=[this.probeSource(first,firstSegment.from,{signal}),this.selectExportEncoder({signal})];
      try { [info,detected]=await Promise.all(probes); }
      catch(error) {
        controller.abort();
        await Promise.allSettled(probes);
        throw error;
      }
    } else info=await this.probeSource(first,firstSegment.from);
    const sourcePlan=await sourceExportPlan(this,job,sources,info);
    const copyClean=sourcePlan.canCopyOriginal;
    const operation=this.exportContext?.getStore();
    if(operation){operation.duration=sourcePlan.duration;operation.hasAudio=sourcePlan.entries.some(e=>e.info.audioStreams>0);}
    if(job.scope==='full'&&job.mode!=='danmaku'){
      job.cleanStreamCopy=false;
      job.cleanStreamCopyEligible=copyClean;
      if(!copyClean)job.cleanEncodingReason=sourcePlan.reason;
    }
    const cleanOnly=job.mode==='clean';
    // Older versions may already have finished an entire regular-path source.
    // Finish that existing job without discarding its validated large files.
    const legacyRecovery=job.processingRecovery?.route==='regular-v1';
    let encoder;
    if(copyClean&&cleanOnly||job.processingRecovery?.route===CPU_EXPORT_ROUTE||legacyRecovery&&job.encoder==='libx264')encoder=softwareEncoder();
    else {
      encoder=detected??await this.selectExportEncoder();
    }
    if(this.closed)throw new Error('视频服务已关闭。');
    const recordEncoder=()=>{job.encoder=encoder.id;job.encoderLabel=encoder.label;this.store.run('UPDATE jobs SET data=? WHERE id=?',JSON.stringify(job),job.id);};
    recordEncoder();
    let file;
    // Historical jobs retain their original renderer and snapshot semantics.
    const legacyGifts=job.gifts?.length&&job.giftLayoutVersion!==GIFT_LAYOUT_VERSION;
    const selectedDuration=sourcePlan.segments.reduce((sum,segment)=>sum+segment.to-segment.from,0);
    const finished=this.store.session(job.session)?.status==='finished'&&sources.every(source=>source.closed===2);
    const cpuCheckpointed=()=>!legacyGifts&&!legacyRecovery&&!encoder.hardware&&finished&&(selectedDuration>=CPU_CHECKPOINT_SECONDS||job.processingRecovery?.route===CPU_EXPORT_ROUTE);
    const exportCpu=async(plan=sourcePlan)=>{
      job.output??=await this.reserveOutput(job,this.store.session(job.session),sources);
      Object.assign(job.output,{namingVersion:2,sidecars:false});
      try {return await this.renderer.exportJob(job,encoder,plan,{cpuCheckpoints:true});}
      catch(error) {
        if(![avatarBudgetExceeded,'EXPORT_OVERLAY_EXPRESSION','CAMERA_LAYOUT_COMPLEX'].includes(error.code))throw error;
        this.assertExportActive();
        return this.encodeJob(job,encoder,{first,info,copyClean,sourcePlan:plan});
      }
    };
    const immediateParallel=encoder.hardware&&(selectedDuration>=60||encoder.maxSessions===1&&job.mode==='dual'&&!copyClean);
    const prepareSelected = finished && this.selectedExportPreparation(job);
    const prepared=!legacyGifts&&!legacyRecovery&&!cleanOnly&&finished&&(prepareSelected||immediateParallel||job.processingRecovery?.route==='prepared-v9'||await this.renderCache.hasReady(job.session));
    // Keep existing prepared blocks when available. A cold CPU export gets its
    // regular foreground budget and persists each minute independently instead
    // of silently returning to a whole-source encode after a failed block.
    if(cpuCheckpointed()&&(job.processingRecovery?.route===CPU_EXPORT_ROUTE||!prepared&&!(copyClean&&cleanOnly)))return await exportCpu();
    if(prepared) {
      try {
        job.output??=await this.reserveOutput(job,this.store.session(job.session),sources);
        Object.assign(job.output,{namingVersion:2,sidecars:false});
        return await this.renderer.exportJob(job,encoder,sourcePlan,{prepareSelected});
      }catch(error) {
        this.assertExportActive();
        // A stalled process says nothing about block compatibility. Keep its
        // verified checkpoints for retry instead of re-encoding both versions.
        if(error.savePending||this.closed||error.code==='MEDIA_STALLED'||['action','temporary'].includes(mediaFailure(error)))throw error;
        // Missing, changed or incompatible cache is only an optimization miss.
        // A publication failure must keep its finished video and never re-encode.
        job.preparationFallback=error.message;
        if(encoder.hardware&&error.hardwareEncoderFailure) {
          encoder=softwareEncoder();this.exportEncoder=Promise.resolve(encoder);
          job.encoderFallback=true;recordEncoder();
        }
      }
    }
    if(cpuCheckpointed()&&!(copyClean&&cleanOnly))return await exportCpu();
    try { file=await this.encodeJob(job,encoder,{first,info,copyClean,sourcePlan,cpuStart}); }
    catch(e) {
      this.assertExportActive();
      if(['action','temporary'].includes(mediaFailure(e)))throw e;
      if(e.originalCopyFailure&&!e.savePending&&!this.closed){
        job.streamCopyFallback=true;job.cleanStreamCopy=false;job.cleanEncodingReason=e.message;
        encoder=await this.selectExportEncoder();recordEncoder();
        const fallbackPlan={...sourcePlan,canCopyOriginal:false,canCopyStreams:false};
        if(cpuCheckpointed())return await exportCpu(fallbackPlan);
        try{file=await this.encodeJob(job,encoder,{first,info,sourcePlan:fallbackPlan,disableStreamCopy:true});}
        catch(retry){if(!encoder.hardware||!retry.hardwareEncoderFailure||retry.savePending)throw retry;encoder=softwareEncoder();this.exportEncoder=Promise.resolve(encoder);job.encoderFallback=true;recordEncoder();
          if(cpuCheckpointed())return await exportCpu(fallbackPlan);
          file=await this.encodeJob(job,encoder,{first,info,sourcePlan:fallbackPlan,disableStreamCopy:true});}
        return file;
      }
      if(this.closed||!encoder.hardware||!e.hardwareEncoderFailure)throw e;
      // Rebuild every part with the same software encoder. Mixing partially
      // completed GPU and CPU parts can make the final concatenation unreliable.
      encoder=softwareEncoder();this.exportEncoder=Promise.resolve(encoder);
      job.encoderFallback=true;recordEncoder();
      if(cpuCheckpointed()&&!(copyClean&&cleanOnly))return await exportCpu();
      file=await this.encodeJob(job,encoder,{first,info,copyClean,sourcePlan});
    }
    return file;
    } finally {
      await this.releaseReservation(job);
    }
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
  close(){this.closed=true;this.preparationShutdown?.abort();this.scheduler?.close();this.previewRequests?.close();for(const active of this.previews.values())active.controller.abort();for(const child of this.children)stopChild(child);
    for(const [id,handoff] of this.preparationHandoffs||[]){void handoff.release(id).catch(()=>{});}this.preparationHandoffs?.clear();}
}

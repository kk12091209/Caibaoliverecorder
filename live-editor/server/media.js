import { stopChild } from './child-stop.js';
import {beginAssSample,renderAss} from './dense-ass.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { DanmakuFonts, danmakuAssSize } from './danmaku-font.js';
import path from 'node:path';
import os from 'node:os';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sourceStream, seekBase } from './ingest.js';
import {readSeamOverlay} from './overlay-seams.js';
import {recordingSeamKey} from './recording-seams.js';
import {sourceExportPlan,copyOriginal,connectedClip,clipDecodeInput,clipPreroll,exportSegments,availableSegments,exportPictureSize} from './export-plan.js';
import { validateRanges } from './store.js';
import { directories, writableDirectory, exportScopeDirectory } from './directories.js';
import { outputSpan, reserveClip, reserveFull, clipFile } from './output-names.js';
import { detectExportEncoder, encoderArguments, softwareEncoder, videoMetadata, videoGeometryFilter, canCopyFullSource } from './export-encoding.js';
import { TemporaryWorkspaces } from './temp-workspaces.js';
import { deferOrphanCleanup, temporaryCleanupOptions } from './storage-cleanup.js';
import { ExportPublication } from './export-publication.js';
import { stopAutoPostExport } from './publication-cleanup.js';
import { RenderCache } from './render-cache.js';
import { RenderPipeline, visibleComments, presentationSegments, seamFramePhase, frameSpan, CPU_EXPORT_ROUTE, CPU_CHECKPOINT_SECONDS, DANMAKU_MOTION_VERSION } from './render-plan.js';
import { danmakuGeometry, assOpacity, savedDanmakuStyle, normalizedDanmakuStyle, danmakuDuration } from '../shared/danmaku-style.js';
import { savedRecordingStyle, originalRecordingStyle, blockCameraEvents } from '../shared/recording-style.js';
import { recordingLayoutFilter } from './recording-layout.js';
import { chatRate } from './chat-rules.js';
import { scrollingTracks, danmakuText } from '../shared/danmaku-tracks.js';
import { PreviewRequests, previewCancelled } from './preview-requests.js';
import {PREVIEW_WINDOW_SECONDS,previewFrameAt,previewSourceAt} from '../shared/preview-position.js';
import {sourcePlaybackEnd} from '../shared/recording-seams.js';
import { linkmicAss } from './linkmic.js';
import {freezeLinkmicEvents,restoreLinkmicEvents} from './export-linkmic-snapshot.js';
import { avatarBudgetExceeded, avatarFilter, radioBackdropFilter } from './linkmic-avatars.js';
import { hasLinkmicOverlay, isRadioStage } from '../shared/linkmic-labels.js';
import { CHORUS_SCENE } from '../shared/radio-layout.js';
import { MediaScheduler } from './media-scheduler.js';
import { IdleRenderPolicy } from './idle-render-policy.js';
import {ExportCheckpoints} from './export-checkpoints.js';
import {retryMedia as retryMediaWork,mediaFailure} from './media-retry.js';
import {hashRender,commentSignature} from './render-plan.js';
import {giftHistoryStart,giftMessages,giftAss} from './gifts.js';
import {giftTimeline} from '../shared/gift-layout.js';
import {giftArtwork,giftSubtitles} from './gift-render.js';
import {prepareSuperChats} from './super-chat-history.js';
import {giftIconFilter} from './gift-icons.js';
import {GIFT_LAYOUT_VERSION,savedGiftStyle} from '../shared/gifts.js';
import {savedHighlightStyle} from '../shared/highlight-style.js';

export function presentationClock(sources,source,start,end,base,rate,{danmaku=false}={}) {
  const span=frameSpan(start,end,rate),phase=seamFramePhase(sources,source,rate);
  // fps sets TB to 1/rate. Subtracting a non-frame-aligned keyframe there
  // would shift the entire subtitle clock by up to one frame at a seam.
  return `settb=AVTB,setpts=PTS+(${base+phase})/TB,tpad=stop_mode=clone:stop_duration=0.2,fps=fps=${rate}:start_time=${span.from}:round=near,trim=start=${span.from}:end=${span.to},${danmaku?'settb=AVTB,':''}setpts=PTS-${base}/TB`;
}

const assDigits = Array.from({length: 100}, (_, n) => String(n).padStart(2, '0'));
const pad = value => assDigits[value] ?? String(value).padStart(2, '0');
const assHex = Array.from({length: 256}, (_, n) => n.toString(16).toUpperCase().padStart(2, '0'));
function assTime(centiseconds) {
  const seconds=Math.floor(centiseconds/100);
  return `${Math.floor(seconds/3600)}:${pad(Math.floor(seconds/60)%60)}:${pad(seconds%60)}.${pad(centiseconds%100)}`;
}
export function assText(messages, width = 1280, height = 720, font = null, style,highlightStyle) {
  const geometry=danmakuGeometry(height,style),{size,lineHeight,top,lanes:laneCount}=geometry,alpha=assOpacity(style),shadowAlpha=assOpacity(style,128);
  const clip=geometry.clipTop>0||geometry.clipBottom<height?`\\clip(0,${Math.ceil(geometry.clipTop)},${width},${Math.floor(geometry.clipBottom)})`:'';
  const head = `[Script Info]\nScriptType: v4.00+\nPlayResX: ${width}\nPlayResY: ${height}\nWrapStyle: 2\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,${font?.family||'Microsoft YaHei'},${danmakuAssSize(size,font)},&H${alpha}FFFFFF,&H${alpha}FFFFFF,&H${alpha}111111,&H${shadowAlpha}000000,${font?.bold?-1:0},${font?.italic?-1:0},0,0,100,100,0,0,1,1.5,0,7,20,20,20,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
  const planned=messages.every(m=>Number.isInteger(m.lane)&&m.lane>=0&&m.lane<laneCount&&Number.isFinite(m.textWidth)&&m.textWidth>0)?messages:scrollingTracks(messages,{width,height,...geometry,duration:danmakuDuration(style),font,highlightStyle});
  return head + planned.map(m => {
    const seconds=Number.isFinite(m.end)?m.end-m.time:danmakuDuration(style);
    // Dialogue times have centisecond precision, but move offsets are in ms.
    // Enclose the complete motion without rounding its endpoints to 10 ms.
    const startMs=Math.max(0,Math.round(m.time*1000)),endMs=Math.round((m.time+seconds)*1000);
    if(endMs<=startMs)return '';
    const startCs=Math.floor(startMs/10),endCs=Math.ceil(endMs/10);
    const lane=m.lane,content=danmakuText(m.text),xEnd=-m.textWidth,y=Number.isFinite(m.y)?m.y:top+lane*lineHeight;
    const delay=m.entryDelay||0,elapsed=Math.max(0,-m.time),speed=(width+m.textWidth)/(seconds-delay);
    const startX=width-Math.max(0,elapsed-delay)*speed;
    const t1=Math.max(0,Math.round((m.time+delay)*1000)-startCs*10),t2=endMs-startCs*10;
    const movement=delay||t1||t2%10?`,${t1},${t2}`:'';
    const highlighted=m.highlighted===true,color=Number.isFinite(m.renderColor)?m.renderColor:16777215;
    const bgr=highlighted ? assHex[color&255]+assHex[color>>8&255]+assHex[color>>16&255] : '';
    const decoration=`${Number.isFinite(m.fontSize)?'\\fs'+danmakuAssSize(m.fontSize,font):''}${highlighted?'\\1c&H'+bgr+'&':''}`;
    return `Dialogue: 0,${assTime(startCs)},${assTime(endCs)},Default,,0,0,0,,{\\move(${startX},${y},${xEnd},${y}${movement})${clip}${decoration}}${content}\n`;
  }).join('');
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
  exportSignal(signal) {
    const jobSignal=this.exportContext?.getStore()?.controller.signal;
    return jobSignal?(signal?AbortSignal.any([signal,jobSignal]):jobSignal):signal;
  }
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
    if(job.scope==='clips'&&details.segments.some(({source})=>this.store.setting('metadata:'+source.id)?.bFrames!==0))snapshot.push('presentation-preroll-v1');
    if(Object.hasOwn(job,'recordingStyle'))snapshot.push(job.recordingStyle,job.cameraEvents);
    if(job.gifts?.length)snapshot.push(job.gifts,job.giftIcons);
    if(job.giftLayoutVersion)snapshot.push(job.giftLayoutVersion,job.giftStyle,job.giftCameras);
    const checkpoint=await this.checkpoints.open(job,hashRender([details.route,details.encoder,details.profile,details.comments,inputs,snapshot]));
    job.processingRecovery.route=details.route;this.persistExportJob(job);return checkpoint;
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
      .catch(error=>{if(operation.yielded)error.automaticYield=true;throw error;})
      .finally(async()=>{
        const handoff=this.preparationHandoffs?.get(job.id);this.preparationHandoffs?.delete(job.id);await handoff?.release(job.id);
        if(operation.controller.signal.aborted&&!operation.yielded&&!this.suspendedJobs?.has(job.id)&&job.processingRecovery)
          await this.checkpoints?.discard(job).catch(()=>{});
        this.exportOperations.delete(job.id);
        job.performance={elapsedMs:Math.round(performance.now()-operation.started),stages:operation.stages};
        // Timing is diagnostic metadata; it must never mask an export failure
        // (including a call rejected before it has a persisted job id).
        try {
          const row=typeof job.id==='string'?this.store.get('SELECT data FROM jobs WHERE id=?',job.id):null;
          if(typeof row?.data==='string'){const saved=JSON.parse(row.data);saved.performance=job.performance;this.store.run('UPDATE jobs SET data=? WHERE id=?',JSON.stringify(saved),job.id);}
        } catch { /* Shutdown or a removed job can make diagnostics unavailable. */ }
      });
    return operation.done;
  }
  constructor(store, { ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', exportAcceleration = process.env.EXPORT_ACCELERATION || 'auto', renderBlockSeconds = 60, renderCacheOptions, idleRenderOptions } = {}) { this.store = store; store.exportCheckpoints=this.checkpoints; this.fonts = new DanmakuFonts(store); this.temporaryRoot = path.join(store.root,'temp'); this.temporaryWorkspaces = new TemporaryWorkspaces(this.temporaryRoot, temporaryCleanupOptions(store)); this.publication = new ExportPublication(this.temporaryWorkspaces); this.ffmpeg = ffmpeg; this.ffprobe = ffprobe; this.previews = new Map(); this.enqueues = new Set(); this.probes = new Set(); this.saves = new Map(); this.savePreparations = new Set(); this.retrying = new Set(); this.blockedSessions = new Map(); this.processing = false; this.children = new Set(); this.backgroundChildren = new Set(); this.exportAcceleration = exportAcceleration; this.exportEncoder = null; this.closed = false; this.idlePolicy=new IdleRenderPolicy(idleRenderOptions);this.renderCache=new RenderCache(store.root,{...renderCacheOptions,deferOrphanCleanup:id=>deferOrphanCleanup(store,id)});this.renderer=new RenderPipeline(this,assText,{blockSeconds:renderBlockSeconds}); }
  prepareNext(id,options={}){
    if(this.closed)return Promise.reject(Object.assign(new Error('后台预处理已停止。'),{name:'AbortError'}));
    if(this.preparationCalls.has(id))return this.preparationCalls.get(id);
    const operation={started:performance.now(),stages:{},live:!!options.live,automatic:!!options.automatic};
    const signal=options.signal?AbortSignal.any([options.signal,this.preparationShutdown.signal]):this.preparationShutdown.signal;
    const task=this.preparationContext.run(operation,()=>Promise.resolve().then(()=>this.renderer.prepareNext(id,{...options,signal})))
      .then(result=>({...result,performance:{elapsedMs:Math.round(performance.now()-operation.started),stages:operation.stages,policy:operation.policy}}))
      .finally(()=>{this.preparationCalls.delete(id);this.preparationMetrics.set(id,{elapsedMs:Math.round(performance.now()-operation.started),stages:operation.stages,policy:operation.policy});while(this.preparationMetrics.size>8)this.preparationMetrics.delete(this.preparationMetrics.keys().next().value);});
    this.preparationCalls.set(id,task);return task;
  }
  async withBackgroundBatch(capacity,work){
    const batch={capacity:Math.max(1,Math.min(2,capacity))};this.backgroundBatches.add(batch);
    try{return await work();}finally{this.backgroundBatches.delete(batch);this.scheduler?.drain();}
  }
  async withForegroundBatch(capacity,work){
    const batch={capacity:Math.max(1,Math.min(4,capacity))};this.foregroundBatches.add(batch);
    try{return await work();}finally{this.foregroundBatches.delete(batch);this.scheduler?.drain();}
  }
  invalidatePreparation(id){this.renderer.invalidate(id);}
  discardPendingPreparation(id){return this.renderCache.dropPending(entry=>!id||entry.spec.sessionId===id);}
  async liveHardwareAvailable(){
    if(this.closed||this.exportAcceleration==='software')return false;
    // The tiny real encoder probe uses the same bounded, low-priority lane.
    // Its result is shared with exports; a listed but unusable GPU is not enough.
    try {
      const operation={started:performance.now(),stages:{},live:true};
      const encoder=await this.preparationContext.run(operation,()=>this.renderer.encoder({background:true,signal:this.preparationShutdown.signal}));
      return !this.closed&&encoder.hardware===true&&['h264_videotoolbox','h264_nvenc','h264_qsv','h264_amf'].includes(encoder.id);
    }catch{return false;}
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
  spawnTracked(executable,args,options,directory) {
    if(this.closed)throw new Error('视频服务已关闭。');
    const ticket=this.temporaryWorkspaces.beforeSpawn(directory);let child;
    try {
      child=spawn(executable,args,options);
      this.temporaryWorkspaces.spawned(ticket,child.pid);
    } catch(error) {
      if(child){child.once('error',()=>{});child.once('close',()=>this.temporaryWorkspaces.childExited(ticket,child.pid));stopChild(child);}
      else if(ticket)try{this.temporaryWorkspaces.spawned(ticket,null);}catch{}
      throw error;
    }
    child.once('close',()=>this.temporaryWorkspaces.childExited(ticket,child.pid));
    return child;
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
      foregroundLimit:()=>Math.max(2,...[...(this.foregroundBatches||[])].map(batch=>batch.capacity))});
    const operation=this.exportContext?.getStore()||this.preparationContext?.getStore();
    return this.scheduler.run(this.schedulingLane(kind),signal,work,({waitMs,workMs})=>{
      if(!operation)return;
      const timings=operation.stages[stage]??={count:0,waitMs:0,workMs:0};
      timings.count++;timings.waitMs+=Math.round(waitMs);timings.workMs+=Math.round(workMs);
    });
  }
  process(args, options={}) {
    const signal=Media.prototype.exportSignal.call(this,options.signal),{background,interactive}=options;
    return this.scheduled(interactive?'interactive':background?'background':'foreground',signal,
      ()=>{
        options.parallelAss?.checkStart();
        return this.processInternal(args,{...options,signal});
      },options.stage||'media');
  }
  async processExportVideo(args, options) {
    const index=args.findIndex(arg=>arg==='-vf'||arg==='-filter_complex');
    if(index<0||Buffer.byteLength(args[index+1])<8192)return this.process(args,options);
    // Large graphs exceed the Windows command-line limit even with shallow expressions.
    const file=`filter-${randomUUID()}.txt`,location=path.join(options.cwd,file);
    try{
      await fs.writeFile(location,args[index+1],{flag:'wx'});
      const fromFile=args[index]==='-vf'?'-/filter:v':'-/filter_complex';
      return await this.process([...args.slice(0,index),fromFile,file,...args.slice(index+2)],options);
    }finally{
      await fs.unlink(location).catch(()=>{});
    }
  }
  processInternal(args, { input, output, signal, progress, cwd, background=false, interactive=false, idleMs=120000, parallelAss } = {}) {
    signal=Media.prototype.exportSignal.call(this,signal);
    const exportSignal=this.exportContext?.getStore()?.controller.signal;
    if(this.closed)return Promise.reject(new Error('视频服务已关闭。'));
    if(signal?.aborted)return Promise.reject(Object.assign(new Error('处理已取消。'),{name:'AbortError'}));
    // A live preview may be waiting for its next chunk, or for the browser
    // to read its last one. The idle watchdog must release both waits.
    const ioController=new AbortController();
    const source=typeof input==='function'?input(ioController.signal):input;
    const child = this.spawnTracked(this.ffmpeg, ['-hide_banner','-loglevel','warning','-nostdin','-progress','pipe:3','-nostats',...args], { cwd, windowsHide: true, stdio: ['pipe', output ? 'pipe' : 'ignore', 'pipe','pipe'] },cwd);
    this.children.add(child);if(background)this.backgroundChildren.add(child);if(interactive)this.interactiveChildren.add(child); let log = '', diagnosticTail='', expressionFilter, failedEnable=false, expressionMemoryError=false;
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    child.stderr.on('data', bytes => {
      const diagnostic=diagnosticTail+bytes;
      diagnosticTail=diagnostic.slice(-256);
      expressionFilter??=/\[(?:Parsed_)?(overlay|drawbox)(?:_\d+)? @ [^\]\r\n]+\] Error when evaluating the expression/.exec(diagnostic)?.[1];
      failedEnable||=/' for enable(?:\s|$)/.test(diagnostic);
      expressionMemoryError||=diagnostic.includes('Cannot allocate memory');
      log=(log+bytes).slice(-16000);progress?.(log);
    });
    const done = new Promise((resolve, reject) => {
      let spawnError;
      child.once('error',error=>{spawnError=error;});
      child.once('close',code=>{
        this.children.delete(child);this.backgroundChildren.delete(child);this.interactiveChildren.delete(child);
        if(signal?.aborted||code===0)resolve();
        else if(spawnError)reject(spawnError);
        else if(expressionFilter&&failedEnable&&expressionMemoryError)
          reject(Object.assign(new Error('FFmpeg 无法解析叠加效果的时间条件。'),{code:'EXPORT_OVERLAY_EXPRESSION',filter:expressionFilter}));
        else reject(new Error(`视频处理失败 (${code})：${log.slice(-1200)}`));
      });
    });
    const inputStream = source ? Readable.from(source,{objectMode:false,highWaterMark:256*1024}) : null;
    // Mark cancellation as an error on the readable as well as closing stdin.
    // A normal destroy racing its async iterator's final read can leave Node's
    // pipeline waiting for an end event that the destroyed stream cannot emit.
    let idleTimer,stalled=false,tail='';const counters=new Map();
    const abort = () => {
      clearTimeout(idleTimer);
      ioController.abort();
      inputStream?.destroy(Object.assign(new Error('媒体输入已取消。'),{name:'AbortError',code:'ABORT_ERR'}));
      child.stdin.destroy();stopChild(child);
    };
    signal?.addEventListener('abort', abort, { once: true });
    const touch=()=>{if(ioController.signal.aborted)return;clearTimeout(idleTimer);idleTimer=setTimeout(()=>{stalled=true;abort();},idleMs);idleTimer.unref?.();};
    const progressPipe=args.some((value,index)=>value==='-progress'&&args[index+1]==='pipe:2')?child.stderr:child.stdio[3];
    // An in-flight filter graph cannot change width without restarting its
    // encoder. Yield CPU on genuine progress notifications instead. No new
    // polling timer, no lost output and no effect on the recorder process.
    if (parallelAss && progressPipe) {
      const yieldOnPressure=()=>{
        if (child.killed || child.exitCode!=null || child.signalCode!=null || !child.pid) return;
        try {
          if (!parallelAss.shouldYield()) return;
          progressPipe.off('data',yieldOnPressure);
          os.setPriority(child.pid,os.constants.priority.PRIORITY_LOW);
        } catch { /* Scheduling is best effort and must never fail an export. */ }
      };
      progressPipe.on('data',yieldOnPressure);
      child.once('close',()=>progressPipe.off('data',yieldOnPressure));
    }
    progressPipe?.on('data',bytes=>{tail+=bytes;const lines=tail.split('\n');tail=lines.pop().slice(-1000);for(const line of lines){const match=/^(frame|out_time_us|total_size)=(\d+)$/.exec(line);if(match&&counters.get(match[1])!==match[2]){counters.set(match[1],match[2]);touch();}}});
    touch();
    const inputDone = inputStream ? pipeline(inputStream, child.stdin).catch(e => { if (!['EPIPE','ERR_STREAM_DESTROYED','ERR_STREAM_PREMATURE_CLOSE'].includes(e.code) && !signal?.aborted) { stopChild(child); throw e; } }) : (child.stdin.end(), Promise.resolve());
    // A paused native player may stop draining the response. Killing FFmpeg
    // alone cannot release that blocked pipe; cancel both ends before handoff.
    const outputDone = output ? pipeline(child.stdout, output, {signal:ioController.signal}).catch(e => { stopChild(child); if (!signal?.aborted) throw e; }) : Promise.resolve();
    if(signal?.aborted)abort();
    // A failed pipe can reject before FFmpeg closes. Do not hand its workspace
    // back to the scheduler or cleanup until every pipe and the child settles.
    return Promise.allSettled([done,inputDone,outputDone]).then(results=>{
      if(exportSignal?.aborted)throw Object.assign(new Error('导出已取消。'),{code:'EXPORT_CANCELLED'});
      if(stalled)throw Object.assign(new Error('媒体处理长时间没有进展，已停止本次任务，可重试。'),{code:'MEDIA_STALLED'});
      const failed=[results[1],results[2],results[0]].find(result=>result.status==='rejected');if(failed)throw failed.reason;
    }).finally(() => {clearTimeout(idleTimer);signal?.removeEventListener('abort', abort);});
  }
  async probe(file,{signal,background=false}={}) {
    signal=this.exportSignal(signal);
    return this.scheduled(background?'background':'foreground',signal,()=>this.probeInternal(file,{signal,background}),'probe');
  }
  async probeAudio(file,{signal}={}) {
    signal=this.exportSignal(signal);
    return this.scheduled('foreground',signal,()=>this.probeInternal(file,{signal,kind:'audio'}),'probe');
  }
  async probePackets(file,{signal}={}) {
    signal=this.exportSignal(signal);
    return this.scheduled('foreground',signal,()=>this.probeInternal(file,{signal,kind:'packets'}),'probe');
  }
  async probeInternal(file,{signal,background=false,kind='video'}={}) {
    signal=this.exportSignal(signal);
    return new Promise((resolve,reject) => {
      if(signal?.aborted)return reject(Object.assign(new Error('处理已取消。'),{name:'AbortError'}));
      const query=kind==='packets'?['-select_streams','v:0','-show_packets','-show_entries','packet=pts_time,dts_time,flags']:
        ['-show_data_hash','sha256','-show_entries','stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,sample_aspect_ratio,profile,level,time_base,extradata_hash,nb_frames,duration,start_time,has_b_frames,sample_rate,channels'];
      const child = this.spawnTracked(this.ffprobe, ['-v','error','-analyzeduration','1000000','-probesize','1000000',...query,'-of','json', file], {windowsHide:true},path.dirname(file));
      let output='',log='',timedOut=false,oversized=false,spawnError;this.children.add(child);if(background)this.backgroundChildren.add(child);
      const abort=()=>stopChild(child);signal?.addEventListener('abort',abort,{once:true});
      child.stdout.on('data', b => {if(output.length+b.length>8*1024*1024){oversized=true;stopChild(child);}else output+=b;});child.stderr.on('data',b=>log=(log+b).slice(-2000));
      const timeout=setTimeout(()=>{timedOut=true;stopChild(child);},15000);
      child.once('error',e=>{spawnError=e;});
      child.once('close', code => { clearTimeout(timeout);this.children.delete(child);this.backgroundChildren.delete(child);signal?.removeEventListener('abort',abort);if(signal?.aborted)return reject(Object.assign(new Error('处理已取消。'),{name:'AbortError'}));if(oversized)return reject(new Error('媒体索引超过安全读取范围。'));if(timedOut)return reject(new Error('读取视频信息超时，请检查素材文件是否可正常访问。'));if(spawnError)return reject(new Error(`无法启动视频信息读取工具：${spawnError.message}`));if(code)return reject(new Error(`读取视频信息失败：${log.trim()||'工具退出码 '+code}`));try {const data=JSON.parse(output);if(kind==='packets')resolve(data.packets);else if(kind==='audio'){const audio=data.streams?.filter(s=>s.codec_type==='audio');if(audio?.length!==1)throw new Error('需要一条完整音轨。');resolve(audio[0]);}else resolve(videoMetadata(data.streams));}catch(e){reject(e);} });
    });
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
    const dir=await this.temporaryDirectory('bili-probe-',source.session),file=path.join(dir,'sample.flv');
    try{
      const handle=await fs.open(file,'wx');
      try{for await(const bytes of sourceStream(this.store,source.id,time,Math.min(source.start+source.duration,time+5),{signal:options.signal}))await handle.writeFile(bytes);}
      finally{await handle.close();}
      const info=await this.probe(file,options);
      // A historical live range can belong to a different codec epoch. Do not
      // replace the legacy whole-source metadata with a range-specific sample.
      if(!options.fresh&&!this.blockedSessions.has(source.session)&&this.store.session(source.session))this.store.setting('metadata:'+source.id,info);
      return info;
    }catch(e){if(e.code==='ENOENT')throw new Error('内部素材片段缺失，无法读取视频信息。请恢复该素材的内部文件后再导出。');throw e;}
    finally{await this.temporaryWorkspaces.finish(dir);}
  }
  async preview(sessionId, start, response, signal, {client,sequence,frame=false}={}) {
    if(client)return this.previewRequests.run(client,sequence,sessionId,signal,activeSignal=>this.previewInternal(sessionId,start,response,activeSignal,frame));
    return this.previewInternal(sessionId,start,response,signal,frame);
  }
  async previewVideoGeometry(source,start,end,signal) {
    const normal="scale=w='min(1280,iw)':h=-2";
    if(!this.store.linkmic)return normal;
    const events=this.store.linkmic.events(source.session,start,end).filter(event=>event.source===source.id);
    const stages=events.filter(isRadioStage);
    if(!stages.length)return normal;
    const cached=this.store.setting('metadata:'+source.id);
    if(cached&&(cached.width!==cached.height||cached.width>360)&&!stages.some(event=>event.scene===CHORUS_SCENE))return normal;
    const info=await this.probeSource(source,start,{signal,interactive:true});
    const {width,height}=exportPictureSize(info,[source],events,[{start,end}]);
    return width===720&&height===1280?videoGeometryFilter(info,width,height)||normal:normal;
  }
  async previewPicture(source,start,signal) {
    const end=sourcePlaybackEnd(source);
    const fps=source.metadata?.fps;
    const window=fps>0?Math.max(.5,Math.min(4,2/fps)):1.25;
    const seamEnd=source.seamToNext;
    const hasSeamHead=this.store.sources(source.session).some(previous=>previous.seamToNext?.next===source.id);
    const geometry=await this.previewVideoGeometry(source,start,Math.min(start+window,end),signal);
    let precedingFrame;
    const decode=async target=>{
      const fromHead=hasSeamHead&&target<=source.start+.0001;
      const base=fromHead?source.start:seekBase(this.store,source.id,target);
      if(base===undefined)return null;
      const to=Math.min(end,start+window);
      const input=ioSignal=>sourceStream(this.store,source.id,target,to,{
        signal:ioSignal,wholeSource:fromHead,seamEnd,
        onVideoPts(ms) {
          const time=base+ms/1000;
          if(time<target&&time<end)precedingFrame=Math.max(precedingFrame??source.start,time);
        }
      });
      const chunks=[];
      let length=0,frameTime;
      const output=new Writable({write(chunk,_,callback){
        length+=chunk.length;
        if(length>2*1024*1024){callback(new Error('预览图片过大。'));return;}
        chunks.push(chunk);
        callback();
      }});
      const from=Math.max(0,target-base-.0001).toFixed(4);
      await this.process(['-loglevel','info','-copyts','-fflags','+genpts','-probesize','1000000','-analyzeduration','1000000',
        '-threads','2','-f','flv','-i','pipe:0','-map','0:v:0',
        '-vf',`select='gte(t,${from})',showinfo,${geometry},scale=w='min(480,iw)':h=-2`,
        '-frames:v','1','-c:v','mjpeg','-pix_fmt','yuvj420p','-q:v','4','-threads','1','-f','image2pipe','pipe:1'],{
        input,output,signal,interactive:true,
        progress(log){
          const pts=/showinfo[^\n]*\bn:\s*0\s+pts:\s*-?\d+\s+pts_time:\s*([-+\d.eE]+)/.exec(log)?.[1];
          if(pts!==undefined&&Number.isFinite(Number(pts)))frameTime=base+Number(pts);
        }
      });
      if(signal.aborted)throw previewCancelled();
      const jpeg=Buffer.concat(chunks,length);
      if(!Number.isFinite(frameTime)||frameTime>=end||length<4||jpeg.readUInt16BE(0)!==0xffd8||jpeg.readUInt16BE(length-2)!==0xffd9)return null;
      return {jpeg,time:frameTime};
    };
    const picture=await decode(start);
    if(picture)return picture;
    const previous=precedingFrame??Math.max(source.start,start-window);
    return previous<start?decode(previous):null;
  }
  async previewInternal(sessionId, start, response, signal, frame=false) {
    if(signal?.aborted)throw previewCancelled();
    this.assertSessionAvailable(sessionId);
    while(this.previews.size>=3){
      const draining=[...this.previews.values()].filter(item=>item.signal?.aborted||item.controller?.signal?.aborted);
      if(!draining.length)throw new Error('同时预览数量已达上限，请关闭其他预览窗口。');
      // A reload has a new page identity, but its old disconnected producer
      // still must finish. Do not mistake those draining jobs for open windows.
      await (this.previewRequests??=new PreviewRequests()).waitForRelease(Promise.race(draining.map(item=>item.done)),signal||new AbortController().signal);
      this.assertSessionAvailable(sessionId);
      if(signal?.aborted)throw previewCancelled();
    }
    const token=randomUUID(),controller=new AbortController();
    signal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
    // Deletion, shutdown and the next preview all wait for this entire reader,
    // including seam lookup before FFmpeg has opened the output stream.
    const done=Promise.withResolvers();
    this.previews.set(token,{sessionId,controller,signal,done:done.promise});
    try {
      let sources=this.store.sources(sessionId);
      if(sources.length>1&&this.store.session(sessionId).room>0){
        await this.store.indexRecordingSeams?.(sessionId);
        if(signal.aborted)throw previewCancelled();
        this.assertSessionAvailable(sessionId);
        sources=this.store.sources(sessionId);
      }
      const {source,time}=frame?previewFrameAt(sources,start):previewSourceAt(sources,start,.05);
      if(frame) {
        const picture=source?await this.previewPicture(source,time,signal):null;
        if(signal.aborted)throw previewCancelled();
        this.assertSessionAvailable(sessionId);
        if(!picture){response.writeHead(204,{'Cache-Control':'no-store'});response.end();return;}
        response.writeHead(200,{
          'Content-Type':'image/jpeg','Content-Length':picture.jpeg.length,'Cache-Control':'no-store',
          'X-Content-Type-Options':'nosniff','X-Caibo-Frame-Time':picture.time.toFixed(4)
        });
        response.end(picture.jpeg);
        return;
      }
      start=time;
      if (!source) throw new Error('所选位置暂未录到画面，或处于直播断流区间。');
      const hasSeamHead=sources.some(previous=>previous.seamToNext?.next===source.id);
      const readFromHead=hasSeamHead&&start>=source.start&&start<=source.start+.0001;
      const base=readFromHead?source.start:seekBase(this.store,source.id,start);
      if(base===undefined)throw new Error('正在等待关键帧。');
      const to=start+PREVIEW_WINDOW_SECONDS;
      const seamEnd=source.seamToNext?.videoCut<=to?source.seamToNext:undefined;
      const end=Math.min(to,seamEnd?.videoCut??Infinity,source.start+source.duration);
      const previewGeometry=await this.previewVideoGeometry(source,start,end,signal);
      if(signal.aborted)throw previewCancelled();
      this.assertSessionAvailable(sessionId);
      const input=ioSignal=>sourceStream(this.store,source.id,readFromHead?source.start:start,to,{follow:true,signal:ioSignal,wholeSource:readFromHead,seamEnd});
      const args=['-fflags','+genpts','-probesize','1000000','-analyzeduration','1000000','-f','flv','-i','pipe:0','-ss',String(Math.max(0,start-base))];
      // Let the first video bytes send the headers. Cancellation can still
      // happen while waiting for the scheduler's interactive encoder slot.
      response.setHeader('Content-Type','video/mp4');
      response.setHeader('Cache-Control','no-store');
      response.setHeader('X-Content-Type-Options','nosniff');
      const output=['-t',String(PREVIEW_WINDOW_SECONDS),'-map','0:v:0','-map','0:a:0?','-vf',previewGeometry,'-c:v','libx264','-preset','ultrafast','-crf','24','-threads','2','-pix_fmt','yuv420p','-g','30','-bf','0',
          '-c:a','aac','-b:a','128k','-movflags','frag_keyframe+empty_moov+default_base_moof','-flush_packets','1','-f','mp4','pipe:1'];
      await this.process([...args,...output],{input,output:response,signal,interactive:true});
    } catch(error) {
      if(signal.aborted && error?.code!=='PREVIEW_CANCELLED' &&
        (error?.name==='AbortError'||error?.code==='ABORT_ERR'))throw previewCancelled();
      throw error;
    } finally { this.previews.delete(token);done.resolve(); }
  }
  async enqueue(id, input, options) {
    const operation={sessionId:id,done:this.enqueueInternal(id,input,options)};this.enqueues.add(operation);
    try{return await operation.done;}finally{this.enqueues.delete(operation);}
  }
  async enqueueInternal(id, input, {autoPost} = {}) {
    this.assertSessionAvailable(id);
    const session=this.store.session(id); if(!session) throw new Error('找不到录像。');
    const scope=input.scope??'clips';if(!['clips','full'].includes(scope))throw new Error('请选择有效的导出范围。');
    await this.store.indexRecordingSeams?.(id);
    const sources=this.store.sources(id);if(scope==='full')this.assertFullReady(session,sources);
    const edit=this.store.edit(id),requested=scope==='full'?[{start:0,end:session.duration}]:input.ranges??edit.ranges;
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
    const batchId=randomUUID(),jobs=(scope==='full'?[ranges]:ranges.map(range=>[range])).map((part,index)=>({id:randomUUID(),session:id,ranges:part,excluded:[...edit.excluded],highlighted:[...(edit.highlighted||[])],highlightStyle:savedHighlightStyle(this.store),messageEdits:edit.messageEdits||{},filterLottery:edit.filterLottery!==false,revision:edit.revision,font:this.fonts.selected(),danmakuStyle:savedDanmakuStyle(this.store),danmakuPerSecond:chatRate(this.store),mode,scope,batchId,clipIndex:index+1,clipCount:scope==='full'?1:ranges.length}));
    for(const job of jobs) {
      if(autoPost)job.autoPost=autoPost;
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
      if(giftsEnabled || superChatEnabled){
        job.giftStyle={...giftStyle,export:giftsEnabled,scExport:superChatEnabled};
        job.giftLayoutVersion=GIFT_LAYOUT_VERSION;
        const from=giftHistoryStart(this.store,id,Math.min(job.ranges[0].start,...segments.map(s=>s.from)));
        const to=Math.max(job.ranges.at(-1).end,...segments.map(s=>s.to));
        const excluded=new Set(job.excluded);
        job.gifts=readSeamOverlay(sources,from,to,(start,end)=>giftMessages(this.store,id,{from:start,to:end,maxUpdateTime:to,limit:-1,style:giftStyle,overlay:true,
          includeGifts:giftsEnabled,includeSuperChat:superChatEnabled})).filter(g=>!excluded.has(g.id));
        // Keep the submitted text style and render checkpoints for older jobs.
        if(job.gifts.some(gift=>gift.type==='sc'))job.giftStyle.outlineSuperChats=true;
        job.giftCameras=(readCameras(from,to)||[]).filter(event=>event.time<to&&event.end>from);
        const artwork=job.gifts.filter(g=>g.type!=='sc'&&g.time<to).sort((a,b)=>Number(a.time<job.ranges[0].start)-Number(b.time<job.ranges[0].start));
        job.giftIcons=await this.store.giftIcons?.snapshot(artwork)||{};
      }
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
      this.assertSessionAvailable(id);
      if(!this.store.session(id))throw new Error('素材不存在，无法导出。');
      const created=new Date().toISOString();
      this.store.transaction(()=>{
        for(const job of jobs)this.store.run('INSERT INTO jobs(id,session,created,status,data,file,mode) VALUES(?,?,?,?,?,?,?)',job.id,id,created,'queued',JSON.stringify(job),mode==='danmaku'?clipFile(job.output.file,'danmaku'):job.output.file,job.mode);
      });
      void this.work(); return jobs.length===1?jobs[0]:{jobs};
    }catch(error){
      for(const job of jobs){
        const handoff=this.preparationHandoffs?.get(job.id);this.preparationHandoffs?.delete(job.id);await handoff?.release(job.id);
        if(job.output?.reservation)await fs.rmdir(job.output.reservation).catch(()=>{});
        else if(job.output?.dir)await fs.rmdir(job.output.dir).catch(()=>{});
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
      return detectExportEncoder((args,options)=>this.processInternal(args,{...options,background}),{signal});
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
        job.scope !== 'clips' || job.mode === 'clean' || job.gifts?.length) return null;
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
    const first=firstSegment.source,info=await this.probeSource(first,firstSegment.from);
    const sourcePlan=await sourceExportPlan(this,job,sources,info);
    const copyClean=sourcePlan.canCopyOriginal;
    if(job.scope==='full'&&job.mode==='clean'){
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
      encoder=await this.selectExportEncoder();
    }
    if(this.closed)throw new Error('视频服务已关闭。');
    const recordEncoder=()=>{job.encoder=encoder.id;job.encoderLabel=encoder.label;this.store.run('UPDATE jobs SET data=? WHERE id=?',JSON.stringify(job),job.id);};
    recordEncoder();
    let file;
    if(job.gifts?.length){
      // Gift exports use their frozen event/artwork snapshot. Existing prepared
      // chat-only blocks remain available and cannot hide an opted-in gift.
      try{return await this.encodeJob(job,encoder,{first,info,copyClean,sourcePlan});}
      catch(error){if(!encoder.hardware||!error.hardwareEncoderFailure||error.savePending)throw error;
        encoder=softwareEncoder();recordEncoder();return await this.encodeJob(job,encoder,{first,info,copyClean,sourcePlan});}
    }
    const selectedDuration=sourcePlan.segments.reduce((sum,segment)=>sum+segment.to-segment.from,0);
    const finished=this.store.session(job.session)?.status==='finished'&&sources.every(source=>source.closed===2);
    const cpuCheckpointed=()=>!legacyRecovery&&!encoder.hardware&&finished&&(selectedDuration>=CPU_CHECKPOINT_SECONDS||job.processingRecovery?.route===CPU_EXPORT_ROUTE);
    const exportCpu=async(plan=sourcePlan)=>{
      job.output??=await this.reserveOutput(job,this.store.session(job.session),sources);
      Object.assign(job.output,{namingVersion:2,sidecars:false});
      try {return await this.renderer.exportJob(job,encoder,plan,{cpuCheckpoints:true});}
      catch(error) {
        if(error.code!==avatarBudgetExceeded)throw error;
        this.assertExportActive();
        return this.encodeJob(job,encoder,{first,info,copyClean,sourcePlan:plan});
      }
    };
    const immediateParallel=encoder.hardware&&selectedDuration>=60;
    const prepareSelected = finished && this.selectedExportPreparation(job);
    const prepared=!legacyRecovery&&!cleanOnly&&finished&&(prepareSelected||immediateParallel||job.processingRecovery?.route==='prepared-v9'||await this.renderCache.hasReady(job.session));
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
        if(error.savePending||this.closed||['action','temporary'].includes(mediaFailure(error)))throw error;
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
  async encodeConnectedClip(plan,info,encoder,workDir,file,{withAudio=true,videoFilter}={}) {
    const width=Math.max(2,Math.floor(info.width/2)*2),height=Math.max(2,Math.floor(info.height/2)*2);
    // FLV's millisecond clock jitters around nominal frame boundaries. Snap only
    // that rounding noise. A genuinely irregular frame or gap keeps its PTS.
    const elapsed='(PTS-STARTPTS)',tick=`round(${elapsed}*TB*${info.fps})/(${info.fps}*TB)`;
    // Keep true PTS near either endpoint: millisecond clock noise cannot
    // move an included last frame outside the half-open selection.
    const end=plan.start+plan.duration;
    const frameClock=`settb=1/60000,setpts='if(between(T,${plan.start+.0015},${end-.0015})*lte(abs(${tick}-${elapsed})*TB,0.0015),STARTPTS+${tick},PTS)'`;
    const filter=[`trim=start=${plan.start}:end=${end}`,videoFilter??videoGeometryFilter(info,width,height),frameClock].filter(Boolean).join(',');
    try{
      await this.processExportVideo([
        '-copyts','-threads','2','-f','flv','-i','pipe:0','-ss',String(plan.start),'-t',String(plan.duration),
        '-map','0:v:0','-vf',filter,...encoderArguments(encoder),'-pix_fmt','yuv420p','-enc_time_base:v','1:60000','-video_track_timescale','60000','-movie_timescale','60000','-fps_mode','passthrough',
        ...(withAudio?['-map','0:a:0?',...(info.audioStreams&&plan.singleSource?['-af','aresample=async=1:first_pts=0']:[]),'-c:a','aac','-b:a','192k']:['-an']),'-movflags','+faststart','-y',file
      ],{cwd:workDir,input:plan.open(),stage:'render'});
    }catch(error){
      if(encoder.hardware)error.hardwareEncoderFailure=true;
      throw error;
    }
    // An interval shorter than the spacing of two pictures may contain only
    // audio. Verify that FFmpeg actually wrote a video track before publishing.
    if(plan.duration<2/info.fps)await this.probe(path.join(workDir,file));
  }
  async encodeJob(job,encoder,prepared={}) {
    if(job.autoPost&&!encoder.hardware)encoder={...encoder,threads:Math.min(2,encoder.threads)};
    if(!this.store.session(job.session))throw new Error('素材不存在或已删除。');
    const sources=this.store.sources(job.session), excluded=new Set(job.excluded), parts=[];
    const sourcePlan=prepared.sourcePlan??await sourceExportPlan(this,job,sources);
    const {segments,cleanFps}=sourcePlan;
    // One source can supply both outputs in the ordinary split filter below,
    // including B-frame preroll. Only a join needs a separate clean decoder.
    const connected=job.mode==='dual'&&segments.length===1?null:this.connectedCleanClip(job,sources,segments,sourcePlan.entries[0]?.info);
    const connectedDual=!!connected&&job.mode==='dual';
    // When the clean clip has its own continuous decoder, render only the
    // overlay segments in the ordinary loop. Both files use the same audio.
    const dual=job.mode==='dual'&&!connectedDual,bakedOnly=job.mode==='danmaku'||connectedDual;
    job.output??=await this.reserveOutput(job,this.store.session(job.session),sources);
    Object.assign(job.output,{namingVersion:2,sidecars:false});
    if(dual||bakedOnly)job.output.danmakuFile=clipFile(job.output.file,'danmaku');
    else delete job.output.danmakuFile;
    const output=job.mode==='danmaku'?clipFile(job.output.file,'danmaku'):job.output.file;
    const first=segments[0]?.source;if(!first)throw new Error('选段中没有已录制的画面。');
    const info=sourcePlan.entries[0].info;
    const {width,height}=exportPictureSize(info,sources,job.linkmicEvents,job.ranges);
    const layoutFont=job.font?.id?await this.fonts.selection(job.font.id):job.font;
    const chatLayout=dual||bakedOnly?await this.renderer.layout(job.session,undefined,job.danmakuPerSecond??chatRate(this.store),{width,height,style:job.danmakuStyle,font:layoutFont,highlightStyle:job.highlightStyle,highlighted:job.highlighted||[],messageEdits:job.messageEdits||{}}):null;
    const giftTrack=job.giftLayoutVersion===GIFT_LAYOUT_VERSION&&job.gifts?.length
      ? giftTimeline(job.gifts,width,height,job.giftStyle,{cameraEvents:job.giftCameras,recordingStyle:job.recordingStyle,
        cameraSizeAt:event=>sources.find(source=>source.id===event.source)?.metadata,
        outlineSuperChats:job.giftStyle.outlineSuperChats===true}) : null;
    const joined=segments.some((part,i)=>part.seamEnd&&part.seamEnd.next===segments[i+1]?.source.id);
    const trimMixedClip=job.scope==='clips'&&!joined&&sourcePlan.entries.some(entry=>entry.info.fps!==cleanFps);
    const profile=[width,height,!!prepared.disableStreamCopy,...(connectedDual?['connected-dual']:[]),...(bakedOnly||dual?[danmakuAssSize(1,layoutFont)]:[])];
    if(bakedOnly||dual)profile.push({danmakuMotion:DANMAKU_MOTION_VERSION});
    if(trimMixedClip||(!bakedOnly&&cleanFps!==info.fps))profile.push({cleanFps,trimMixedClip});
    const checkpoint=await this.exportWorkspace(job,{route:'regular-v1',encoder,profile,comments:commentSignature(chatLayout||[]),segments});
    const workDir=checkpoint.directory;
    try {
    if(job.mode==='clean'&&sourcePlan.canCopyOriginal&&(segments.length>1||sourcePlan.entries[0].wholeFromSource)){
      await checkpoint.run('original',()=>copyOriginal(this,sourcePlan,workDir),['final.mp4']);
      job.cleanStreamCopy=true;job.audioStreamCopy=sourcePlan.entries[0].info.audioStreams===1;
      return await this.publishFiles(job,workDir,[{temporary:'final.mp4',file:output}]);
    }
    if(connected){
      const file=connectedDual?'connected-clean-video.mp4':'final.mp4';
      await checkpoint.run('connected-clip',()=>this.encodeConnectedClip(connected,info,encoder,workDir,file,{withAudio:!connectedDual}),[file]);
      if(!connectedDual)return await this.publishFiles(job,workDir,[{temporary:file,file:output}]);
    }
    const fontDirectory=await this.fonts.stage(job.font,workDir);
    // Gift overlays, live clips and cache fallback use this renderer. Render
    // each source's video on its presentation clock, then attach audio cut on
    // its own clock once. Per-source AAC encoders would add priming at the seam.
    const videoSegments=joined?presentationSegments(segments):segments;
    const primaryFiles=[],bakedFiles=[];
    let outputOffset=0;
    const totalDuration=segments.reduce((sum,segment)=>sum+segment.to-segment.from,0),singlePart=!joined&&segments.length===1;
    for(const {source,from,to} of videoSegments) {
      const number=parts.length,out=singlePart?'final.mp4':`part-${number}.mp4`;
      const bakedOut=singlePart?'final-danmaku.mp4':`part-${number}-danmaku.mp4`;
      const sourceInfo=source.id===first.id?info:await this.probeSource(source,from);
      const base=seekBase(this.store,source.id,from);
      if(base===undefined)throw new Error('选段没有可用关键帧。');
      const fps=normalizedDanmakuStyle(job.danmakuStyle).fps;
      const labels=(job.linkmicEvents||[]).filter(event=>event.source===source.id&&hasLinkmicOverlay(event)&&event.time<to&&event.end>from);
      const compatibleFull=!prepared.disableStreamCopy&&sourcePlan.canCopyStreams&&singlePart&&canCopyFullSource(job,sources,sourceInfo,base,{keepUnspecifiedAspect:labels.some(isRadioStage)});
      let copyClean=!bakedOnly&&!labels.length&&compatibleFull&&sourcePlan.canCopyOriginal;
      let copyAudio=compatibleFull&&sourceInfo.audioStreams===1&&sourceInfo.audioCodec==='aac'&&!job.audioStreamCopyFallback;
      const splitKey=hashRender([source.id,from,to]);
      const frameCount=(start,end,rate)=>joined?frameSpan(start,end,rate).frames:Math.round((end-from)*rate)-Math.round((start-from)*rate);
      let lastProgress=0;
      const renderRange=async({from:start,to:end,out,bakedOut,videoOnly=false,stem,writeClean=!bakedOnly,writeDanmaku=dual||bakedOnly,holdRadioEdges=false})=>{
        const clipInput=job.scope==='clips'&&sourceInfo.bFrames!==0?clipDecodeInput(this.store,sources,[{source,from:start,to:end}],sourceInfo):null;
        const base=clipInput?.base??seekBase(this.store,source.id,start);
        if(base===undefined)throw new Error('选段没有可用关键帧。');
        const subFile=`${stem}.ass`,labelFile=`names-${stem}.ass`;
        const labelPadding=holdRadioEdges?1/Math.min(cleanFps,fps):0;
        const shownLabels=labels.filter(event=>event.time<end&&event.end>start).map(event=>{
          if(!labelPadding||!isRadioStage(event))return event;
          // A split clip keeps a fixed frame count. FFmpeg may use the last
          // source frame to fill its boundary slot, even on the faster output.
          return {...event,time:event.time<=start?Math.min(event.time,start-labelPadding):event.time,
            end:event.end>=end?Math.max(event.end,end+labelPadding):event.end};
        });
        let messages, ass='';
        if(writeDanmaku) {
          messages=visibleComments(chatLayout,{excluded,filterLottery:job.filterLottery!==false},start,end);
          // ASS uses the input clock, which starts at the preceding keyframe.
          const window={base,from:start,to:end};
          const gifts=giftTrack ? giftSubtitles(giftTrack,width,height,job.giftStyle,window)
            : giftAss(job.gifts||[],width,height,window);
          if(messages.length || gifts || sourceInfo.pixelFormat!=='yuv420p' || shownLabels.length || job.gifts?.length) {
            const timed=base===0 ? messages : messages.map(m=>({...m,time:m.time-base,end:m.end-base}));
            await fs.writeFile(path.join(workDir,subFile),assText(timed,width,height,layoutFont,job.danmakuStyle)+gifts);
            ass=`ass=${subFile}${fontDirectory?':fontsdir='+fontDirectory:''}`;
          }
        }
        const cameraEvents=blockCameraEvents(job.cameraEvents,source.id,start,end);
        const geometry=recordingLayoutFilter(cameraEvents,job.recordingStyle??originalRecordingStyle(),width,height,
          {sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height,base,from:start,to:end,fallback:videoGeometryFilter(sourceInfo,width,height)||'null'});
        // Apply the selection on the source clock before resampling; a nearby
        // outside frame must not be chosen for the first or last output slot.
        const cardOptions={base,from:start-labelPadding,to:end+labelPadding,sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height};
        const filter=[trimMixedClip?`trim=start=${Math.max(0,start-base)}:end=${end-base}`:'',geometry||'null',
          radioBackdropFilter(shownLabels,cardOptions)].filter(Boolean).join(',');
        if(shownLabels.length)await fs.writeFile(path.join(workDir,labelFile),linkmicAss(shownLabels,width,height,cardOptions));
        const withNames=async prefix=>[await avatarFilter(this.store,shownLabels,width,height,workDir,{...cardOptions,prefix}),shownLabels.length?`ass=${labelFile}`:''].filter(Boolean).join(',');
        const both=writeClean&&writeDanmaku;
        const labelFilter=await withNames('cleanmic'),danmakuLabelFilter=both?await withNames('danmic'):labelFilter;
        const giftWindow={base,from:start,to:end};
        const giftFilter=giftTrack ? await giftArtwork(giftTrack,job.giftIcons,width,height,job.giftStyle,workDir,giftWindow)
          : await giftIconFilter(job.gifts||[],job.giftIcons,width,height,workDir,giftWindow);
        const padding=videoOnly&&!joined?',tpad=stop_mode=clone:stop_duration=0.2':'';
        const exactClean=clipInput&&singlePart&&!videoOnly&&!bakedOnly;
        const cleanTrim=exactClean?`trim=start=${start-base}:end=${end-base}`:'';
        const cleanClock=joined&&writeClean?presentationClock(sources,source,start,end,base,cleanFps):'';
        const bakedClock=joined?presentationClock(sources,source,start,end,base,fps,{danmaku:true}):`fps=${fps}`;
        const finish=joined?',setpts=PTS-STARTPTS':padding;
        const overlayFilter=[bakedClock,ass,giftFilter].filter(Boolean).join(',');
        const mux=singlePart&&!videoOnly?['-movflags','+faststart']:[];
        const audio=videoOnly?['-an']:['-map','0:a:0?',...(copyAudio?['-c:a','copy']:['-c:a','aac','-b:a','192k'])];
        const encode=(map,file,baked=false)=>{
          const rate=baked?fps:cleanFps;
          const limit=videoOnly?['-frames:v',String(frameCount(start,end,rate))]:['-t',String(end-start)];
          return [...(joined?[]:['-ss',String(Math.max(0,start-base))]),...limit,'-map',map,
            ...encoderArguments(encoder,dual&&!copyClean),'-pix_fmt','yuv420p',...(exactClean&&!baked?['-enc_time_base:v','1:60000','-fps_mode','passthrough']:['-r',String(rate)]),...audio,...mux,'-y',file];
        };
        const copied=file=>['-t',String(end-start),'-map','0:v:0','-map','0:a:0?',
          ...(job.audioStreamCopyFallback?['-c:v','copy','-c:a','aac','-b:a','192k']:['-c','copy']),...mux,'-y',file];
        let filters=[],outputs;
        if(both) {
          const bakedFilter=[overlayFilter,danmakuLabelFilter].filter(Boolean).join(',')+finish;
          const cleanFilter=[cleanTrim,labelFilter,cleanClock].filter(Boolean).join(',')||'null';
          const split=cleanTrim||labelFilter||videoOnly
            ?`split=2[plain][overlay];[plain]${cleanFilter}${finish}[clean];[overlay]${bakedFilter}[danmaku]`
            :`split=2[clean][overlay];[overlay]${bakedFilter}[danmaku]`;
          const graph=copyClean?`[0:v:0]${overlayFilter}[danmaku]`:`[0:v:0]${filter?filter+',':''}${split}`;
          filters=['-filter_complex_threads','2','-filter_complex',graph];
          outputs=[...(copyClean?copied(out):encode('[clean]',out)),...encode('[danmaku]',bakedOut,true)];
        } else if(copyClean)outputs=copied(out);
        else {
          const chain=[cleanTrim,filter,...(writeDanmaku?[overlayFilter]:[]),labelFilter,cleanClock].filter(Boolean).join(',');
          if(chain||videoOnly)filters=['-filter_threads','2','-vf',(chain||'null')+finish];
          outputs=encode('0:v:0',dual&&writeDanmaku?bakedOut:out,writeDanmaku);
        }
        const parallel=ass && encoder.hardware && !job.autoPost && source.closed===2 && singlePart && !videoOnly &&
          (bakedOnly || both) && !cleanTrim && !trimMixedClip && !job.gifts?.length && !shownLabels.length &&
          filter==='null' && sourceInfo.pixelFormat==='yuv420p';
        // When a clean encode is needed, retain the original split upstream of
        // the subtitle clock. Only the overlay branch is eligible for fan-out.
        const before=both && !copyClean ? `null,split=2[clean][overlay];[overlay]${bakedClock}` : bakedClock;
        const spec=parallel ? {before,ass,events:messages,from:start,to:end,width,height,fps,encoder,cpuStart:prepared.cpuStart,
          size:danmakuGeometry(height,job.danmakuStyle).size} : null;
        try{
          await renderAss(this,spec,(graph,parallelAss)=>{
            const rendered=graph && !both ? encode('[danmaku]',out,true) : outputs;
            return this.processExportVideo(['-stats_period','1','-progress','pipe:2','-nostats',...(joined||clipInput||trimMixedClip?['-copyts']:[]),'-fflags','+genpts','-threads','2','-f','flv','-i','pipe:0',...(graph||filters),...rendered],
            {cwd:workDir,parallelAss,input:clipInput?clipInput.open():sourceStream(this.store,source.id,start,end),stage:copyClean&&job.mode==='clean'?'copy':'render',progress:log=>{
              if(this.closed)return;
              const matches=[...log.matchAll(/(?:^|\n)out_time_us=(\d+)/g)],seconds=Number(matches.at(-1)?.[1])/1000000;
              if(!Number.isFinite(seconds)||Date.now()-lastProgress<750)return;
              lastProgress=Date.now();
              const progress=outputOffset+(start-from)+Math.max(0,Math.min(end-start,seconds));
              this.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',Math.min(.94,.01+.93*progress/totalDuration),job.id);
            }});
          });
        }catch(error){
          if(error.code==='EXPORT_OVERLAY_EXPRESSION'){
            const layers=error.filter==='drawbox'?['连麦头像']:[
              ...(filter?.includes("enable=")?['摄像头布局']:[]),
              ...(labelFilter.includes("enable=")?['连麦头像']:[]),
              ...(giftFilter?['礼物图标']:[])
            ];
            error.message=`录像 ${start.toFixed(3)}–${end.toFixed(3)} 秒，${layers.join('、')||error.filter||'画面叠加'}的时间条件无法处理。`;
          }
          throw error;
        }
        if(exactClean&&end-start<2/sourceInfo.fps)await this.probe(path.join(workDir,out));
      };
      const renderWhole=()=>renderRange({from,to,out,bakedOut,videoOnly:joined,stem:`part-${number}`});
      const renderWithAudioFallback=async()=>{
        try{await renderWhole();}catch(error){
          if(this.closed||!copyAudio||!/(?:malformed AAC bitstream|AAC bitstream[^\r\n]*(?:ADTS|extradata)|could not find tag for codec aac)/i.test(error.message))throw error;
          copyAudio=false;job.audioStreamCopyFallback=true;await renderWhole();
        }
      };
      const overlayFailure=error=>['EXPORT_OVERLAY_EXPRESSION','CAMERA_LAYOUT_COMPLEX',avatarBudgetExceeded].includes(error.code);
      const renderSplit=async()=>{
        copyClean=false;copyAudio=false;job.cleanStreamCopy=false;
        const files=[],bakedFiles=[],failedBlocks=new Set(job.overlaySplitParts?.[splitKey]||[]);
        const splitBlock=async(start,end,block,holdRadioEdges=false)=>{
          this.assertExportActive();
          // A roster change can fall between the 15 fps clean and 60 fps
          // danmaku frame boundaries. Keep any frames due on either clock.
          const cleanFrames=bakedOnly?0:frameCount(start,end,cleanFps);
          const danmakuFrames=dual||bakedOnly?frameCount(start,end,fps):0;
          if(!cleanFrames&&!danmakuFrames)return;
          const stem=`part-${number}-block-${block}`,file=stem+'.mp4',baked=stem+'-danmaku.mp4';
          const cutMarker=block+'@';
          let avatarCut=[...failedBlocks].find(value=>value.startsWith(cutMarker))?.slice(cutMarker.length);
          if(!failedBlocks.has(block)&&avatarCut===undefined)try{
            const writeClean=cleanFrames>0,writeDanmaku=danmakuFrames>0;
            const outputs=[...(writeClean||bakedOnly?[file]:[]),...(dual&&writeDanmaku?[baked]:[])];
            await checkpoint.run(stem,()=>renderRange({from:start,to:end,out:file,bakedOut:baked,videoOnly:true,stem,writeClean,writeDanmaku,holdRadioEdges}),outputs);
            if(writeClean||bakedOnly)files.push({file:path.join(workDir,file),duration:bakedOnly?danmakuFrames/fps:cleanFrames/cleanFps});
            if(dual&&writeDanmaku)bakedFiles.push({file:path.join(workDir,baked),duration:danmakuFrames/fps});
            return;
          }catch(error){
            this.assertExportActive();
            if(!overlayFailure(error)||this.closed)throw error;
            if(error.code===avatarBudgetExceeded){
              const cut=error.splitAt;
              if(!(cut>start&&cut<end)||block.split('-').length>=10)throw error;
              avatarCut=String(cut);
            }else if(end-start<=2||block.split('-').length>=7)throw error;
            failedBlocks.add(avatarCut===undefined?block:cutMarker+avatarCut);
            job.overlaySplitParts[splitKey]=[...failedBlocks];this.persistExportJob(job);
          }
          const cut=avatarCut===undefined?start+Math.max(1,Math.floor((end-start)/2)):Number(avatarCut);
          await splitBlock(start,cut,block+'-0',holdRadioEdges||avatarCut!==undefined);
          await splitBlock(cut,end,block+'-1',holdRadioEdges||avatarCut!==undefined);
        };
        const length=to-from,step=length>60?60:length<2?length:Math.floor(length/2);
        for(let block=0;;block++){
          const start=from+block*step,next=start+step;
          const end=to-next<1?to:next;
          await splitBlock(start,end,String(block));
          if(end===to)break;
        }
        // Encode the parent span's audio once. Per-block AAC would round and
        // introduce encoder delay at every splice.
        const audio=joined?null:await this.renderer.audio([{source,from,to}],{sources:[source],info:sourceInfo,profile:{fps:bakedOnly?fps:cleanFps},sourceExport:{canCopyStreams:false}},workDir,job);
        await this.renderer.mux(files,audio,out,workDir,`split-${number}.txt`);
        if(dual)await this.renderer.mux(bakedFiles,audio,bakedOut,workDir,`split-${number}-danmaku.txt`);
      };
      const wasSplit=Object.hasOwn(job.overlaySplitParts||{},splitKey);
      if(wasSplit){copyClean=false;copyAudio=false;}
      await checkpoint.run('part-'+number,async()=>{
        if(wasSplit)return renderSplit();
        try {await renderWithAudioFallback();}
        catch(error) {
          this.assertExportActive();
          if(this.closed||mediaFailure(error)==='action'||mediaFailure(error)==='temporary')throw error;
          if(overlayFailure(error)) {
            if(to-from<=2&&error.code!==avatarBudgetExceeded)throw error;
            job.overlaySplitParts??={};job.overlaySplitParts[splitKey]=[];this.persistExportJob(job);
            this.store.diagnostics?.record('导出分段重试',error.message,{level:'警告'});
            return renderSplit();
          }
          if(copyClean) {
            if(!dual){error.originalCopyFailure=true;throw error;}
            copyClean=false;job.streamCopyFallback=true;job.cleanStreamCopy=false;job.cleanEncodingReason=error.message;
            try{await renderWithAudioFallback();}catch(fallback){if(encoder.hardware&&!overlayFailure(fallback)&&mediaFailure(fallback)!=='action'&&mediaFailure(fallback)!=='temporary')fallback.hardwareEncoderFailure=true;throw fallback;}
          } else {if(encoder.hardware)error.hardwareEncoderFailure=true;throw error;}
        }
      },dual?[out,bakedOut]:[out]);
      if(copyClean)job.cleanStreamCopy=true;
      if(copyAudio)job.audioStreamCopy=true;else delete job.audioStreamCopy;
      parts.push(out);
      if(joined){
        primaryFiles.push({file:path.join(workDir,out),duration:frameSpan(from,to,bakedOnly?fps:cleanFps).duration});
        if(dual)bakedFiles.push({file:path.join(workDir,bakedOut),duration:frameSpan(from,to,fps).duration});
      }
      outputOffset+=to-from;
      this.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',Math.min(.94,.01+.93*outputOffset/totalDuration),job.id);
    }
    this.store.run("UPDATE jobs SET status='finalizing',progress=.95 WHERE id=?",job.id);
    const results=await checkpoint.run('final-output',async()=>{
    let joinedAudio;
    if(joined){
      joinedAudio=await this.renderer.audio(segments,{sources:[first],info,profile:{fps:bakedOnly?normalizedDanmakuStyle(job.danmakuStyle).fps:cleanFps},sourceExport:sourcePlan},workDir,job,checkpoint);
      if(connectedDual){
        await this.renderer.mux([{file:path.join(workDir,'connected-clean-video.mp4'),duration:connected.duration}],joinedAudio,'final.mp4',workDir,'clean-concat.txt');
      }
      await this.renderer.mux(primaryFiles,joinedAudio,connectedDual?'final-danmaku.mp4':'final.mp4',workDir,'concat.txt');
    }else if(!singlePart) {
      await fs.writeFile(path.join(workDir,'concat.txt'),parts.map(p=>`file '${p}'`).join('\n'));
      await this.process(['-f','concat','-safe','1','-i','concat.txt','-c','copy','-movflags','+faststart','-y','final.mp4'],{cwd:workDir});
    }
    const results=[{temporary:'final.mp4',file:output}];
    if(dual){
      if(joined)await this.renderer.mux(bakedFiles,joinedAudio,'final-danmaku.mp4',workDir,'concat-danmaku.txt');
      else if(!singlePart) {
        await fs.writeFile(path.join(workDir,'concat-danmaku.txt'),parts.map(p=>`file '${p.replace('.mp4','-danmaku.mp4')}'`).join('\n'));
        await this.process(['-f','concat','-safe','1','-i','concat-danmaku.txt','-c','copy','-movflags','+faststart','-y','final-danmaku.mp4'],{cwd:workDir});
      }
      results.push({temporary:'final-danmaku.mp4',file:clipFile(output,'danmaku')});
    }
    if(connectedDual)results.push({temporary:'final-danmaku.mp4',file:clipFile(output,'danmaku')});
    return results;
    },value=>value.map(item=>item.temporary));
    // A resumed job may reserve a new destination without changing its media.
    for(const result of results)result.file=result.temporary==='final-danmaku.mp4'?clipFile(output,'danmaku'):output;
    if(job.mode==='dual')job.output.danmakuFile=results[1].file;
    return await this.publishFiles(job,workDir,results);
    } finally {
      await checkpoint.finish();
    }
  }
  close(){this.closed=true;this.preparationShutdown?.abort();this.scheduler?.close();this.previewRequests?.close();for(const active of this.previews.values())active.controller.abort();for(const child of this.children)stopChild(child);
    for(const [id,handoff] of this.preparationHandoffs||[]){void handoff.release(id).catch(()=>{});}this.preparationHandoffs?.clear();}
}

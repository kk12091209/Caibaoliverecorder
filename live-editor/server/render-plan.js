import { recordingSeamAliases, projectedEventTime } from '../shared/recording-seams.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { sourceStream, seekBase } from './source-stream.js';
import { availableSegments, exportSegments, exportPictureSize, sourceExportPlan, copyOriginal, connectedClip, clipDecodeInput, clipPreroll } from './export-plan.js';
import { copyFullAudio, audioSourceStream } from './export-audio.js';
import { muxPreparedPair } from './prepared-pair.js';
import { configureCooperation, renderAssisted, renderPreparedCpu, resumeCooperation } from './cooperative-encoding.js';
import { canOverlap, ExportOverlap } from './export-overlap.js';
import { commentWindows, repairCommentBlock } from './comment-patch.js';
import { cachedVideoIndex, splitCachedVideo } from './cached-video-slice.js';
import { sequenceEligible, renderRendezvous } from './render-sequence.js';
import { mediaFailure } from './media-retry.js';
import { automaticExtraWorkers, exportPower, foregroundRenderConcurrency, preparedCpuWorker } from './foreground-render-policy.js';
import { renderAss } from './dense-ass.js';
import { giftBlockSignature, renderGifts } from './gift-export.js';
import { giftArtwork, giftSubtitles } from './gift-render.js';
import { giftRange } from '../shared/gift-layout.js';
import { PREPARED_REORDER, preparedVideoClock, frontIndexBytes, writeFrontIndex, preparedEncoderArguments, checkpointEncoderArguments, videoGeometryFilter, canCopyFullSource } from './export-encoding.js';
import { clipFile } from './output-names.js';
import { danmakuAssSize } from './danmaku-font.js';
import { savedDanmakuStyle, normalizedDanmakuStyle, danmakuGeometry, danmakuDuration } from '../shared/danmaku-style.js';
import { linkmicAss } from './linkmic.js';
import { avatarBudgetExceeded, avatarFilter, radioBackdropFilter } from './linkmic-avatars.js';
import { hasLinkmicOverlay, isRadioStage } from '../shared/linkmic-labels.js';
import { chatRate, validateChatRate } from './chat-rules.js';
import { stableSourceFingerprint, stableSourceRangeStatus, codecHeaderSignature } from './source-range-identity.js';
import { liveBlockSeconds, livePictureFits, liveRenderBlocks, liveMetadataReady, blockLinkmicEvents, liveLayoutWithinBudget } from './render-live-state.js';
import { savedRecordingStyle, normalizedRecordingStyle, originalRecordingStyle, blockCameraEvents } from '../shared/recording-style.js';
import { recordingLayoutFilter } from './recording-layout.js';
import { savedHighlightStyle, normalizedHighlightStyle } from '../shared/highlight-style.js';
import { customRow } from '../shared/custom-messages.js';
import { messageEditsKey } from '../shared/message-edits.js';
import { CPU_CHECKPOINT_SECONDS, presentationSegments, seamFramePhase, renderBlocks, preparationIntervals, splitForCache, frameSpan, balancedSpans, checkpointSpans, cleanCheckpointParts, completeMixedSources } from './render-timeline.js';
import { hashRender, orderedLayout, placeLocalComments, legacyCommentPlacement, affectedSecond, editSecond, resumeBefore, layoutCommentsAsync, visibleComments, commentSignature, assertRenderActive } from './render-layout.js';

export {exportSegments} from './export-plan.js';
export {
  CPU_CHECKPOINT_SECONDS, presentationSegments, seamFramePhase, renderBlocks,
  splitForCache, frameSpan, balancedSpans, checkpointSpans,
  cleanCheckpointParts
} from './render-timeline.js';
export {
  hashRender, layoutComments, layoutCommentsAsync, visibleComments,
  commentSignature
} from './render-layout.js';

export const RENDER_VERSION = 11;
export const DANMAKU_MOTION_VERSION = 2;
export const CPU_EXPORT_ROUTE = 'cpu-chunks-v1';
const concatPath = file => path.resolve(file).replace(/\\/g,'/').replace(/'/g,"'\\''");

// Keep the row limit fixed across yields and any full rebuild.
async function readLayoutRows(store,id,from,until,aliases,signal) {
  const rows=[];
  let cursor=from;
  while(cursor<until) {
    assertRenderActive(signal);
    const batch=store.all(`SELECT d.rowid AS rowid,d.*,COALESCE(f.reason='lottery',0) AS lottery,
      COALESCE(f.reason IN ('length','repeat'),0) AS policyFiltered
      FROM danmaku d LEFT JOIN danmaku_filters f ON f.message=d.id WHERE d.session=? AND d.rowid>? AND d.rowid<=? ORDER BY d.rowid LIMIT 2048`,id,cursor,until);
    if(!batch.length)break;
    if(aliases?.size)for(const row of batch)row.time=projectedEventTime(aliases,row.source,row.time);
    rows.push(...batch);cursor=batch.at(-1).rowid;await yieldTurn();
  }
  return rows;
}

export class RenderPipeline {
  constructor(media, assText, {blockSeconds=60}={}) {
    this.media=media;this.store=media.store;this.assText=assText;this.blockSeconds=blockSeconds;
    this.layouts=new Map();this.localLayouts=new WeakMap();this.originalLayouts=new WeakMap();this.encodedInfo=new Map();this.operations=new Set();this.preparationPlans=new Map();this.sliceIndexes=new Map();
  }
  invalidate(id,{keepLayout=false}={}){
    // Edits invalidate prepared video. The previous immutable layout is
    // usable only after the revision, geometry and edit checks in layout().
    if(!keepLayout)this.layouts.delete(id);
    const previous=this.preparationPlans.get(id);
    if(keepLayout&&previous?.live){
      // Drop the old plan and any incomplete work. Preserve only progress
      // hints for the next live pass, which recomputes every visual stamp.
      const {revision,cursor,auditLimit}=previous;
      this.preparationPlans.set(id,{live:true,revision,cursor,auditLimit,ready:previous.ready.slice(),missing:[]});
    }else this.preparationPlans.delete(id);
    this.media.idlePolicy?.reset(id);
  }
  async layout(id,signal,rate=chatRate(this.store),geometry={}) {
    const {customMessages=[],messageEdits={},legacyPlacement,...rest}=geometry;
    if(legacyPlacement)return this.capturedLayout(id,signal,rate,geometry);
    // Compute the unchanged recorded timeline once. Edits live on top of
    // that timeline, independently of which revision was previewed last.
    const work=this.lastLayoutWork;
    const marks=rest.highlighted?[...rest.highlighted]:[];
    const base=await this.capturedLayout(id,signal,rate,marks.length?{...rest,highlighted:[]}:rest);
    const ids=[...new Set([...Object.keys(messageEdits),...marks])];
    if(!ids.length&&!customMessages.length)return base;
    const previous=this.localLayouts.get(base);
    const key=JSON.stringify([messageEdits,customMessages,marks]);
    if(previous?.key===key)return previous.messages;
    const revision=this.store.layoutVersion?.(id),external=this.store.get('PRAGMA data_version').data_version;
    const originals=new Map(ids.length?this.store.all(
      'SELECT d.id,d.text FROM json_each(?) i CROSS JOIN danmaku d ON d.id=i.value WHERE d.session=?',
      JSON.stringify(ids),id).map(m=>[m.id,m.text]):[]);
    const messages=await placeLocalComments(base,geometry,originals,signal);
    if(revision!==this.store.layoutVersion?.(id)||external!==this.store.get('PRAGMA data_version').data_version)
      throw Object.assign(new Error('弹幕规则已更新，请重试。'),{code:'PREP_STALE'});
    if(!this.store.db?.isTransaction){
      this.localLayouts.set(base,{key,messages});
      if(base!==messages)this.originalLayouts.set(messages,base);
    }
    const previousWork=work===this.lastLayoutWork?{readRows:0,laidOut:0,incremental:false}:this.lastLayoutWork;
    this.lastLayoutWork={...previousWork,readRows:previousWork.readRows+originals.size,
      laidOut:previousWork.laidOut+originals.size+customMessages.length,total:messages.length};
    return messages;
  }
  async capturedLayout(id,signal,rate,geometry) {
    validateChatRate(rate);
    await this.store.chatRules?.prepare(id);
    const revision=this.store.layoutVersion?.(id), external=this.store.get('PRAGMA data_version').data_version;
    const aliases=this.store.seamSessions?.has(id) ? recordingSeamAliases(this.store.sources(id)) : null;
    const {highlighted,messageEdits,...style}=geometry;
    const signature=JSON.stringify([revision,external,rate,style,!!highlighted,...(aliases??[])]),cached=this.layouts.get(id);
    const edits=JSON.stringify([highlighted instanceof Set ? [...highlighted] : highlighted??[],messageEdits??{}]);
    const inTransaction=this.store.db?.isTransaction;
    const match=!inTransaction && revision!==undefined && cached?.signature===signature;
    const same=match && cached.edits===edits;
    // Capture before yielding. An append while we are laying out an older
    // range must be seen on the next call. Writes in other rooms are irrelevant.
    const appends=this.store.layoutAppends?.(id);
    const unchanged=match && appends!==undefined && appends===cached.appends;
    if(same && unchanged)return cached.messages;
    const stamp=this.store.get('SELECT COALESCE(MAX(rowid),0) AS last FROM danmaku WHERE session=?',id);
    const readRows=from=>readLayoutRows(this.store,id,from,stamp.last,aliases,signal);
    const previous=same ? cached.stamp : null;
    if (previous && stamp.last===previous.last) {
      const {count}=this.store.get('SELECT COUNT(*) AS count FROM danmaku WHERE session=?',id);
      if (count===previous.count) {
        cached.appends=appends;
        return cached.messages;
      }
    }
    // Seam aliases may project a later source into an earlier second.
    const replay=second=>!geometry.customMessages?.length && !aliases?.size && Number.isFinite(second)
      ? resumeBefore(this.store,id,cached,second,stamp.last) : null;
    let incremental=!!previous && stamp.last>previous.last,rows,resume;
    if(incremental){
      rows=await readRows(previous.last);
      const delta=appends-cached.appends;
      if(delta!==rows.length || this.store.layoutAppends?.(id)!==appends){
        const prefix=this.store.get('SELECT COUNT(*) AS count FROM danmaku WHERE session=? AND rowid<=?',id,previous.last);
        incremental=prefix.count===previous.count;
      }
      if(incremental){
        stamp.count=previous.count+rows.length;
        const second=affectedSecond(rows,cached.state.lastInput);
        if(Number.isFinite(second)){resume=replay(second);incremental=false;}
      }
    }else if(unchanged && !same && !aliases?.size && cached.messages.length>=2048 && stamp.last===cached.stamp.last){
      resume=replay(editSecond(this.store,id,cached.edits,edits));
      if(resume)stamp.count=cached.stamp.count;
    }
    let fetched;
    if(resume){
      const tail=await readRows(resume.first-1);
      fetched=(rows?.length??0)+tail.length;
      rows=tail.filter(m=>m.time>=resume.second);
    }
    else if(!incremental){ rows=await readRows(0);stamp.count=rows.length; }
    const state=resume?.state??(incremental?{...cached.state,active:cached.state.active.slice(),rowUses:cached.state.rowUses.slice()}:{});
    // Custom rows belong to the submitted edit. Keep them out of SQLite's
    // append cursor and only insert them on a full layout, never twice.
    if (!incremental && geometry.customMessages?.length) rows.push(...geometry.customMessages.map(customRow));
    const added=await layoutCommentsAsync(rows,{rate,...geometry,signal,state});
    assertRenderActive(signal);
    if(revision!==this.store.layoutVersion?.(id)||external!==this.store.get('PRAGMA data_version').data_version)throw Object.assign(new Error('弹幕规则已更新，请重试。'),{code:'PREP_STALE'});
    let messages=incremental?cached.messages.concat(added):added;
    if(resume){
      messages=cached.messages.slice(0,resume.from);
      for(const m of added)messages.push(m);
    }
    orderedLayout(messages);
    this.lastLayoutWork={incremental,readRows:fetched??rows.length,laidOut:added.length,total:messages.length,...(resume?{reused:resume.from}:{})};

    // SQLite triggers run before a potential rollback. Never make a
    // checkpoint out of the contents of an open local transaction.
    if(inTransaction || this.store.db?.isTransaction) return messages;
    this.layouts.delete(id);this.layouts.set(id,{signature,edits,messages,stamp,state,appends});
    while(this.layouts.size>2)this.layouts.delete(this.layouts.keys().next().value);
    return messages;
  }
  async encoder(options={}) {
    try{return await this.media.selectExportEncoder(options);}
    finally{assertRenderActive(options.signal);}
  }
  async describe(id,snapshot,encoder,options={}) {
    await this.store.indexRecordingSeams?.(id);
    const session=this.store.session(id),sources=this.store.sources(id);
    const live=options.live?(typeof options.live==='object'?options.live:{}):null;
    if(!live)this.media.assertFullReady(session,sources);
    else if(!session||!sources.length||sources.some(source=>source.error))return {waiting:'metadata',live:true,blocks:[]};
    assertRenderActive(options.signal);
    if(live&&!liveLayoutWithinBudget(this.store,id))return {waiting:'layout-budget',retryAfterMs:30000,live:true,blocks:[]};
    const danmakuStyle=(Object.hasOwn(snapshot,'danmakuStyle')||Object.hasOwn(snapshot,'mode'))?normalizedDanmakuStyle(snapshot.danmakuStyle):savedDanmakuStyle(this.store);
    const blockSeconds=liveBlockSeconds(live?.pace,this.blockSeconds,live?.blockSeconds===30);
    let allBlocks=renderBlocks(sources,blockSeconds,danmakuStyle.fps,options.ranges);
    let liveSelection;
    if(live){
      // The first implementation defers any source with multiple codec epochs
      // to the closed-recording path; cached metadata cannot certify it live.
      for(const source of sources){
        const headers=this.store.all('SELECT DISTINCT header FROM chunk_identities WHERE source=?',source.id);
        if(new Set(headers.map(row=>codecHeaderSignature(row.header))).size>1)return {waiting:'codec',live:true,blocks:[],allBlocks};
      }
      const verify=options.verifying;
      const wanted=verify?allBlocks.filter(b=>b.source.id===verify.source.id&&b.startMs===verify.startMs&&b.endMs===verify.endMs):allBlocks;
      if(verify&&!wanted.length)return {waiting:'codec',live:true,blocks:[],allBlocks};
      liveSelection=await liveRenderBlocks(sources,wanted,{...live,blockSeconds,signal:options.signal,rangeStatus:(source,from,to)=>{
        const span=frameSpan(from,to,danmakuStyle.fps);
        return stableSourceRangeStatus(this.store,source,span.from,span.to,{progress:!verify});
      }});
      if(!liveSelection.blocks.length)return {...liveSelection,live:true,allBlocks};
    }
    if(options.ranges && !allBlocks.length)return {blocks:[]};
    const info=await this.media.probeSource(sources[0],sources[0].start,{...options,...(live?{fresh:true}:{})});
    let selected=encoder||await this.encoder(options);
    if(options.cpuCheckpoints&&snapshot.autoPost&&!selected.hardware&&this.media.isRecording?.())selected={...selected,threads:Math.min(2,selected.threads)};
    if(live){
      const pace=live.pace;
      const hardware=selected.hardware===true&&['h264_videotoolbox','h264_nvenc','h264_qsv','h264_amf'].includes(selected.id);
      const software=pace?.mode==='software'&&selected.hardware===false&&selected.id==='libx264'&&this.media.idlePolicy?.threads<=2;
      if(!hardware&&!software||pace&&(pace.mode!==(hardware?'hardware':'software')||
        !Number.isFinite(pace.readRate)||pace.readRate<=0||
        pace.readRate>(live.catchUp===true?(software?3.25:6):(software?2.5:4))||
        !Number.isInteger(pace.maxPixels)||pace.maxPixels<=0||pace.maxPixels>1920*1080))
        return {waiting:'codec',live:true,blocks:[],allBlocks};
    }
    const selectedFont=Object.hasOwn(snapshot,'font')?snapshot.font:this.media.fonts.selected();
    const font=selectedFont?.id?await this.media.fonts.selection(selectedFont.id):selectedFont;
    // Queued jobs own their style. Older jobs keep the previous default;
    // background preparation follows the current settings.
    const highlightStyle=Object.hasOwn(snapshot,'mode')?normalizedHighlightStyle(snapshot.highlightStyle):savedHighlightStyle(this.store),highlighted=snapshot.highlighted||[],messageEdits=snapshot.messageEdits||{};
    const danmakuPerSecond=validateChatRate(snapshot.danmakuPerSecond??chatRate(this.store));
    if(!live&&!Object.hasOwn(snapshot,'linkmicEvents'))await this.store.linkmic?.ensure(id);
    if(live&&!await liveMetadataReady(this.store,sources,options.signal))return {waiting:'metadata',live:true,blocks:[],allBlocks};
    const linkmicEvents=structuredClone(snapshot.linkmicEvents??this.store.linkmic?.events(id)??[]);
    const ranges=options.ranges?.filter(r=>r.selected!==false)??(snapshot.mode?snapshot.ranges:undefined);
    let pictureInfo=info;
    if(sources.length>1&&ranges?.length&&linkmicEvents.some(isRadioStage)){
      const first=ranges.flatMap(range=>availableSegments(sources,range))[0];
      if(first&&first.source.id!==sources[0].id&&linkmicEvents.some(e=>e.source===first.source.id&&e.time<first.to&&e.end>first.from&&isRadioStage(e)))
        pictureInfo=await this.media.probeSource(first.source,first.from,options);
    }
    const {width,height}=exportPictureSize(pictureInfo,sources,linkmicEvents,ranges);
    if(!livePictureFits(live?.pace,info,{width,height,fps:danmakuStyle.fps}))
      return {waiting:'picture-budget',retryAfterMs:30000,live:true,blocks:[],allBlocks};
    const recordingStyle=Object.hasOwn(snapshot,'mode')?normalizedRecordingStyle(snapshot.recordingStyle??originalRecordingStyle()):savedRecordingStyle(this.store);
    const cameraEvents=recordingStyle.cameraPosition==='original'?[]:structuredClone(snapshot.cameraEvents??(Object.hasOwn(snapshot,'mode')?[]:this.store.linkmic?.cameraEvents?.(id)??[]));
    const threads=this.media.idlePolicy?.threads||2;
    const profile={font:font?.id||null,assFontScale:danmakuAssSize(1,font),danmakuStyle,highlightStyle,danmakuPerSecond,version:RENDER_VERSION,width,height,fps:danmakuStyle.fps,encoder:selected,arguments:options.cpuCheckpoints?checkpointEncoderArguments(selected):preparedEncoderArguments(selected,threads),...(options.cpuCheckpoints?{checkpointSeconds:CPU_CHECKPOINT_SECONDS,cleanClock:'output-v1'}:{})};
    if(snapshot.mode!=='clean')profile.danmakuMotion=DANMAKU_MOTION_VERSION;
    if(cameraEvents.length)profile.recordingStyle=recordingStyle;
    let profileHash=hashRender(profile),candidates;
    if(!options.cpuCheckpoints&&snapshot.mode!=='clean'&&selected.id==='libx264'&&selected.hardware===false){
      // A pre-upgrade cache or interrupted job keeps its exact AVC profile.
      // A candidate only selects the format. Every lease still has to match
      // the source bytes, style and comment layout before any frame is used.
      const recovery=snapshot.processingRecovery?.route==='prepared-v9'?snapshot.processingRecovery:null;
      if(!recovery)candidates=await this.media.renderCache?.candidateBlocks?.(id,profileHash);
      if(recovery?recovery.reorderFrames===PREPARED_REORDER:!candidates?.size){
        profile.arguments=preparedEncoderArguments(selected,threads,{compact:true});
        profile.reorderFrames=PREPARED_REORDER;
        profileHash=hashRender(profile);
        candidates=undefined;
      }
    }
    if(!live&&!options.cpuCheckpoints&&blockSeconds===60&&snapshot.mode!=='clean'){
      candidates??=await this.media.renderCache?.candidateBlocks?.(id,profileHash);
      if(candidates?.size)allBlocks=renderBlocks(sources,blockSeconds,danmakuStyle.fps,options.ranges,candidates);
    }
    const gifts=await renderGifts(this.store,snapshot,session,sources,recordingStyle,width,height,{
      signal:options.signal,previous:this.preparationPlans.get(id)?.giftPlan?.deref()
    });
    return {id,session,sources,info,font,gifts,profile,profileHash,linkmicEvents,recordingStyle,cameraEvents,automatic:!!snapshot.autoPost,cpuCheckpoints:!!options.cpuCheckpoints,layout:snapshot.mode==='clean'?[]:await this.layout(id,options.signal,danmakuPerSecond,{width,height,style:danmakuStyle,font,highlightStyle,highlighted,messageEdits,customMessages:snapshot.customMessages||[],legacyPlacement:legacyCommentPlacement(snapshot)}),snapshot:{excluded:new Set(snapshot.excluded||[]),filterLottery:snapshot.filterLottery!==false},blocks:live?liveSelection.blocks:allBlocks,...(live?{live,allBlocks,waiting:liveSelection.waiting,nextEligibleAt:liveSelection.nextEligibleAt,retryAfterMs:liveSelection.retryAfterMs}:{})};
  }
  async sourceFingerprint(source,from,to,subranges) {
    const stable=await stableSourceFingerprint(this.store,source,from,to,subranges);
    if(stable)return stable;
    const current=this.store.get('SELECT * FROM sources WHERE id=?',source.id);
    if(!current||!this.store.session(source.session))throw new Error('素材已删除。');
    const storage=this.store.get('SELECT mode,fingerprint FROM source_storage WHERE source=?',source.id);
    const metadata=[current.id,current.start,current.duration,current.closed,current.pos,current.header,storage?.mode||'chunks'];
    const fields=stat=>['dev','ino','size','mtimeNs','ctimeNs'].map(key=>String(stat[key]));
    if(storage?.mode==='direct') {
      const stat=await fs.lstat(current.path,{bigint:true});if(!stat.isFile()||stat.isSymbolicLink())throw new Error('原片类型发生变化。');
      return hashRender([metadata,current.path,storage.fingerprint,fields(stat)]);
    }
    const first=this.store.get('SELECT seq FROM keyframes WHERE source=? AND time<=? ORDER BY time DESC LIMIT 1',source.id,Math.max(source.start,from-6))||this.store.get('SELECT seq FROM keyframes WHERE source=? ORDER BY time LIMIT 1',source.id);
    if(!first)throw new Error('正在等待可解码关键帧。');
    const rows=this.store.all('SELECT seq,path,bytes FROM chunks WHERE source=? AND seq>=? AND start<=? ORDER BY seq',source.id,first.seq,to+.1);
    const files=[];
    for(const row of rows) {
      const stat=await fs.lstat(row.path,{bigint:true});if(!stat.isFile()||stat.isSymbolicLink())throw new Error('内部片段类型发生变化。');
      files.push([row.seq,row.path,row.bytes,fields(stat)]);
    }
    return hashRender([metadata,files]);
  }
  async spec(plan,block,verifiedSource) {
    const span=frameSpan(block.startMs/1000,block.endMs/1000,plan.profile?.fps);
    const pixels=await this.blockPixels(plan,block,span);
    const sourceFingerprint=verifiedSource??await this.sourceFingerprint(block.source,span.from,span.to);
    return {sessionId:plan.id,sourceId:block.source.id,startMs:block.startMs,endMs:block.endMs,
      sourceFingerprint,profileHash:plan.profileHash,assHash:pixels.assHash,fixedHash:pixels.fixedHash,version:1,
      ...(pixels.originalHash?{originalHash:pixels.originalHash}:{})};
  }
  async blockPixels(plan,block,span) {
    const events=visibleComments(plan.layout,plan.snapshot,span.from,span.to);
    const signatures=[commentSignature(events),blockLinkmicEvents(plan.linkmicEvents,block.source.id,span.from,span.to)];
    const giftSignature=giftBlockSignature(plan.gifts,span.from,span.to);
    if(giftSignature)signatures.push(['gift',giftSignature]);
    // Preserve unrelated blocks. A proven new source uses the original clock
    // for frame-rate conversion across all of its blocks.
    const index=plan.sources?.findIndex(source=>source.id===block.source.id)??-1;
    if(index>=0){
      const source=plan.sources[index],opening=plan.sources[index-1]?.seamToNext;
      const phase=seamFramePhase(plan.sources,source,plan.profile?.fps??60);
      if(Math.abs(phase)>.000001)signatures.push(['seam-rate-phase',phase]);
      if(opening?.next===source.id && block.startMs===Math.round(source.start*1000))signatures.push(['seam-start',opening]);
      for(const prior of clipPreroll(plan.sources,source,span.from)){
        if(prior.to>prior.source.start)signatures.push(['previous-gop',await this.sourceFingerprint(prior.source,Math.max(prior.source.start,prior.to-.001),prior.to)]);
      }
      if(source.seamToNext && block.endMs>=Math.round(source.seamToNext.videoCut*1000))signatures.push(['seam-end-presentation',source.seamToNext]);
    }
    const cameras=blockCameraEvents(plan.cameraEvents,block.source.id,span.from,span.to);if(cameras.length)signatures.push(cameras);
    const fixed=signatures.slice(1),spec={assHash:hashRender(signatures),fixedHash:hashRender(fixed)};
    // A pre-upgrade unedited block can be a donor too. Rebuild its *entire*
    // original key first. Never infer old contents from time or file name.
    const original=this.originalLayouts.get(plan.layout);
    if(original){
      const raw=commentSignature(visibleComments(original,plan.snapshot,span.from,span.to));
      if(raw!==signatures[0])spec.originalHash=hashRender([raw,...fixed]);
    }
    return spec;
  }
  async inspect(file,options={}) {
    const previous=this.encodedInfo.get(file);if(previous)return previous;
    const info=await this.media.probe(file,options);
    this.encodedInfo.set(file,info);while(this.encodedInfo.size>512)this.encodedInfo.delete(this.encodedInfo.keys().next().value);
    return info;
  }
  async renderVideo(plan,source,from,to,file,options={}) {
    try{return (await this.renderSequence(plan,source,[{from,to,file}],options))[0];}
    catch(error){
      if(error.giftStripFailed&&!options.disableGiftStrip){
        this.media.assertExportActive?.();assertRenderActive(options.signal);
        // Optional FFmpeg filters may be absent in a custom build.
        return this.renderVideo(plan,source,from,to,file,{...options,disableGiftStrip:true});
      }
      // An oversized artwork graph is local to this interval, never evidence
      // that the encoder failed. Keep the parent cache key and both neighbors.
      if(!plan.gifts||plan.cleanVideo||error.code!=='EXPORT_OVERLAY_EXPRESSION'||to-from<=2)throw error;
      this.media.assertExportActive?.();assertRenderActive(options.signal);
      if(this.media.closed)throw error;
      return this.renderGiftSlices(plan,source,from,to,file,options);
    }
  }
  async renderGiftSlices(plan,source,from,to,file,options) {
    const m=this.media,fps=plan.profile.fps,span=frameSpan(from,to,fps);
    const cut=span.from+Math.floor(span.frames/2)/fps;
    const operation=m.exportContext?.getStore();
    if(operation)operation.splits=(operation.splits||0)+1;
    const work=await m.temporaryDirectory('bili-export-',plan.id);
    const files=[path.join(work,'a.mp4'),path.join(work,'b.mp4')];
    try{
      const first=await this.renderVideo(plan,source,from,cut,files[0],options);
      const second=await this.renderVideo(plan,source,cut,to,files[1],options);
      if(!first.encodingSignature||first.encodingSignature!==second.encodingSignature)
        throw Object.assign(new Error('礼物分段的编码信息不同。'),{code:'PREP_INCOMPATIBLE'});
      const list="ffconcat version 1.0\nfile a.mp4\nduration "+frameSpan(from,cut,fps).duration+"\nfile b.mp4\n";
      await fs.writeFile(path.join(work,'slices.txt'),list);
      await m.process(['-copyts','-f','concat','-safe','1','-auto_convert','0','-i','slices.txt','-map','0:v:0','-an',
        '-c:v','copy','-video_track_timescale','60000','-movie_timescale','60000','-y',file],
      {cwd:work,signal:options.signal,background:options.background,stage:'mux'});
      const info=await m.probe(file,options);
      if(info.frames!==span.frames||info.audioStreams!==0||info.encodingSignature!==first.encodingSignature||
         !Number.isFinite(info.startTime)||Math.abs(info.startTime)>.00001||
         !Number.isFinite(info.duration)||Math.abs(info.duration-span.duration)>.00002)
        throw Object.assign(new Error('礼物分段合并后帧数、时长或编码不一致。'),{code:'PREP_INCOMPATIBLE'});
      this.encodedInfo.set(file,info);return info;
    }finally{
      for(const piece of files)this.encodedInfo.delete(piece);
      await m.temporaryWorkspaces.finish(work);
    }
  }
  async renderSequence(plan,source,parts,options={}) {
    const m=this.media,fps=plan.profile.fps,spans=parts.map(p=>frameSpan(p.from,p.to,fps));
    const span=frameSpan(parts[0].from,parts.at(-1).to,fps);
    if(!span.frames||spans.some(s=>!s.frames))throw new Error('选段不足一帧。');
    const sourceInfo=source.id===plan.sources[0].id?plan.info:await m.probeSource(source,span.from,{...options,...(plan.live?{fresh:true}:{})});
    if(!livePictureFits(plan.live?.pace,sourceInfo,plan.profile))
      throw Object.assign(new Error('新来源的画面超出录制时处理预算。'),{code:'PREP_PICTURE_BUDGET'});
    const readTo=Math.min(span.to,options.readTo??span.to);
    const input=clipDecodeInput(this.store,plan.sources,[{source,from:span.from,to:readTo}],sourceInfo);
    const {base}=input;
    const workDir=await m.temporaryDirectory('bili-export-',plan.id);
    try {
      assertRenderActive(options.signal);
      const events=plan.cleanVideo?[]:visibleComments(plan.layout,plan.snapshot,span.from,span.to);
      const fontDirectory=plan.cleanVideo?null:await m.fonts.stage(plan.font,workDir);
      const fonts=fontDirectory?':fontsdir='+fontDirectory:'';
      const {width,height,danmakuStyle}=plan.profile;
      const gifts=plan.cleanVideo?null:plan.gifts;
      const window={from:span.from,to:span.to,fps:options.disableGiftStrip?undefined:fps,fontScale:gifts?.style.appearanceVersion?danmakuAssSize(1,plan.font):1};
      const lettering=gifts?giftSubtitles(gifts.track,width,height,gifts.style,window):'';
      const artwork=gifts?await giftArtwork(gifts.track,gifts.icons,width,height,gifts.style,workDir,window):'';
      // Image-backed Super Chats need a lettering pass above the image. The
      // common icon-only case uses one libass pass for chat and gift text.
      const top=lettering&&giftRange(gifts.track,span.from,span.to).some(segment=>segment.items.some(item=>
        item.entry.type==='sc'&&(gifts.style.backgroundKey||gifts.style.tiers?.[item.tier]?.background)));
      if(top)await fs.writeFile(path.join(workDir,'gift.ass'),this.assText([],width,height,plan.font,danmakuStyle)+lettering);
      const subtitles=events.length||(!top&&lettering);
      if(subtitles)await fs.writeFile(path.join(workDir,'part-0.ass'),this.assText(events,width,height,plan.font,danmakuStyle)+(top?'':lettering));
      const geometry=recordingLayoutFilter(blockCameraEvents(plan.cameraEvents,source.id,span.from,span.to),plan.recordingStyle??originalRecordingStyle(),plan.profile.width,plan.profile.height,
        {sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height,from:span.from,to:span.to,fallback:videoGeometryFilter(sourceInfo,plan.profile.width,plan.profile.height)||'null'});
      const labels=(plan.linkmicEvents||[]).filter(e=>e.source===source.id&&e.time<span.to&&e.end>span.from&&hasLinkmicOverlay(e));
      const backdrop=radioBackdropFilter(labels,{from:span.from,to:span.to});
      if(labels.length)await fs.writeFile(path.join(workDir,'names.ass'),linkmicAss(labels,plan.profile.width,plan.profile.height,{from:span.from,to:span.to,sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height}));
      const cards=await avatarFilter(this.store,labels,plan.profile.width,plan.profile.height,workDir,{from:span.from,to:span.to,sourceWidth:sourceInfo.width,sourceHeight:sourceInfo.height});
      const phase=seamFramePhase(plan.sources,source,fps);
      const phasing=Math.abs(phase)>.000001?[`settb=AVTB`,`setpts=PTS+(${phase})/TB`]:[];
      const before=[`setpts=PTS+${base}/TB`,geometry,backdrop,...phasing,'format=yuv420p',`tpad=stop_mode=clone:stop_duration=${plan.cleanVideo?Math.max(.1,2/fps):.1}`,`fps=fps=${fps}:start_time=${span.from}:round=near`].filter(Boolean).join(',');
      const ass=subtitles?'ass=part-0.ass'+fonts:'';
      const after=[cards,labels.length?'ass=names.ass':'',`trim=start=${span.from}:end=${span.to}`,'setpts=PTS-STARTPTS'].filter(Boolean).join(',');
      const chain=[before,ass,artwork,top?'ass=gift.ass'+fonts:'',after].filter(Boolean).join(',');
      const pace=plan.live?.pace;
      const threads=String(options.assisted||pace?1:m.idlePolicy?.threads||2);
      // Limit only input and filter scheduling. Do not change the output
      // encoder arguments or the key used for the post-stop cache lookup.
      const inputRate=pace?['-readrate',String(pace.readRate)]:[];
      let frames=0;const cuts=spans.slice(0,-1).map(s=>(frames+=s.frames));
      // These are local intermediate blocks, read by seeking. Faststart only
      // belongs on the final user MP4; moving every block's mdat adds I/O.
      const reorder=plan.profile.reorderFrames||0;
      // Small AVC sources without input reordering can feed x264 from
      // one decoder. Leave filter and encoder thread budgets unchanged.
      const simpleInput=reorder&&sourceInfo.codec==='h264'&&sourceInfo.pixelFormat==='yuv420p'&&
        sourceInfo.bFrames===0&&sourceInfo.fps<=30&&sourceInfo.width*sourceInfo.height<=1280*720&&width*height<=1280*720;
      // x264 omits decode preroll on a standalone single-frame clip.
      // Restore only that missing DTS lead in encoder ticks. The segment
      // muxer must also leave the first block's negative DTS untouched.
      const tiny=reorder&&span.frames<=reorder?['-bsf:v','setts=pts=PTS:dts=N-'+reorder]:[];
      const output=parts.length===1?[...tiny,...(options.streamable?['-movflags','+faststart']:[]),'-y',parts[0].file]:
        [...(reorder?['-avoid_negative_ts','disabled']:[]),'-force_key_frames',cuts.map(n=>String(n/fps)).join(','),'-f','segment','-segment_frames',cuts.join(','),'-reset_timestamps','1',
          '-segment_format','mp4','-segment_format_options','video_track_timescale=60000:movie_timescale=60000','-y','sequence-%d.mp4'];
      const parallel=ass && !lettering && !artwork && plan.profile.encoder?.hardware && !plan.live && !plan.automatic && source.closed===2 &&
        !labels.length && geometry==='null' && sourceInfo.pixelFormat==='yuv420p' && !phasing.length;
      const simpleGift=!!(artwork&&lettering&&!top&&source.closed===2&&!plan.live&&(plan.preparing||plan.fullExport)&&
        !labels.length&&geometry==='null'&&!phasing.length&&sourceInfo.pixelFormat==='yuv420p');
      const spec=parallel ? {before,ass,after,events,from:span.from,to:span.to,fps,signal:options.signal,
        fullSource:plan.fullExport && !options.background ? sourceInfo : undefined,
        encoder:plan.profile.encoder,width:plan.profile.width,height:plan.profile.height,
        size:danmakuGeometry(plan.profile.height,plan.profile.danmakuStyle).size}
        : simpleGift?{giftLayer:true,fullSource:sourceInfo,encoder:plan.profile.encoder,width,height,fps,signal:options.signal}:null;
      const encode=(graph,parallelAss,assTool)=>{
        assertRenderActive(options.signal);
        const filters=graph ? [...graph,'-map','[danmaku]','-an'] : ['-map','0:v:0','-an','-filter_threads',threads,'-vf',chain];
        const timing=m.exportContext?.getStore()||m.preparationContext?.getStore();
        if(assTool&&simpleGift&&timing)timing.iconRendererCalls=(timing.iconRendererCalls||0)+1;
        // Only a whole unit has a useful completion estimate. A repaired
        // window or a split gift overlay is not the end of its parent.
        const whole=plan.live&&timing?.onLiveFrames&&parts.length===1&&
          span.duration===liveBlockSeconds(plan.live.pace,this.blockSeconds,plan.live.blockSeconds===30);
        const onFrame=whole?frames=>timing.onLiveFrames(frames,span.frames):undefined;
        // A half-second progress interval can miss the last usable sample
        // before stop. Only paced live CPU work needs more frequent reports.
        const report=whole&&pace?.mode==='software'?['-stats_period','0.1']:[];
        if(timing?.onLiveFrames)timing.onLiveFrames(0,span.frames);
        return m.processExportVideo(['-copyts','-fflags','+genpts','-threads',simpleInput?'1':threads,...inputRate,...report,'-f','flv','-i','pipe:0',...filters,
          ...(options.assisted?.arguments??plan.profile.arguments),'-frames:v',String(span.frames),'-r',String(fps),...output],
        {cwd:workDir,parallelAss,assTool,onFrame,input:input.open(options.signal),signal:options.signal,background:options.background,stage:'render'});
      };
      const render=options.assisted?encode(undefined,undefined,options.assisted.tool):renderAss(m,spec,encode);
      await render.catch(error=>{
        if(artwork.startsWith('null[base0];')&&!m.closed&&!options.signal?.aborted&&mediaFailure(error)==='stop'&&
          !['MEDIA_STALLED','EXPORT_CANCELLED','PREP_CANCELLED','ABORT_ERR'].includes(error.code)&&error.name!=='AbortError')error.giftStripFailed=true;
        throw error;
      });
      assertRenderActive(options.signal);
      const infos=[];let signature;
      for(let i=0;i<parts.length;i++){
        const file=parts.length===1?parts[i].file:path.join(workDir,`sequence-${i}.mp4`),info=await m.probe(file,options);
        const invalidClock=reorder?!preparedVideoClock(info,spans[i].frames,fps,reorder):
          (parts.length>1||plan.cpuCheckpoints||plan.live?.pace)&&(!Number.isFinite(info.startTime)||Math.abs(info.startTime)>.00001||!Number.isFinite(info.duration)||Math.abs(info.duration-spans[i].duration)>.00002);
        if(info.codec!=='h264'||info.audioStreams!==0||info.frames!==spans[i].frames||!info.encodingSignature||signature&&signature!==info.encodingSignature||invalidClock||
          (parts.length>1||plan.live?.pace)&&info.bFrames!==reorder)throw new Error('连续分块视频的帧数、时间或编码信息不完整。'+JSON.stringify({block:i,expected:spans[i],actual:info}));
        signature=info.encodingSignature;infos.push(info);
      }
      for(let i=0;i<parts.length;i++){
        if(parts.length>1)await fs.rename(path.join(workDir,`sequence-${i}.mp4`),parts[i].file);
        this.encodedInfo.set(parts[i].file,infos[i]);
      }
      return infos;
    }finally{await m.temporaryWorkspaces.finish(workDir);}
  }
  sequenceAllowed(plan,parts){
    if(plan.gifts||this.media.sequenceRendering===false||!sequenceEligible(plan,parts)||!this.store.all)return false;
    if(parts.some(p=>p.repairSpec||(plan.preparing&&this.media.renderCache?.hasCommentIndex?.(plan.id,p,this.originalLayouts.has(plan.layout)))))return false;
    if((plan.linkmicEvents||[]).some(e=>e.source===parts[0].source.id&&e.time<parts.at(-1).to&&e.end>parts[0].from&&hasLinkmicOverlay(e)))return false;
    const rows=this.store.all('SELECT DISTINCT header FROM chunk_identities WHERE source=?',parts[0].source.id);
    return rows.length>0&&new Set(rows.map(row=>codecHeaderSignature(row.header))).size===1;
  }
  canFinishAfterEdit(id,before,after){
    const current=[...this.operations].find(o=>o.sessionId===id&&o.blocks?.length&&o.plan?.preparing);
    if(!current||current.plan.live||!before||!after)return false;
    // This decides whether to let an already running encoder finish, not
    // whether to admit a cache hit. The full post-render proof still runs.
    const {plan,blocks}=current,duration=danmakuDuration(plan.profile.danmakuStyle);
    for(const block of blocks){
      const from=block.startMs/1000-duration,to=block.endMs/1000+duration;
      const ids=new Set(visibleComments(plan.layout,{filterLottery:false},from,to).map(m=>m.id));
      const affected=edit=>JSON.stringify([edit.ranges,edit.excluded,edit.filterLottery,
        (edit.highlighted||[]).filter(key=>ids.has(key)),
        Object.entries(edit.messageEdits||{}).filter(([key])=>ids.has(key)),
        (edit.customMessages||[]).filter(m=>m.time+duration>from&&m.time<to)]);
      if(affected(before)!==affected(after))return false;
    }
    return true;
  }
  async matchesPreparation(jobs){
    const operation=[...this.operations].find(o=>o.sessionId===jobs[0]?.session&&o.plan&&o.blocks?.length);
    if(!operation)return false;
    const plan=operation.plan;
    // A tiny clip must not wait for a long batch it barely overlaps. Only
    // transfer work fully covered by the requested burned-in outputs.
    if(!operation.blocks.every(b=>jobs.some(job=>job.mode!=='clean'&&job.ranges.some(r=>r.start<=b.startMs/1000+.001&&r.end>=b.endMs/1000-.001))))return false;
    // A zero-cache CPU export has its own foreground encoding budget. Do not
    // divert a large cold job into lower-budget cache rendering just to keep
    // its first background block. Existing cache users keep the same path.
    if(!plan.profile.encoder.hardware){
      const covered=jobs.every(job=>exportSegments(plan.sources,job.ranges,job.scope).every(p=>{
        let cursor=p.from;
        for(const b of operation.blocks.filter(b=>b.source.id===p.source.id).toSorted((a,b)=>a.startMs-b.startMs))
          if(b.startMs/1000<=cursor+.001)cursor=Math.max(cursor,b.endMs/1000);
        return cursor>=p.to-.001;
      }));
      if(!covered&&!await this.media.renderCache.hasReady(plan.id))return false;
    }
    const fresh=await this.describe(plan.id,jobs[0],plan.profile.encoder);
    for(const block of operation.blocks)if(hashRender(await this.spec(plan,block))!==hashRender(await this.spec(fresh,block)))return false;
    return this.operations.has(operation);
  }
  renderInputToken(id,block) {
    const to=block.endMs/1000;
    const stamp=this.store.get('SELECT COUNT(*) AS count,COALESCE(MAX(rowid),0) AS last FROM danmaku WHERE session=? AND time<?',id,to);
    const flags=this.store.all('SELECT f.message,f.reason FROM danmaku_filters f JOIN danmaku d ON d.id=f.message WHERE d.session=? AND d.time<? ORDER BY f.message',id,to);
    const edit=this.store.edit(id);
    return hashRender([stamp,this.store.layoutVersion?.(id,true),this.store.get('PRAGMA data_version').data_version,flags,[...(edit.excluded||[])].sort(),edit.filterLottery!==false,[...(edit.highlighted||[])].sort(),savedHighlightStyle(this.store),messageEditsKey(edit.messageEdits),edit.customMessages||[],savedDanmakuStyle(this.store),chatRate(this.store),this.media.fonts.selected()?.id||null,
      blockLinkmicEvents(this.store.linkmic?.events(id)||[],block.source.id,block.startMs/1000,to),savedRecordingStyle(this.store),
      blockCameraEvents(this.store.linkmic?.cameraEvents?.(id)||[],block.source.id,block.startMs/1000,to)]);
  }
  async acquire(plan,block,options={},knownSpec) {
    const spec=knownSpec??await this.spec(plan,block),cache=this.media.renderCache,span=frameSpan(block.startMs/1000,block.endMs/1000,plan.profile?.fps);
    let lease=await cache.acquire(spec);if(lease)return {...lease,spec};
    const windows=commentWindows(plan,spec);
    let patch,verified;
    lease=await cache.build(spec,async(file,{signal}={})=>{
      try{
        if(options.render)await options.render(file,{signal});
        else {
          const setup={...options,signal:signal||options.signal};
          if(windows)patch=await repairCommentBlock(this,plan,block,spec,file,setup,windows);
          if(!patch)await this.renderVideo(plan,block.source,block.startMs/1000,block.endMs/1000,file,setup);
        }
        verified=this.encodedInfo.get(file);
      }finally{this.encodedInfo.delete(file);}
    },
      {signal:options.signal,commentWindows:windows,estimatedBytes:Math.ceil((block.endMs-block.startMs)/1000*2*1024*1024),verifySource:async()=>{
        if(await this.sourceFingerprint(block.source,span.from,span.to)!==spec.sourceFingerprint)return false;
        if(options.canPublish && !options.canPublish())return false;
        if(!plan.preparing)return true;
        // Verify against the canonical layout. Ordinary appends can extend its
        // checkpoint; late arrivals and rule changes force a full rebuild.
        const before=this.renderInputToken(plan.id,block);
        const fresh=await this.describe(plan.id,this.store.edit(plan.id),plan.profile.encoder,{...options,live:plan.live,verifying:block});
        if(fresh.waiting&&!fresh.profile)return fresh.waiting==='metadata'?{pending:true}:false;
        const current=await this.spec(fresh,block);
        return before===this.renderInputToken(plan.id,block)&&hashRender(current)===hashRender(spec);
      }});
    // Only carry a probe across the verified private copy made by this
    // producer. Another process, a pending file or an old cache must be
    // inspected normally. Cache ownership and file checks still run on hits.
    if(verified&&lease.file){
      this.encodedInfo.set(lease.file,verified);
      while(this.encodedInfo.size>512)this.encodedInfo.delete(this.encodedInfo.keys().next().value);
    }
    if(patch){
      const operation=this.media.preparationContext?.getStore()||this.media.exportContext?.getStore();
      if(operation){
        operation.patchCount=(operation.patchCount||0)+1;
        operation.patchSeconds=(operation.patchSeconds||0)+patch.renderedSeconds;
      }
    }
    return {...lease,spec,...(patch?{patch}:{})};
  }
  async prepareNext(id,{signal,onProgress,live,automatic,ranges}={}) {
    assertRenderActive(signal);
    const empty={done:true,preparedSeconds:0,totalSeconds:0,bytes:0};
    if(ranges && !ranges.some(range=>range.selected!==false)){
      this.preparationPlans.delete(id);return empty;
    }
    const operation={sessionId:id},leases=[];this.operations.add(operation);
    try {
      const plan=await this.describe(id,this.store.edit(id),null,{signal,background:true,live,ranges});
      if(!plan.profile&&plan.waiting)return {done:false,preparedSeconds:0,totalSeconds:(plan.allBlocks||[]).reduce((sum,b)=>sum+(b.endMs-b.startMs)/1000,0),bytes:0,waiting:plan.waiting,live:true,retryAfterMs:plan.retryAfterMs||10000,...(plan.waiting==='tail'&&plan.nextEligibleAt!==undefined?{nextEligibleAt:plan.nextEligibleAt}:{})};
      if(ranges && !plan.blocks.length){this.preparationPlans.delete(id);return empty;}
      plan.preparing=true;operation.plan=plan;
      const seconds=block=>frameSpan(block.startMs/1000,block.endMs/1000,plan.profile?.fps).duration;
      const totalSeconds=(plan.allBlocks||plan.blocks).reduce((sum,b)=>sum+seconds(b),0);
      const cache=this.media.renderCache;
      let state=this.preparationPlans.get(id);
      // With no eviction budget, a closed recording needs one inventory and
      // one final proof. Each newly encoded range still verifies its own source,
      // layout and cache lease before publication.
      const incremental=!live&&cache.maxBytes===Infinity;
      const intervals=preparationIntervals(plan,!!ranges);
      const scope=ranges?hashRender(intervals.map(({source,from,to})=>[source.id,from,to])):null;
      const sourceShape=incremental?hashRender(plan.sources.map(s=>[s.id,s.path,s.start,s.duration,s.pos,s.closed,s.header,s.seamToNext])):null;
      const resume=incremental&&state?.missing.length&&state.scope===scope&&state.sourceShape===sourceShape&&state.layout===plan.layout&&state.revision===cache.revision;
      const fingerprints=resume?state.fingerprints:[],inventory=new Map();
      if(live){
        // Use the exact per-block overlay key including seam phases, late
        // comments and gift artwork. Never hash the same whole timeline again.
        let turn=performance.now();
        for(const block of plan.blocks){
          if(performance.now()-turn>6){await yieldTurn();turn=performance.now();}
          assertRenderActive(signal);
          const span=frameSpan(block.startMs/1000,block.endMs/1000,plan.profile.fps);
          const pixels=await this.blockPixels(plan,block,span);
          block.progressStamp=hashRender([block.source.id,block.startMs,block.endMs,block.progressStamp,pixels]);
          fingerprints.push(block.progressStamp);
        }
      }else if(!resume){
        const bySource=!ranges&&intervals.length&&plan.blocks.length>1?Map.groupBy(plan.blocks,b=>b.source.id):null;
        for(const {source,from,to} of intervals){
          assertRenderActive(signal);
          const children=bySource?.get(source.id)?.map(block=>({block,...frameSpan(block.startMs/1000,block.endMs/1000,plan.profile?.fps)}));
          fingerprints.push(await this.sourceFingerprint(source,from,to,children));
          if(children)for(const child of children)if(child.fingerprint)inventory.set(child.block,child.fingerprint);
        }
      }
      const signature=live?hashRender(['live',scope,plan.profileHash,fingerprints]):
        hashRender([scope,plan.profileHash,[...plan.snapshot.excluded].sort(),plan.snapshot.filterLottery,
          plan.linkmicEvents,fingerprints,null,this.blockSeconds,plan.cameraEvents,plan.gifts?.stamp]);
      const pinReady=async entries=>{
        const unavailable=new Set();
        for(const ready of entries) {
          assertRenderActive(signal);const lease=await cache.acquire(ready.spec);
          if(lease)leases.push(lease);
          else unavailable.add(ready);
        }
        if(unavailable.size){
          state.ready=state.ready.filter(ready=>!unavailable.has(ready));
          for(const ready of unavailable){state.missing.push(ready.block);state.preparedSeconds-=seconds(ready.block);state.bytes-=ready.bytes;}
        }
      };
      // A growing source never reports "done". Its previous verified rows
      // are provisional scheduling hints only. Audit one old range per turn
      // and always verify new candidates, writes and the entire final export.
      const previous=live&&state?.live&&state.revision===cache.revision?state:null;
      const audit=previous?.ready.length?previous.ready[previous.cursor%previous.ready.length]:null;
      if(audit){
        const {block,spec}=audit,span=frameSpan(block.startMs/1000,block.endMs/1000,plan.profile.fps);
        if(await this.sourceFingerprint(block.source,span.from,span.to)!==spec.sourceFingerprint)state=null;
      }
      let deferredReady;
      if(!state||state.signature!==signature||state.sourceShape!==sourceShape||(!live&&state.layout!==plan.layout)||state.revision!==cache.revision) {
        const retained=state&&previous?new Map(previous.ready.map(row=>[row.block.progressStamp,row])):null;
        state={signature,scope,sourceShape,fingerprints,layout:plan.layout,preparedSeconds:0,totalSeconds,bytes:0,missing:[],ready:[],
          ...(live?{live:true,cursor:previous?.cursor??0}:{})};
        const candidates=live?await cache.candidateBlocks?.(id,plan.profileHash):null;
        for(const block of plan.blocks) {
          assertRenderActive(signal);
          const prior=block.progressStamp&&retained?.get(block.progressStamp);
          if(prior&&prior.spec.profileHash===plan.profileHash){
            state.preparedSeconds+=seconds(block);state.bytes+=prior.bytes;state.ready.push({...prior,block});
            continue;
          }
          if(candidates&&!candidates.has(block.source.id+':'+block.startMs+':'+block.endMs)){
            state.missing.push(block);continue;
          }
          const spec=await this.spec(plan,block,inventory.get(block)),lease=await cache.acquire(spec);
          if(lease){state.preparedSeconds+=seconds(block);state.bytes+=lease.bytes;leases.push(lease);state.ready.push({block,spec,bytes:lease.bytes});}
          else state.missing.push(block);
        }
        if(retained)await pinReady(state.ready.filter(r=>retained.get(r.block.progressStamp)?.spec===r.spec&&
          (cache.maxBytes!==Infinity||r.spec===audit?.spec)));
        state.revision=cache.revision;this.preparationPlans.delete(id);this.preparationPlans.set(id,state);
        while(this.preparationPlans.size>2)this.preparationPlans.delete(this.preparationPlans.keys().next().value);
      } else if(resume)deferredReady=state.ready.length;
      else await pinReady(live&&cache.maxBytes===Infinity?(audit?[audit]:[]):state.ready);
      if(live&&audit){
        // Freeze the size of a sweep. Newly appended blocks must not cause
        // the audit cursor to follow the newest minute forever.
        const limit=previous.auditLimit||previous.ready.length;
        state.cursor=state.cursor+1<limit?state.cursor+1:0;
        state.auditLimit=state.cursor?limit:0;
      }
      // A new block can reuse layout only after checking the full input
      // stamp. Do not keep large timelines alive under memory pressure.
      if(!live&&plan.gifts)state.giftPlan=new WeakRef(plan.gifts);
      const report=()=>({preparedSeconds:state.preparedSeconds,totalSeconds,bytes:state.bytes});
      onProgress?.(report());
      const beforeBatch=state.preparedSeconds;
      if(state.missing.length) {
        const media=this.media,policy=media.idlePolicy,decision=live||(automatic&&media.isRecording?.())?{concurrency:1,reason:'live-recording'}:policy?await policy.choose(id,signature,plan,state.missing,cache):{concurrency:1};
        const timing=media.preparationContext?.getStore();if(timing)timing.policy={...decision,...(plan.live?.pace??{})};
        let batch=state.missing.slice(0,decision.concurrency);
        const adjacent=state.missing.slice(0,2).map(b=>({...b,from:b.startMs/1000,to:b.endMs/1000}));
        const sequenceBytes=adjacent.reduce((sum,p)=>sum+Math.ceil((p.to-p.from)*2*1024**2),0);
        const cacheUsed=cache.maxBytes===Infinity?0:[...(cache.entries?.values()||[])].reduce((sum,e)=>sum+e.bytes,0);
        if(!live&&!automatic&&decision.concurrency===1&&!['last-block','cache-budget','disk-pressure','memory-pressure','small-device','resources-unavailable'].includes(decision.reason)&&
          this.sequenceAllowed(plan,adjacent)&&cacheUsed+(cache.reserved||0)+sequenceBytes<=cache.maxBytes)batch=state.missing.slice(0,2);
        operation.blocks=batch;
        const started=performance.now();
        const waitBefore=Object.values(timing?.stages||{}).reduce((sum,stage)=>sum+stage.waitMs,0);
        const run=async(blocks,capacity)=>{
          const revision=cache.revision,controller=new AbortController(),batchSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
          let firstError;
          const work=async()=>{
            // Acquire protects disk reservations and finished-block leases.
            // Abort siblings on error, but never release their workspaces or
            // current-plan pins before every child process has actually closed.
            const parts=blocks.map(b=>({...b,from:b.startMs/1000,to:b.endMs/1000}));
            const sequence=capacity===1&&this.sequenceAllowed(plan,parts)?renderRendezvous(parts.length,async(files,signal)=>{
              const selected=parts.flatMap((p,i)=>files[i]?[{...p,file:files[i]}]:[]);
              try{if(selected.length)await this.renderSequence(plan,selected[0].source,selected,{signal,background:true});}
              catch(error){assertRenderActive(signal);this.media.assertExportActive?.();if(this.media.closed||mediaFailure(error)==='action')throw error;
                for(const p of selected)await this.renderVideo(plan,p.source,p.from,p.to,p.file,{signal,background:true});}
            }):null;
            const results=await Promise.allSettled(blocks.map(async(block,index)=>{
              try{const lease=await this.acquire(plan,block,{signal:batchSignal,background:true,...(sequence?{render:(file,options)=>sequence.render(index,file,options)}:{})});sequence?.skip(index);leases.push(lease);return {block,lease,spec:lease.spec??await this.spec(plan,block)};}
              catch(error){firstError??=error;controller.abort();sequence?.stop(error);throw error;}
            }));
            await sequence?.settle();
            let completed=0;
            for(const result of results)if(result.status==='fulfilled'){
              const {block,lease,spec}=result.value;state.preparedSeconds+=seconds(block);state.bytes+=lease.bytes;
              state.missing.splice(state.missing.indexOf(block),1);state.ready.push({block,spec,bytes:lease.bytes});completed++;
            }
            // Revisions created only by this batch retain the cursor. Any
            // concurrent eviction/change causes a fresh scan next turn.
            if(cache.revision>=revision&&cache.revision<=revision+completed)state.revision=cache.revision;
            onProgress?.(report());
            return {firstError,failed:blocks.filter(block=>state.missing.includes(block))};
          };
          return media.withBackgroundBatch?media.withBackgroundBatch(capacity,work):work();
        };
        const result=await run(batch,decision.concurrency);
        if(result.firstError){
          // The same encoder/profile is retained on serial recovery. Completed
          // siblings stay valid; a cancelled/incomplete block is never a hit.
          if(decision.concurrency===2&&!signal?.aborted&&!media.closed&&!['PREP_SPACE','PREP_STALE','PREP_CANCELLED'].includes(result.firstError.code)){
            if(policy)policy.state(id,signature).decision='serial';
            for(const block of result.failed){const retry=await run([block],1);if(retry.firstError)throw retry.firstError;}
            if(timing)timing.policy={...decision,decision:'serial',reason:'parallel-failed'};
          }else throw result.firstError;
        }else {
          const elapsed=performance.now()-started,wait=Object.values(timing?.stages||{}).reduce((sum,stage)=>sum+stage.waitMs,0)-waitBefore;
          if(!live&&!signal?.aborted&&wait<Math.max(50,elapsed*.05)&&!['short-block','last-block'].includes(decision.reason))policy?.observe(id,signature,decision,batch.reduce((sum,block)=>sum+seconds(block),0),elapsed);
          if(!live&&timing&&policy?.last)timing.policy={...policy.last};
        }
        assertRenderActive(signal);
        if(incremental&&!state.missing.length&&state.revision===cache.revision){
          // Files/sidecars can also change outside the process, without a cache
          // revision. Audit the complete source and released leases before ready.
          for(const [i,{source,from,to}] of intervals.entries()){
            assertRenderActive(signal);
            if(await this.sourceFingerprint(source,from,to)!==fingerprints[i]){
              this.preparationPlans.delete(id);return {done:false,preparedSeconds:0,totalSeconds,bytes:0};
            }
          }
          if(deferredReady)await pinReady(state.ready.slice(0,deferredReady));
        }
      }
      if(!state.missing.length)delete state.giftPlan;
      if(live){
        // Only complete, selected blocks with a stable codec and index reached
        // this inventory. The open tail is never backlog, even in a long take.
        const pendingSeconds=state.missing.length*liveBlockSeconds(plan.live.pace,this.blockSeconds,plan.live.blockSeconds===30);
        const completedSeconds=state.preparedSeconds-beforeBatch;
        return {done:false,...report(),live:true,pendingSeconds,completedSeconds,
          ...(!state.missing.length?{waiting:plan.waiting||'tail',retryAfterMs:plan.retryAfterMs||10000,
            ...(plan.waiting==='tail'&&plan.nextEligibleAt!==undefined?{nextEligibleAt:plan.nextEligibleAt}:{})}:{})};
      }
      return {done:!state.missing.length&&state.revision===cache.revision&&this.preparationPlans.get(id)===state,...report()};
    }catch(error){
      if(live&&error.code==='PREP_PICTURE_BUDGET'){
        const progress=this.preparationPlans.get(id);
        return {done:false,preparedSeconds:progress?.preparedSeconds||0,totalSeconds:progress?.totalSeconds||0,
          bytes:progress?.bytes||0,live:true,waiting:'picture-budget',retryAfterMs:30000};
      }
      if(live&&['PREP_STALE','PREP_SOURCE_STALE','PREP_PENDING'].includes(error.code)){
        if(error.code!=='PREP_PENDING')this.preparationPlans.delete(id);
        return {done:false,preparedSeconds:0,totalSeconds:0,bytes:0,live:true,
          waiting:error.code==='PREP_SOURCE_STALE'?'codec':'metadata',retryAfterMs:10000,stale:error.code!=='PREP_PENDING'};
      }
      throw error;
    }finally{try{for(const lease of leases)await lease.release();}finally{this.operations.delete(operation);}}
  }
  async foregroundParts(plan,segments,leases,prepareSelected) {
    if(plan.cpuCheckpoints)return segments.flatMap(segment=>checkpointSpans(segment.from,segment.to,plan.profile.fps).map(span=>({...span,source:segment.source})));
    const cold=segment=>balancedSpans(segment.from,segment.to,plan.profile?.fps,
      plan.automatic&&plan.profile.encoder.hardware&&plan.profile.encoder.maxSessions!==1).map(span=>({...span,source:segment.source}));
    // No cache inventory means no per-block lookup. exportWorkspace still
    // authenticates the full input and no checkpoint checks are skipped.
    if(plan.resumeCooperative||plan.fullExport&&!prepareSelected&&await this.media.renderCache?.emptySession?.(plan.id))
      return segments.flatMap(cold);
    const result=[];
    let currentPreparation;
    for(const segment of segments) {
      const partition=splitForCache(segment,plan.blocks);let hits=0;
      for(let i=0;i<partition.length;i++) {
        const part=partition[i];if(!frameSpan(part.from,part.to,plan.profile?.fps).frames)continue;
        const spec = await this.spec(plan,part);
        let lease = await this.media.renderCache.acquire(spec);
        if (!lease && prepareSelected?.()) {
          try {
            const signal = this.media.exportSignal();
            // An export can carry older styles or a clip-only camera snapshot.
            // Persist a whole block only when the saved material agrees.
            currentPreparation ??= await this.describe(plan.id,this.store.edit(plan.id),plan.profile.encoder,{signal});
            currentPreparation.preparing = true;
            const currentSpec = await this.spec(currentPreparation,part);
            if (hashRender(currentSpec) === hashRender(spec) && prepareSelected())
              lease = await this.acquire(currentPreparation,part,{signal,canPublish:prepareSelected},currentSpec);
          } catch (error) {
            this.media.assertExportActive();
            if (this.media.closed || !['PREP_SPACE','PREP_STALE','PREP_PATH','PREP_PENDING'].includes(error.code)) throw error;
            // This optional block cannot be saved. Continue the requested
            // export with available cached parts and ordinary foreground work.
            prepareSelected = null;
          }
        }
        if(!lease){
          // Keep canonical boundaries if this is an edit to a prepared block.
          if(part.complete&&this.media.renderCache.commentSources?.(spec).length){part.repairSpec=spec;hits++;}
          continue;
        }
        if(part.complete){leases.push(lease);part.file=lease.file;part.cached=true;if(lease.patch)part.patch=lease.patch;hits++;continue;}
        let retained=false;
        try{
          const info=await this.inspect(lease.file);let index=this.sliceIndexes.get(lease.file);
          if(index===undefined){
            const {fps,reorderFrames=0}=plan.profile;
            index=info.bFrames===reorderFrames?cachedVideoIndex(info,await this.media.probePackets(lease.file),fps,reorderFrames):null;
            this.sliceIndexes.set(lease.file,index);while(this.sliceIndexes.size>8)this.sliceIndexes.delete(this.sliceIndexes.keys().next().value);
          }
          const pieces=index&&splitCachedVideo({...part,cacheFile:lease.file},index,plan.profile.fps);
          if(pieces){leases.push(lease);retained=true;partition.splice(i,1,...pieces);i+=pieces.length-1;hits++;}
        }catch(error){this.media.assertExportActive?.();if(this.media.closed)throw error;}
        finally{if(!retained)await lease.release();}
      }
      // A completely cold interval can be balanced without disturbing the
      // canonical boundaries of any existing sixty-second cache blocks.
      result.push(...(hits?partition:cold(segment)));
    }
    return result.filter(part=>frameSpan(part.from,part.to,plan.profile?.fps).frames>0);
  }
  async renderForegroundParts(plan,parts,workDir,{onProgress,checkpoint,overlap}={}) {
    const prepared=parts.map((part,index)=>({...part,file:part.file||path.join(workDir,`part-${index}${plan.cleanVideo?'-danmaku':''}.mp4`),duration:frameSpan(part.from,part.to,plan.profile?.fps).duration}));
    const missing=prepared.filter(part=>!part.cached),cachedDuration=prepared.filter(part=>part.cached).reduce((sum,part)=>sum+part.duration,0),completedParts=new Set();
    const capacity=await foregroundRenderConcurrency(plan,missing,{recording:this.media.isRecording?.()===true,
      resources:this.media.idlePolicy?.resources,power:plan.power});
    const assist=capacity>=2?plan.assist:null;
    const extra=!assist&&capacity===2&&plan.automatic?await automaticExtraWorkers(this.media,plan,parts):undefined;
    const spare=capacity===1?await preparedCpuWorker(this.media,plan,parts):null;
    const concurrency=spare?2:assist?Math.max(3,capacity):extra?4:plan.automatic?Math.min(2,capacity):capacity;
    let reported=0;
    const progress=value=>{reported=Math.max(reported,value);onProgress?.(reported);};
    const renderAttempt=async concurrency=>{
      const pending=missing.filter(part=>!completedParts.has(part)),remaining=[];
      for(let i=0;i<pending.length;i++){
        const pair=pending.slice(i,i+2);
        // Hardware foreground batching was slower in the local ABBA check.
        // Keep its independent bounded workers; idle preparation may batch.
        if(concurrency===1&&!plan.cpuCheckpoints&&!plan.profile.encoder.hardware&&this.sequenceAllowed(plan,pair)){remaining.push(pair);i++;}else remaining.push([pending[i]]);
      }
      const controller=new AbortController();let cursor=0,completed=cachedDuration+[...completedParts].reduce((sum,part)=>sum+part.duration,0),firstError;
      progress(completed);
      // Hardware takes blocks in chronological order. One optional software
      // worker takes them backwards from just before the mux tail. This
      // keeps its output contiguous and leaves the final pipe on hardware.
      const reference=assist&&concurrency>=3?Promise.withResolvers():null;
      const reserve=overlap?prepared.length-overlap.gate:2;
      let handoff=reference&&Promise.withResolvers();
      if(reference)controller.signal.addEventListener('abort',()=>{
        reference.resolve(null);handoff.resolve();
      },{once:true});
      const worker=async(_,slot)=>{
        const cpu=reference&&slot===concurrency-1,secondCpu=spare&&slot===1;
        const anchor=cpu?await reference.promise:null;
        if(cpu&&!anchor)return;
        while(!controller.signal.aborted) {
          let unit;
          try {
            if(this.media.closed)throw new Error('视频服务已关闭。');
            if(cursor<remaining.length&&(slot>=2&&extra&&!(await extra())||secondCpu&&!(await spare('next')))){
              const operation=this.media.exportContext?.getStore();
              if(operation)operation.reducedParallelism=true;
              return;
            }
            if(cpu){
              if(remaining.length-cursor<=reserve)return;
              const next=handoff.promise,admitted=await assist.permit('next');
              if(admitted===null){
                if(!controller.signal.aborted&&remaining.length-cursor>reserve)await next;
                continue;
              }
              if(!admitted){
                const op=this.media.exportContext?.getStore();
                if(op)op.reducedParallelism=true;
                return;
              }
              // Do not let a slow software block delay prefix muxing. Keep
              // the CPU output contiguous even after a thread downgrade.
              const tail=assist.permit.threads===1?5:assist.permit.threads===2?2:0;
              if(remaining.length-cursor<=reserve+tail)return;
            }
            if(controller.signal.aborted||cursor>=remaining.length||cpu&&remaining.length-cursor<=reserve)return;
            unit=cpu?remaining.splice(remaining.length-reserve-1,1)[0]:remaining[cursor++];
            const renderUnit=async()=>{
            if(unit.length>1){
              try{await this.renderSequence(plan,unit[0].source,unit,{signal:controller.signal});}
              catch(error){this.media.assertExportActive?.();assertRenderActive(controller.signal);if(this.media.closed||mediaFailure(error)==='action'||mediaFailure(error)==='temporary')throw error;
                for(const part of unit)await this.renderVideo(plan,part.source,part.from,part.to,part.file,{signal:controller.signal});}
              assertRenderActive(controller.signal);
              return;
            }
            const part=unit[0],renderOptions={signal:controller.signal,...(overlap&&prepared[overlap.gate]===part?{streamable:true}:{}),...(part.readTo===undefined?{}:{readTo:part.readTo})};
            this.encodedInfo.delete(part.file);
            if(cpu)return renderAssisted(this,plan,part,anchor,renderOptions);
            if(secondCpu)return renderPreparedCpu(this,plan,part,renderOptions,spare);
            if(part.reuse){
              try{
                const r=part.reuse,{fps,reorderFrames=0}=plan.profile;
                // -t compares decode timestamps and would copy the next IDR
                // plus its preroll. Count complete packets from the key instead.
                const limit=reorderFrames?['-frames:v',String(r.frames)]:['-t',String(r.to-r.from)];
                await this.media.process(['-ss',String(r.from),'-i',r.file,...limit,'-map','0:v:0','-an','-c:v','copy',
                  '-video_track_timescale','60000','-movie_timescale','60000','-movflags','+faststart','-y',part.file],{signal:controller.signal,stage:'copy'});
                const info=await this.inspect(part.file);
                if(info.frames!==r.frames||info.bFrames!==reorderFrames||!Number.isFinite(info.startTime)||!Number.isFinite(info.duration)||Math.abs(info.startTime)>.00001||
                  Math.abs(info.duration-(r.to-r.from))>.00001||info.encodingSignature!==r.signature||
                  reorderFrames&&!cachedVideoIndex(info,await this.media.probePackets(part.file,{signal:controller.signal}),fps,reorderFrames))
                  throw new Error('缓存裁剪的帧数、时间或编码签名不一致。');
                part.reusedSlice=true;
              }catch(error){
                this.media.assertExportActive?.();assertRenderActive(controller.signal);if(this.media.closed||mediaFailure(error)==='action'||mediaFailure(error)==='temporary')throw error;
                this.encodedInfo.delete(part.file);part.reuseFallback=error.message;
                await this.renderVideo(plan,part.source,part.from,part.to,part.file,renderOptions);
              }
            }else{
              const patch=part.repairSpec&&await repairCommentBlock(this,plan,part,part.repairSpec,part.file,renderOptions);
              if(patch)return {patch};
              await this.renderVideo(plan,part.source,part.from,part.to,part.file,renderOptions);
            }
            };
            const outcome=checkpoint?await checkpoint.run(hashRender(unit.map(p=>[p.source.id,p.from,p.to,path.basename(p.file)])),renderUnit,unit.map(p=>path.basename(p.file))):await renderUnit();
            if(outcome?.patch)unit[0].patch=outcome.patch;
            if(outcome?.assisted)unit[0].assisted=true;
            if(reference&&!cpu){
              reference.resolve(this.encodedInfo.get(unit[0].file));
              handoff.resolve();handoff=Promise.withResolvers();
            }
            assertRenderActive(controller.signal);for(const part of unit){completedParts.add(part);completed+=part.duration;}progress(completed);
            overlap?.beginPrefix(prepared,completedParts);
          }catch(error){
            if((cpu||secondCpu)&&unit&&error.code==='COOPERATIVE_MISS'&&!controller.signal.aborted){
              const op=this.media.exportContext?.getStore();
              if(op){if(secondCpu)op.reducedParallelism=true;else op.assistFallback=error.reason;}
              remaining.splice(cursor,0,unit);
              return;
            }
            firstError??=error;controller.abort();throw error;
          }
        }
      };
      const results=await Promise.allSettled(Array.from({length:Math.min(concurrency,Math.max(1,remaining.length))},worker));
      const failed=firstError||results.find(result=>result.status==='rejected')?.reason;
      if(failed)throw failed;
      // Even if a late CPU miss returned after both hardware slots had
      // drained, there is still one ordinary worker to claim its block.
      if(cursor<remaining.length)await worker(null,0);
      let signature;
      const files=[],{fps,reorderFrames}=plan.profile;
      // Snapshot hits before probing any misses. A new insertion could
      // otherwise evict the next item, forcing a probe for every block.
      const previous=reorderFrames&&prepared.map(part=>this.encodedInfo.get(part.file));
      for(const [i,part] of prepared.entries()) {
        if(this.media.closed)throw new Error('视频服务已关闭。');
        const info=previous?.[i]||await this.inspect(part.file);
        if(!info.encodingSignature||signature&&signature!==info.encodingSignature||
          reorderFrames&&(info.audioStreams!==0||!preparedVideoClock(info,Math.round(part.duration*fps),fps,reorderFrames)))
          throw Object.assign(new Error('缓存视频编码参数不同，将使用常规导出。'),{code:'PREP_INCOMPATIBLE'});
        signature=info.encodingSignature;
        // The shared probe cache holds only 512 entries. Keep this job's
        // checked format until muxing even for thousands of short blocks.
        // A one- or two-picture standalone CPU file can omit the usual
        // negative DTS. Remember this even when resuming older checkpoints.
        const tiny=plan.cpuCheckpoints&&info.bFrames>0&&info.frames<=info.bFrames;
        files.push({file:part.file,duration:part.duration,...(reorderFrames?{verified:info}:{}),
          ...(tiny?{shortClock:{fps,lead:info.bFrames}}:{})});
      }
      return files;
    };
    const result=files=>{
      const repairs=prepared.filter(p=>p.patch),operation=this.media.exportContext?.getStore();
      if(operation&&prepared.some(p=>p.assisted)){
        const assisted=prepared.filter(p=>p.assisted);
        operation.assistedBlocks=assisted.length;
        operation.assistedSeconds=assisted.reduce((sum,p)=>sum+p.duration,0);
      }
      if(operation&&repairs.length){
        operation.patchCount=repairs.length;
        operation.patchSeconds=repairs.reduce((sum,p)=>sum+p.patch.renderedSeconds,0);
      }
      return {files,reused:prepared.filter(p=>p.cached||p.reusedSlice).length,
        reusedSeconds:prepared.reduce((sum,p)=>sum+(p.patch?.reusedSeconds??(p.cached||p.reusedSlice?p.duration:0)),0),
        renderedSeconds:prepared.reduce((sum,p)=>sum+(p.patch?.renderedSeconds??(p.cached||p.reusedSlice?0:p.duration)),0)};
    };
    const cannotRetry=error=>this.media.closed||error?.name==='AbortError'||
      ['PREP_INCOMPATIBLE','EXPORT_CANCELLED','PREP_CANCELLED','ABORT_ERR','EXPORT_OVERLAY_EXPRESSION','CAMERA_LAYOUT_COMPLEX',avatarBudgetExceeded].includes(error?.code)||['action','temporary'].includes(mediaFailure(error));
    const attempt=capacity=>this.media.withForegroundBatch?this.media.withForegroundBatch(capacity,()=>renderAttempt(capacity)):renderAttempt(capacity);
    try{return {...result(await attempt(concurrency)),workers:concurrency};}
    catch(error) {
      this.media.assertExportActive?.();
      if(concurrency===1||cannotRetry(error))throw error;
      // The first attempt has fully settled, including aborted siblings. A
      // busy GPU may still support two sessions, or one. Keep completed blocks.
      for(const capacity of concurrency>2?[2,1]:[1]) {
        try{return {...result(await attempt(capacity)),workers:capacity,parallelRetry:true,serialRetry:capacity===1,serialReason:error.message};}
        catch(retry){
          this.media.assertExportActive?.();
          if(cannotRetry(retry))throw retry;
          if(capacity===1){if(plan.profile.encoder.hardware)retry.hardwareEncoderFailure=true;throw retry;}
        }
      }
    }
  }
  async audio(segments,plan,workDir,job,checkpoint) {
    let infos=await Promise.all(segments.map(({source,from})=>source.id===plan.sources[0].id?plan.info:this.media.probeSource(source,from)));
    if(infos.every(info=>info.audioStreams===0))return null;
    if(!job.audioStreamCopyFallback&&plan.sourceExport?.canCopyStreams){
      try{
        const copied=await copyFullAudio(this.media,plan.sourceExport,plan.profile.fps,workDir);
        if(copied){job.audioStreamCopy=true;return copied;}
      }catch(error){
        this.media.assertExportActive?.();if(this.media.closed||['action','temporary'].includes(mediaFailure(error)))throw error;
        if(error.code!=='AUDIO_COPY_UNSAFE'&&!/AAC|音轨|拼接|音频|视频处理失败/.test(error.message))throw error;
        job.audioCopyFallback=error.message;
      }
    }
    const single=segments[0],base=seekBase(this.store,single.source.id,single.from);
    if(!job.audioCopyFallback&&!job.audioStreamCopyFallback&&(plan.sourceExport?.canCopyStreams??true)&&infos[0].audioCodec==='aac'&&canCopyFullSource(job,plan.sources,infos[0],base)) {
      await this.media.process(['-copyts','-f','flv','-i','pipe:0','-map','0:a:0','-vn','-c:a','copy','-movflags','+faststart','-y','audio.m4a'],
        {cwd:workDir,stage:'audio',input:sourceStream(this.store,single.source.id,single.from,single.to)});
      return 'audio.m4a';
    }
    const connected=job.scope==='clips'&&segments.length>1&&connectedClip(this.store,plan.sources,segments,infos[0]);
    if(connected){
      await this.media.process(['-copyts','-f','flv','-i','pipe:0','-ss',String(connected.start),'-t',String(connected.duration),'-map','0:a:0','-vn','-c:a','aac','-b:a','192k','-movflags','+faststart','-y','audio.m4a'],
        {cwd:workDir,stage:'audio',input:connected.open()});
      return 'audio.m4a';
    }
    // Repair/decode bounded lossless audio blocks, then encode AAC once. This
    // keeps sample continuity and avoids AAC priming at every video checkpoint.
    if(plan.cpuCheckpoints){
      const pieces=segments.flatMap((segment,i)=>checkpointSpans(segment.from,segment.to,plan.profile.fps).map(span=>({...span,source:segment.source,info:infos[i]})));
      segments=pieces;infos=pieces.map(piece=>piece.info);
    }
    const files=[];
    for(let i=0;i<segments.length;i++) {
      const {source,from,to}=segments[i],span=frameSpan(from,to,plan.profile?.fps),name=`audio-${i}.flac`;
      if(!span.frames)continue;
      const samples=Math.round(span.duration*48000);
      // Both supported frame rates (30/60) produce multiples of 800 samples at
      // 48 kHz. Uniform lossless blocks avoid a short final FLAC block changing
      // the decoder's block limit before the next concatenated file starts.
      const encoding=['-c:a','flac','-compression_level','0',...(segments.length>1?['-sample_fmt','s32','-frame_size','800']:[])];
      const render=async()=>{if(infos[i].audioStreams===0) {
        await this.media.process(['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t',String(span.duration),...encoding,'-y',name],{cwd:workDir,stage:'audio'});
      } else {
        const base=seekBase(this.store,source.id,Math.max(source.start,span.from));
        const filter=`aresample=48000:async=1:first_pts=0,atrim=start=${Math.max(0,span.from-base)}:end=${span.to-base},asetpts=PTS-STARTPTS,apad=whole_len=${samples},atrim=end_sample=${samples}`;
        await this.media.process(['-copyts','-threads','2','-f','flv','-i','pipe:0','-map','0:a:0','-vn','-af',filter,'-ar','48000','-ac','2',...encoding,'-y',name],
          {cwd:workDir,stage:'audio',input:audioSourceStream(this.store,source,Math.max(source.start,span.from),span.to)});
      }};
      if(checkpoint)await checkpoint.run(hashRender(['audio',source.id,span.from,span.to,name]),render,[name]);else await render();
      files.push(name);
    }
    await fs.writeFile(path.join(workDir,'audio-concat.txt'),files.map(name=>`file '${name}'`).join('\n'));
    await this.media.process(['-xerror','-f','concat','-safe','1','-i','audio-concat.txt','-vn','-c:a','aac','-b:a','192k','-movflags','+faststart','-y','audio.m4a'],{cwd:workDir,stage:'audio'});
    return 'audio.m4a';
  }
  async cleanVideos(segments,plan,encoder,workDir,job,checkpoint) {
    if(plan.cpuCheckpoints){
      const cleanPlan={...plan,cleanVideo:true,profile:{...plan.profile,fps:plan.sourceExport.cleanFps}};
      const parts=cleanCheckpointParts(segments,plan.profile.fps,cleanPlan.profile.fps);
      const total=parts.reduce((sum,p)=>sum+p.to-p.from,0),start=job.mode==='clean'?.1:.85,end=job.mode==='clean'?.9:.94;
      return (await this.renderForegroundParts(cleanPlan,parts,workDir,{checkpoint,onProgress:processed=>
        this.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',Math.min(end,start+(end-start)*processed/total),job.id)})).files;
    }
    const files=[];
    for(let i=0;i<segments.length;i++) {
      const {source,from,to}=segments[i],span=frameSpan(from,to,plan.profile?.fps),name=`part-${i}-danmaku.mp4`;
      const info=source.id===plan.sources[0].id?plan.info:await this.media.probeSource(source,from);
      const exact=job.scope==='clips'&&segments.length===1&&info.bFrames!==0?clipDecodeInput(this.store,plan.sources,[segments[i]],info):null;
      const base=exact?.base??seekBase(this.store,source.id,from);
      const labels=(plan.linkmicEvents||[]).filter(e=>e.source===source.id&&e.time<to&&e.end>from&&hasLinkmicOverlay(e));
      if(!labels.length&&(plan.sourceExport?.canCopyOriginal??true)&&canCopyFullSource(job,plan.sources,info,base)) {
        await this.media.process(['-copyts','-f','flv','-i','pipe:0','-map','0:v:0','-an','-c:v','copy','-movflags','+faststart','-y',name],
          {cwd:workDir,input:sourceStream(this.store,source.id,from,to)});
        files.push({file:path.join(workDir,name),duration:span.duration});continue;
      }
      const geometry=recordingLayoutFilter(blockCameraEvents(plan.cameraEvents,source.id,from,to),plan.recordingStyle??originalRecordingStyle(),plan.profile.width,plan.profile.height,
        {sourceWidth:info.width,sourceHeight:info.height,base,from,to,fallback:videoGeometryFilter(info,plan.profile.width,plan.profile.height)||'null'});
      const labelFile=`clean-names-${i}.ass`;
      if(labels.length)await fs.writeFile(path.join(workDir,labelFile),linkmicAss(labels,plan.profile.width,plan.profile.height,{base,from,to,sourceWidth:info.width,sourceHeight:info.height}));
      const cards=await avatarFilter(this.store,labels,plan.profile.width,plan.profile.height,workDir,{base,from,to,sourceWidth:info.width,sourceHeight:info.height});
      const filters=[geometry,radioBackdropFilter(labels,{base,from,to}),cards,labels.length?`ass=${labelFile}`:''].filter(Boolean).join(',');
      if(exact)await this.media.encodeConnectedClip(exact,info,encoder,workDir,name,{withAudio:false,videoFilter:filters});
      else await this.media.processExportVideo(['-copyts','-threads','2','-f','flv','-i','pipe:0','-ss',String(Math.max(0,span.from-base)),'-t',String(span.duration),'-map','0:v:0','-an',
        ...(filters?['-vf',filters]:[]),...preparedEncoderArguments(encoder),'-r',String(plan.sourceExport.cleanFps),'-movflags','+faststart','-y',name],
        {cwd:workDir,input:sourceStream(this.store,source.id,from,to)});
      files.push({file:path.join(workDir,name),duration:span.duration});
    }
    return files;
  }
  async mux(files,audio,name,workDir,listName,fps,prefix) {
    if(files.length>1)await fs.writeFile(path.join(workDir,listName),'ffconcat version 1.0\n'+files.map((item,i)=>`file '${i===prefix?.gate?'pipe:0':concatPath(item.file)}'\nduration ${item.duration}`).join('\n'));
    const duration=files.reduce((sum,item)=>sum+item.duration,0);
    const reorder=files[0].verified?.bFrames||0;
    const clock=files.length>1&&files.find(item=>item.shortClock)?.shortClock;
    // Only independently encoded constant-rate CPU checkpoints use this
    // fix. Keep packet bytes and PTS, restore the common decode clock at
    // the join in the muxer's time base, including fractional frame rates.
    const align=clock?['-bsf:v',`setts=pts=PTS:dts=(N-${clock.lead})/(TB*${clock.fps})`]:[];
    const eligible=fps&&files.length>1&&(prefix||files.every(({file,verified})=>(verified||this.encodedInfo.get(file))?.bFrames===reorder));
    const bytes=eligible?frontIndexBytes(duration,fps,!!audio,reorder):0;
    // All video parts are verified as one AVC configuration before they
    // reach publication. Keep their MP4 packet representation on long joins.
    const videoInput=files.length===1?['-i',files[0].file]:[...(prefix?['-protocol_whitelist','file,pipe']:[]),
      '-f','concat','-safe','0',...(bytes||reorder?['-auto_convert','0']:[]),'-i',listName];
    await writeFrontIndex(this.media,bytes,flags=>this.media.process([...(reorder||clock?['-xerror']:[]),'-copyts',...videoInput,...(audio?['-i',audio]:[]),
      '-map','0:v:0',...(audio?['-map','1:a:0']:['-an']),'-c','copy',...align,'-t',String(duration),'-movie_timescale','60000',
      ...flags,'-y',name],{cwd:workDir,stage:'mux',...(prefix?{input:prefix.input,signal:prefix.signal,spareCopy:true}:{})}));
    if(reorder){
      const info=await this.media.probe(path.join(workDir,name));
      if(!preparedVideoClock(info,Math.round(duration*fps),fps,reorder)||
        info.encodingSignature!==files[0].verified.encodingSignature||info.audioStreams!==(audio?1:0))
        throw Object.assign(new Error('弹幕成片的时长或编码信息不完整。'),{code:'PREP_INCOMPATIBLE'});
    }
  }
  async exportJob(job,encoder,sourcePlan,{cpuCheckpoints=false,prepareSelected}={}) {
    const m=this.media,plan=await this.describe(job.session,job,encoder,{cpuCheckpoints});
    plan.fullExport=job.scope==='full';
    let segments=exportSegments(plan.sources,job.ranges,job.scope);
    sourcePlan??=await sourceExportPlan(m,job,plan.sources,segments[0]?.source.id===plan.sources[0].id?plan.info:undefined);
    plan.sourceExport=sourcePlan;
    if(cpuCheckpoints&&job.scope==='full'&&job.mode!=='danmaku')segments=await completeMixedSources(this.store,segments,sourcePlan,plan.profile.fps,m.exportSignal());
    const videoSegments=presentationSegments(segments);
    const leases=[];let checkpoint,overlap;
    try {
      const total=videoSegments.reduce((sum,item)=>sum+frameSpan(item.from,item.to,plan.profile?.fps).duration,0);
      const cleanOnly=job.mode==='clean';
      plan.resumeCooperative=resumeCooperation(job,plan);
      const parts=cleanOnly?[]:await this.foregroundParts(plan,videoSegments,leases,prepareSelected);
      if(!cleanOnly&&!parts.length)throw new Error('选段中没有完整视频帧。');
      // A selection can consist entirely of edited cache blocks (e.g. one
      // minute). Give their local repair a chance even without a clean hit.
      // Do not put a mostly cold export on a smaller CPU budget for a hint.
      const repairOnly=parts.length>0&&parts.every(p=>p.repairSpec)&&!m.isRecording?.();
      if(!cpuCheckpoints&&!encoder.hardware&&!job.processingRecovery&&total>=CPU_CHECKPOINT_SECONDS&&
         !repairOnly&&!parts.some(p=>p.cached||p.reuse)){
        for(const lease of leases.splice(0))await lease.release();
        return await this.exportJob(job,encoder,sourcePlan,{cpuCheckpoints:true});
      }
      if(parts.length>1&&parts.some(p=>!p.cached))plan.power=await exportPower(m,encoder);
      if(!prepareSelected||plan.resumeCooperative)await configureCooperation(m,job,plan,parts);
      const profile=job.mode!=='danmaku'&&sourcePlan.cleanFps!==plan.info.fps?{...plan.profile,cleanFps:sourcePlan.cleanFps}:plan.profile;
      const resuming=!!job.processingRecovery;
      const parallelCopy=await canOverlap(m,job,plan,parts);
      checkpoint=await m.exportWorkspace(job,{route:cpuCheckpoints?CPU_EXPORT_ROUTE:'prepared-v9',encoder,profile,comments:commentSignature(plan.layout),segments});
      const workDir=checkpoint.directory;
      if(cpuCheckpoints)job.cpuCheckpointSeconds=CPU_CHECKPOINT_SECONDS;
      if(parallelCopy)overlap=new ExportOverlap(this,plan,parts.length,workDir,job.mode==='dual');
      const {files,reused,reusedSeconds,renderedSeconds,workers,parallelRetry,serialRetry,serialReason}=cleanOnly?{files:[],reused:0,reusedSeconds:0,renderedSeconds:0}:await this.renderForegroundParts(plan,parts,workDir,{checkpoint,overlap,onProgress:processed=>
        this.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',Math.min(.8,.05+.75*processed/total),job.id)});
      if(workers)job.foregroundRenderWorkers=workers;
      if(serialRetry||parallelRetry){job.parallelRenderFallback=true;job.parallelRenderFallbackReason=serialReason;}
      if(!cleanOnly&&!files.length)throw new Error('选段中没有完整视频帧。');
      const dual=job.mode==='dual';let audio,cleanReady=false;
      const assembled=dual&&plan.fullExport&&!overlap&&reusedSeconds>0&&
        await muxPreparedPair(this,sourcePlan,files,plan.profile.fps,checkpoint,resuming);
      if(assembled){
        cleanReady=true;job.cleanStreamCopy=true;
        if(sourcePlan.entries[0].info.audioStreams)job.audioStreamCopy=true;
      }
      if(!assembled&&(dual||cleanOnly)&&sourcePlan.canCopyOriginal){
        try{
          await checkpoint.run('clean-original',async()=>await overlap?.clean()?'final.mp4':copyOriginal(m,sourcePlan,workDir),['final.mp4']);
          cleanReady=true;job.cleanStreamCopy=true;
          audio=sourcePlan.entries[0].info.audioStreams===1?'final.mp4':null;
          if(audio)job.audioStreamCopy=true;
        }catch(error){
          m.assertExportActive?.();if(m.closed||error.code==='MEDIA_STALLED'||mediaFailure(error)==='action'||mediaFailure(error)==='temporary')throw error;
          job.cleanStreamCopy=false;job.streamCopyFallback=true;job.cleanEncodingReason=error.message;
          if(/(?:malformed AAC bitstream|AAC bitstream[^\r\n]*(?:ADTS|extradata)|could not find tag for codec aac)/i.test(error.message))job.audioStreamCopyFallback=true;
          // Keep every validated burned-in block. A failed original-picture
          // remux only rebuilds the clean/audio outputs, never the baked video.
        }
      }
      if(!cleanReady&&(dual||cleanOnly)){
        const connected=(!cpuCheckpoints||segments.length>1)&&m.connectedCleanClip?.(job,plan.sources,segments,sourcePlan.entries[0].info);
        if(connected){
          const info=segments[0].source.id===plan.sources[0].id?plan.info:await m.probeSource(segments[0].source,segments[0].from);
          await checkpoint.run('clean-connected',()=>m.encodeConnectedClip(connected,info,encoder,workDir,'final.mp4'),['final.mp4']);
          cleanReady=true;
          audio=info.audioStreams?'final.mp4':null;
        }
      }
      if(!cleanReady)audio=await checkpoint.run('audio',async()=>{
        if(!dual&&await overlap?.clean()){
          if(overlap.audio)job.audioStreamCopy=true;
          return overlap.audio;
        }
        return this.audio(segments,plan,workDir,job,checkpoint);
      },name=>name?[name]:[]);
      this.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',cleanOnly?.1:.85,job.id);
      const bakedName=dual?'final-danmaku.mp4':'final.mp4';
      if(!cleanOnly&&!assembled)await checkpoint.run('baked-final',async()=>{
        if(await overlap?.finish(files))return;
        return this.mux(files,audio,bakedName,workDir,'video-concat-danmaku.txt',plan.profile.fps);
      },[bakedName]);
      if((dual||cleanOnly)&&!cleanReady)await checkpoint.run('clean-final',async()=>this.mux(await this.cleanVideos(videoSegments,plan,encoder,workDir,job,checkpoint),audio,'final.mp4',workDir,'video-concat.txt'),['final.mp4']);
      this.store.run("UPDATE jobs SET status='finalizing',progress=.95 WHERE id=?",job.id);
      const results=dual?[{temporary:'final.mp4',file:job.output.file},{temporary:'final-danmaku.mp4',file:clipFile(job.output.file,'danmaku')}]:[{temporary:'final.mp4',file:cleanOnly?job.output.file:clipFile(job.output.file,'danmaku')}];
      if(cleanOnly)delete job.output.danmakuFile;else job.output.danmakuFile=clipFile(job.output.file,'danmaku');
      job.preparedBlocks=reused;job.reusedVideoSeconds=reusedSeconds;job.renderedVideoSeconds=renderedSeconds;
      return await m.publishFiles(job,workDir,results);
    }finally {
      await overlap?.stop();
      for(const lease of leases)await lease.release();
      if(checkpoint)for(const file of this.encodedInfo.keys())
        if(path.dirname(file)===checkpoint.directory)this.encodedInfo.delete(file);
      await checkpoint?.finish();
    }
  }
}

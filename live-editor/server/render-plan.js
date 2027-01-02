import { acquirePreparedVideo } from './render-cache.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { availableSegments, exportSegments, exportPictureSize, sourceExportPlan, copyOriginal, clipPreroll } from './export-plan.js';
import { muxPreparedPair } from './prepared-pair.js';
import { configureCooperation, resumeCooperation } from './cooperative-encoding.js';
import { canOverlap, ExportOverlap } from './export-overlap.js';
import { commentWindows, repairCommentBlock } from './comment-patch.js';
import { sequenceEligible } from './render-sequence.js';
import { mediaFailure } from './media-retry.js';
import { exportPower } from './foreground-render-policy.js';
import { giftBlockSignature, renderGifts } from './gift-export.js';
import { PREPARED_REORDER, preparedMacGop, preparedEncoderArguments, checkpointEncoderArguments } from './export-encoding.js';
import { clipFile } from './output-names.js';
import { danmakuAssSize } from './danmaku-font.js';
import { savedDanmakuStyle, normalizedDanmakuStyle, danmakuDuration } from '../shared/danmaku-style.js';
import { hasLinkmicOverlay, isRadioStage } from '../shared/linkmic-labels.js';
import { chatRate, validateChatRate } from './chat-rules.js';
import { stableSourceFingerprint, stableSourceRangeStatus, codecHeaderSignature } from './source-range-identity.js';
import { liveBlockSeconds, livePictureFits, liveRenderBlocks, liveMetadataReady, blockLinkmicEvents, liveLayoutWithinBudget } from './render-live-state.js';
import { savedRecordingStyle, normalizedRecordingStyle, originalRecordingStyle, blockCameraEvents } from '../shared/recording-style.js';
import { savedHighlightStyle, normalizedHighlightStyle } from '../shared/highlight-style.js';
import { messageEditsKey } from '../shared/message-edits.js';
import { CPU_CHECKPOINT_SECONDS, presentationSegments, seamFramePhase, renderBlocks, frameSpan, completeMixedSources } from './render-timeline.js';
import { hashRender, legacyCommentPlacement, visibleComments, commentSignature, assertRenderActive } from './render-layout.js';
import { layout } from './render-session-layout.js';
import { renderVideo, renderSequence } from './render-video.js';
import { prepareNext } from './render-preparation.js';
import { foregroundParts, renderForegroundParts } from './render-foreground.js';
import {validateLegacyVideo} from './cache-integrity.js';
import {backfillPermit,backfillExport} from './export-backfill.js';
import { spliceClean } from './clean-splice.js';
import { audio, cleanVideos, mux } from './render-output.js';

export {
  CPU_CHECKPOINT_SECONDS, presentationSegments, seamFramePhase, renderBlocks,
  frameSpan, balancedSpans, checkpointSpans,
  cleanCheckpointParts
} from './render-timeline.js';
export {
  hashRender, layoutComments, layoutCommentsAsync, visibleComments,
  commentSignature
} from './render-layout.js';

export const RENDER_VERSION = 11;
export const DANMAKU_MOTION_VERSION = 2;
export const CPU_EXPORT_ROUTE = 'cpu-chunks-v1';
// The checkpoint still identifies the complete export profile. For cached
// pictures, only ranges actually using a crop depend on camera placement.
function videoProfiles(profile) {
  const profileHash=hashRender(profile);
  if(!profile.recordingStyle)return {profileHash};
  const plain={...profile};
  delete plain.recordingStyle;
  return {profileHash,plainProfileHash:hashRender(plain)};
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
  layout(id, signal, rate, geometry) {
    return layout(this, id, signal, rate, geometry);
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
    let profiles=videoProfiles(profile),candidates;
    const software=selected.id==='libx264'&&selected.hardware===false;
    const gopFrames=preparedMacGop(profile);
    if(!options.cpuCheckpoints&&snapshot.mode!=='clean'&&(software||gopFrames)){
      // A pre-upgrade cache or interrupted job keeps its exact AVC profile.
      // A candidate only selects the format. Every lease still has to match
      // the source bytes, style and comment layout before any frame is used.
      const recovery=snapshot.processingRecovery?.route==='prepared-v9'?snapshot.processingRecovery:null;
      if(!recovery)candidates=await this.media.renderCache?.candidateBlocks?.(id,profiles.profileHash,profiles.plainProfileHash);
      const resumeCompact=software?recovery?.reorderFrames===PREPARED_REORDER:recovery?.gopFrames===gopFrames;
      if(recovery?resumeCompact:!candidates?.size){
        profile.arguments=preparedEncoderArguments(selected,threads,{compact:software,gopFrames});
        if(software)profile.reorderFrames=PREPARED_REORDER;
        else profile.gopFrames=gopFrames;
        profiles=videoProfiles(profile);
        candidates=undefined;
      }
    }
    if(!live&&!options.cpuCheckpoints&&blockSeconds===60&&snapshot.mode!=='clean'){
      candidates??=await this.media.renderCache?.candidateBlocks?.(id,profiles.profileHash,profiles.plainProfileHash);
      if(candidates?.size)allBlocks=renderBlocks(sources,blockSeconds,danmakuStyle.fps,options.ranges,candidates);
    }
    const gifts=await renderGifts(this.store,snapshot,session,sources,recordingStyle,width,height,{
      signal:options.signal,previous:this.preparationPlans.get(id)?.giftPlan?.deref()
    });
    return {id,session,sources,info,font,gifts,profile,...profiles,linkmicEvents,recordingStyle,cameraEvents,automatic:!!snapshot.autoPost,cpuCheckpoints:!!options.cpuCheckpoints,layout:snapshot.mode==='clean'?[]:await this.layout(id,options.signal,danmakuPerSecond,{width,height,style:danmakuStyle,font,highlightStyle,highlighted,messageEdits,customMessages:snapshot.customMessages||[],legacyPlacement:legacyCommentPlacement(snapshot)}),snapshot:{excluded:new Set(snapshot.excluded||[]),filterLottery:snapshot.filterLottery!==false},blocks:live?liveSelection.blocks:allBlocks,...(live?{live,allBlocks,waiting:liveSelection.waiting,nextEligibleAt:liveSelection.nextEligibleAt,retryAfterMs:liveSelection.retryAfterMs}:{})};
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
      sourceFingerprint,profileHash:pixels.profileHash,assHash:pixels.assHash,fixedHash:pixels.fixedHash,version:1,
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
    const profileHash=cameras.length?plan.profileHash:plan.plainProfileHash??plan.profileHash;
    const fixed=signatures.slice(1),spec={profileHash,assHash:hashRender(signatures),fixedHash:hashRender(fixed)};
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
  renderVideo(plan, source, from, to, file, options) {
    return renderVideo(this, plan, source, from, to, file, options);
  }
  renderSequence(plan, source, parts, options) {
    return renderSequence(this, plan, source, parts, options);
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
    // A closed-session background turn may recover just the block it would
    // have rendered. Never decode a whole inventory or compete with live input.
    const recovery=!plan.live&&options.background?{
      signal:options.signal,available:()=>!this.media.isRecording?.()&&!this.media.closed&&!options.signal?.aborted,
      recover:file=>validateLegacyVideo(this,plan,file,span.frames,options.signal,true)
    }:undefined;
    let lease=await acquirePreparedVideo(cache,plan,spec,recovery);if(lease)return {...lease,spec};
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
      {liveStaging:!!(plan.live&&plan.preparing&&options.background&&block.source.closed===0),
        signal:options.signal,commentWindows:windows,estimatedBytes:Math.ceil((block.endMs-block.startMs)/1000*2*1024*1024),verifySource:async()=>{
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
  prepareNext(id, options) {
    return prepareNext(this, id, options);
  }
  foregroundParts(plan, segments, leases, prepareSelected) {
    return foregroundParts(this, plan, segments, leases, prepareSelected);
  }
  renderForegroundParts(plan, parts, workDir, options) {
    return renderForegroundParts(this, plan, parts, workDir, options);
  }
  audio(segments, plan, workDir, job, checkpoint) {
    return audio(this, segments, plan, workDir, job, checkpoint);
  }
  cleanVideos(segments, plan, encoder, workDir, job, checkpoint) {
    return cleanVideos(this, segments, plan, encoder, workDir, job, checkpoint);
  }
  mux(files, audio, name, workDir, listName, fps, prefix) {
    return mux(this, files, audio, name, workDir, listName, fps, prefix);
  }
  async exportJob(job,encoder,sourcePlan,{cpuCheckpoints=false,prepareSelected}={}) {
    const m=this.media,op=m.exportContext?.getStore();
    if(op)op.renderPhase='分片规划';
    const plan=await this.describe(job.session,job,encoder,{cpuCheckpoints});
    plan.fullExport=job.scope==='full';
    plan.backfill=backfillPermit(m,plan,job);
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
      if(op)op.renderPhase='分片渲染';
      const {files,reused,reusedSeconds,renderedSeconds,workers,parallelRetry,serialRetry,serialReason,backfillParts}=cleanOnly?{files:[],reused:0,reusedSeconds:0,renderedSeconds:0}:await this.renderForegroundParts(plan,parts,workDir,{checkpoint,overlap,onProgress:processed=>
        this.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',Math.min(.8,.05+.75*processed/total),job.id)});
      if(workers)job.foregroundRenderWorkers=workers;
      if(serialRetry||parallelRetry){job.parallelRenderFallback=true;job.parallelRenderFallbackReason=serialReason;}
      if(!cleanOnly&&!files.length)throw new Error('选段中没有完整视频帧。');
      if(op)op.renderPhase='原片和音轨处理';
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
      if(op&&!cleanReady)op.renderPhase='音频处理';
      if(!cleanReady)audio=await checkpoint.run('audio',async()=>{
        if(!dual&&await overlap?.clean()){
          if(overlap.audio)job.audioStreamCopy=true;
          return overlap.audio;
        }
        return this.audio(segments,plan,workDir,job,checkpoint);
      },name=>name?[name]:[]);
      this.store.run('UPDATE jobs SET progress=MAX(progress,?) WHERE id=?',cleanOnly?.1:.85,job.id);
      if(op)op.renderPhase='弹幕封装';
      const bakedName=dual?'final-danmaku.mp4':'final.mp4';
      if(!cleanOnly&&!assembled)await checkpoint.run('baked-final',async()=>{
        if(await overlap?.finish(files))return;
        return this.mux(files,audio,bakedName,workDir,'video-concat-danmaku.txt',plan.profile.fps);
      },[bakedName]);
      if(op)op.renderPhase='纯净版处理';
      if((dual||cleanOnly)&&!cleanReady){
        const outcome=await checkpoint.run('clean-final',async()=>{
          const partial=await spliceClean(this,plan,job,workDir,audio);
          if(partial)return partial;
          if(op)op.renderPhase='纯净版编码';
          const clean=await this.cleanVideos(videoSegments,plan,encoder,workDir,job,checkpoint);
          if(op)op.renderPhase='纯净版封装';
          await this.mux(clean,audio,'final.mp4',workDir,'video-concat.txt');
        },['final.mp4']);
        if(outcome?.videoOnly)job.cleanStreamCopy=true;
        if(outcome?.partial&&op)op.cleanWindows=outcome;
      }
      this.store.run("UPDATE jobs SET status='finalizing',progress=.95 WHERE id=?",job.id);
      const results=dual?[{temporary:'final.mp4',file:job.output.file},{temporary:'final-danmaku.mp4',file:clipFile(job.output.file,'danmaku')}]:[{temporary:'final.mp4',file:cleanOnly?job.output.file:clipFile(job.output.file,'danmaku')}];
      if(backfillParts)await backfillExport(this,plan,backfillParts,checkpoint,results);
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

import path from 'node:path';
import {acquireForExport, cacheInventory} from './export-cache-audit.js';
import { renderAssisted, renderPreparedCpu } from './cooperative-encoding.js';
import { repairCommentBlock } from './comment-patch.js';
import { cachedVideoIndex, splitCachedVideo } from './cached-video-slice.js';
import { mediaFailure } from './media-retry.js';
import { automaticExtraWorkers, foregroundRenderConcurrency, preparedCpuWorker, resumeHardwarePair } from './foreground-render-policy.js';
import { compatibleForegroundFiles } from './render-compatibility.js';
import { avatarBudgetExceeded } from './linkmic-avatars.js';
import { splitForCache, frameSpan, balancedSpans, checkpointSpans } from './render-timeline.js';
import { hashRender, assertRenderActive } from './render-layout.js';

export async function foregroundParts(pipeline, plan,segments,leases,prepareSelected) {
  if(plan.cpuCheckpoints)return segments.flatMap(segment=>checkpointSpans(segment.from,segment.to,plan.profile.fps).map(span=>({...span,source:segment.source})));
  const cold=segment=>balancedSpans(segment.from,segment.to,plan.profile?.fps,
    plan.automatic&&plan.profile.encoder.hardware&&plan.profile.encoder.maxSessions!==1).map(span=>({...span,source:segment.source}));
  // No cache inventory means no per-block lookup. exportWorkspace still
  // authenticates the full input and no checkpoint checks are skipped.
  if(plan.resumeCooperative)return segments.flatMap(cold);
  const cache=pipeline.media.renderCache;
  const empty=plan.fullExport&&!prepareSelected&&await cache?.emptySession?.(plan.id);
  const audit=plan.fullExport&&cacheInventory(cache,plan.id,pipeline.media.exportContext?.getStore());
  if(empty&&!plan.backfill){
    if(audit)audit.missing=segments.reduce((sum,p)=>sum+p.to-p.from,0);
    return segments.flatMap(cold);
  }
  const result=[];
  let currentPreparation;
  for(const segment of segments) {
    const partition=splitForCache(segment,plan.blocks);let hits=0;
    for(let i=0;i<partition.length;i++) {
      const part=partition[i];if(!frameSpan(part.from,part.to,plan.profile?.fps).frames)continue;
      const spec = await pipeline.spec(plan,part);
      let lease = await acquireForExport(pipeline,plan,part,spec,audit);
      if (!lease && prepareSelected?.()) {
        try {
          const signal = pipeline.media.exportSignal();
          // An export can carry older styles or a clip-only camera snapshot.
          // Persist a whole block only when the saved material agrees.
          currentPreparation ??= await pipeline.describe(plan.id,pipeline.store.edit(plan.id),plan.profile.encoder,{signal});
          currentPreparation.preparing = true;
          const currentSpec = await pipeline.spec(currentPreparation,part);
          if (hashRender(currentSpec) === hashRender(spec) && prepareSelected())
            lease = await pipeline.acquire(currentPreparation,part,{signal,canPublish:prepareSelected},currentSpec);
        } catch (error) {
          pipeline.media.assertExportActive();
          if (pipeline.media.closed || !['PREP_SPACE','PREP_STALE','PREP_PATH','PREP_PENDING'].includes(error.code)) throw error;
          // This optional block cannot be saved. Continue the requested
          // export with available cached parts and ordinary foreground work.
          prepareSelected = null;
        }
      }
      if(!lease){
        if(part.complete&&plan.backfill)part.cacheSpec=spec;
        // Keep canonical boundaries if this is an edit to a prepared block.
        if(part.complete&&pipeline.media.renderCache.commentSources?.(spec).length){part.repairSpec=spec;hits++;}
        continue;
      }
      if(part.complete){leases.push(lease);part.file=lease.file;part.cached=true;if(lease.patch)part.patch=lease.patch;hits++;continue;}
      let retained=false;
      try{
        const info=await pipeline.inspect(lease.file);let index=pipeline.sliceIndexes.get(lease.file);
        if(index===undefined){
          const {fps,reorderFrames=0}=plan.profile;
          index=info.bFrames===reorderFrames?cachedVideoIndex(info,await pipeline.media.probePackets(lease.file),fps,reorderFrames):null;
          pipeline.sliceIndexes.set(lease.file,index);while(pipeline.sliceIndexes.size>8)pipeline.sliceIndexes.delete(pipeline.sliceIndexes.keys().next().value);
        }
        const pieces=index&&splitCachedVideo({...part,cacheFile:lease.file},index,plan.profile.fps);
        if(pieces){leases.push(lease);retained=true;partition.splice(i,1,...pieces);i+=pieces.length-1;hits++;}
      }catch(error){pipeline.media.assertExportActive?.();if(pipeline.media.closed)throw error;}
      finally{if(!retained)await lease.release();}
    }
    // A completely cold interval can be balanced without disturbing the
    // canonical boundaries of any existing sixty-second cache blocks.
    result.push(...(hits||plan.backfill?partition:cold(segment)));
  }
  return result.filter(part=>frameSpan(part.from,part.to,plan.profile?.fps).frames>0);
}

export async function renderForegroundParts(pipeline, plan,parts,workDir,{onProgress,checkpoint,overlap}={}) {
  const prepared=parts.map((part,index)=>({...part,file:part.file||path.join(workDir,`part-${index}${plan.cleanVideo?'-danmaku':''}.mp4`),duration:frameSpan(part.from,part.to,plan.profile?.fps).duration}));
  const missing=prepared.filter(part=>!part.cached),cachedDuration=prepared.filter(part=>part.cached).reduce((sum,part)=>sum+part.duration,0),completedParts=new Set();
  const operation=pipeline.media.exportContext?.getStore();
  if(operation&&!plan.cleanVideo&&!operation.foregroundBlocks){
    operation.cachedInputSeconds=cachedDuration;
    operation.foregroundBlocks=prepared.length;
  }
  const recording=pipeline.media.isRecording?.()===true;
  const capacity=await foregroundRenderConcurrency(plan,missing,{recording,
    resources:pipeline.media.idlePolicy?.resources,power:plan.power});
  const assist=capacity>=2?plan.assist:null;
  const extra=!assist&&capacity===2&&plan.automatic?await automaticExtraWorkers(pipeline.media,plan,parts):undefined;
  const spare=capacity===1?await preparedCpuWorker(pipeline.media,plan,parts):null;
  let concurrency=spare?2:assist?Math.max(3,capacity):extra?4:plan.automatic?Math.min(2,capacity):capacity;
  let mayResume=recording&&concurrency===1&&!plan.automatic&&plan.profile.encoder.hardware&&
    plan.profile.encoder.maxSessions!==1&&!plan.cpuCheckpoints;
  let reported=0;
  const progress=value=>{reported=Math.max(reported,value);onProgress?.(reported);};
  const renderAttempt=async concurrency=>{
    const pending=missing.filter(part=>!completedParts.has(part)),remaining=[];
    for(let i=0;i<pending.length;i++){
      const pair=pending.slice(i,i+2);
      // Hardware foreground batching was slower in the local ABBA check.
      // Keep its independent bounded workers; idle preparation may batch.
      if(concurrency===1&&!plan.cpuCheckpoints&&!plan.profile.encoder.hardware&&pipeline.sequenceAllowed(plan,pair)){remaining.push(pair);i++;}else remaining.push([pending[i]]);
    }
    let widen=false;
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
          if(pipeline.media.closed)throw new Error('视频服务已关闭。');
          if(cursor<remaining.length&&(slot>=2&&extra&&!(await extra())||secondCpu&&!(await spare('next')))){
            const operation=pipeline.media.exportContext?.getStore();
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
              const op=pipeline.media.exportContext?.getStore();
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
            try{await pipeline.renderSequence(plan,unit[0].source,unit,{signal:controller.signal});}
            catch(error){pipeline.media.assertExportActive?.();assertRenderActive(controller.signal);if(pipeline.media.closed||mediaFailure(error)==='action'||mediaFailure(error)==='temporary')throw error;
              for(const part of unit)await pipeline.renderVideo(plan,part.source,part.from,part.to,part.file,{signal:controller.signal});}
            assertRenderActive(controller.signal);
            return;
          }
          const part=unit[0],renderOptions={signal:controller.signal,...(overlap&&prepared[overlap.gate]===part?{streamable:true}:{}),...(part.readTo===undefined?{}:{readTo:part.readTo})};
          pipeline.encodedInfo.delete(part.file);
          if(cpu)return renderAssisted(pipeline,plan,part,anchor,renderOptions);
          if(secondCpu)return renderPreparedCpu(pipeline,plan,part,renderOptions,spare);
          if(part.reuse){
            try{
              const r=part.reuse,{fps,reorderFrames=0}=plan.profile;
              // -t compares decode timestamps and would copy the next IDR
              // plus its preroll. Count complete packets from the key instead.
              const limit=reorderFrames?['-frames:v',String(r.frames)]:['-t',String(r.to-r.from)];
              await pipeline.media.process(['-ss',String(r.from),'-i',r.file,...limit,'-map','0:v:0','-an','-c:v','copy',
                '-video_track_timescale','60000','-movie_timescale','60000','-movflags','+faststart','-y',part.file],{signal:controller.signal,stage:'copy'});
              const info=await pipeline.inspect(part.file);
              if(info.frames!==r.frames||info.bFrames!==reorderFrames||!Number.isFinite(info.startTime)||!Number.isFinite(info.duration)||Math.abs(info.startTime)>.00001||
                Math.abs(info.duration-(r.to-r.from))>.00001||info.encodingSignature!==r.signature||
                reorderFrames&&!cachedVideoIndex(info,await pipeline.media.probePackets(part.file,{signal:controller.signal}),fps,reorderFrames))
                throw new Error('缓存裁剪的帧数、时间或编码签名不一致。');
              part.reusedSlice=true;
            }catch(error){
              pipeline.media.assertExportActive?.();assertRenderActive(controller.signal);if(pipeline.media.closed||mediaFailure(error)==='action'||mediaFailure(error)==='temporary')throw error;
              pipeline.encodedInfo.delete(part.file);part.reuseFallback=error.message;
              await pipeline.renderVideo(plan,part.source,part.from,part.to,part.file,renderOptions);
            }
          }else{
            const patch=part.repairSpec&&await repairCommentBlock(pipeline,plan,part,part.repairSpec,part.file,renderOptions);
            if(patch)return {patch};
            await pipeline.renderVideo(plan,part.source,part.from,part.to,part.file,renderOptions);
          }
          };
          const outcome=checkpoint?await checkpoint.run(hashRender(unit.map(p=>[p.source.id,p.from,p.to,path.basename(p.file)])),renderUnit,unit.map(p=>path.basename(p.file))):await renderUnit();
          if(outcome?.patch)unit[0].patch=outcome.patch;
          if(outcome?.assisted)unit[0].assisted=true;
          if(reference&&!cpu){
            reference.resolve(pipeline.encodedInfo.get(unit[0].file));
            handoff.resolve();handoff=Promise.withResolvers();
          }
          assertRenderActive(controller.signal);for(const part of unit){completedParts.add(part);completed+=part.duration;}progress(completed);
          overlap?.beginPrefix(prepared,completedParts);
          // Re-enter through the normal batch and checkpoint path at most once.
          // A new recording still caps the scheduler at one foreground process.
          if(mayResume&&remaining.length-cursor>=2&&!pipeline.media.isRecording?.()&&
             await resumeHardwarePair(pipeline.media,plan,remaining.slice(cursor))){
            mayResume=false;widen=true;return;
          }
        }catch(error){
          if((cpu||secondCpu)&&unit&&error.code==='COOPERATIVE_MISS'&&!controller.signal.aborted){
            const op=pipeline.media.exportContext?.getStore();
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
    if(widen)return null;
    // Even if a late CPU miss returned after both hardware slots had
    // drained, there is still one ordinary worker to claim its block.
    if(cursor<remaining.length)await worker(null,0);
    return compatibleForegroundFiles(pipeline,plan,prepared,workDir,checkpoint,overlap);
  };
  const result=files=>{
    const repairs=prepared.filter(p=>p.patch),operation=pipeline.media.exportContext?.getStore();
    if(operation&&prepared.some(p=>p.assisted)){
      const assisted=prepared.filter(p=>p.assisted);
      operation.assistedBlocks=assisted.length;
      operation.assistedSeconds=assisted.reduce((sum,p)=>sum+p.duration,0);
    }
    if(operation&&repairs.length){
      operation.patchCount=repairs.length;
      operation.patchSeconds=repairs.reduce((sum,p)=>sum+p.patch.renderedSeconds,0);
    }
    return {files,...(plan.backfill?{backfillParts:prepared}:{}),reused:prepared.filter(p=>p.cached||p.reusedSlice).length,
      reusedSeconds:prepared.reduce((sum,p)=>sum+(p.patch?.reusedSeconds??(p.cached||p.reusedSlice?p.duration:0)),0),
      renderedSeconds:prepared.reduce((sum,p)=>sum+(p.patch?.renderedSeconds??(p.cached||p.reusedSlice?0:p.duration)),0)};
  };
  const cannotRetry=error=>pipeline.media.closed||error?.name==='AbortError'||error?.savePending||error?.automaticYield||
    ['PREP_INCOMPATIBLE','MEDIA_STALLED','EXPORT_CANCELLED','PREP_CANCELLED','ABORT_ERR','EXPORT_OVERLAY_EXPRESSION','CAMERA_LAYOUT_COMPLEX',avatarBudgetExceeded].includes(error?.code)||['action','temporary'].includes(mediaFailure(error));
  const attempt=capacity=>pipeline.media.withForegroundBatch?pipeline.media.withForegroundBatch(capacity,()=>renderAttempt(capacity)):renderAttempt(capacity);
  try{
    let files=await attempt(concurrency);
    if(files===null){
      pipeline.media.assertExportActive?.();
      concurrency=2;
      files=await attempt(concurrency);
    }
    return {...result(files),workers:concurrency};
  }
  catch(error) {
    pipeline.media.assertExportActive?.();
    if(concurrency===1||cannotRetry(error))throw error;
    // The first attempt has fully settled, including aborted siblings. A
    // busy GPU may still support two sessions, or one. Keep completed blocks.
    for(const capacity of concurrency>2?[2,1]:[1]) {
      try{return {...result(await attempt(capacity)),workers:capacity,parallelRetry:true,serialRetry:capacity===1,serialReason:error.message};}
      catch(retry){
        pipeline.media.assertExportActive?.();
        if(cannotRetry(retry))throw retry;
        if(capacity===1){if(plan.profile.encoder.hardware)retry.hardwareEncoderFailure=true;throw retry;}
      }
    }
  }
}

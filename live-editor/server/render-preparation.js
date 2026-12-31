import { acquirePreparedVideo } from './render-cache.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { renderRendezvous } from './render-sequence.js';
import { mediaFailure } from './media-retry.js';
import { liveBlockSeconds } from './render-live-state.js';
import { preparationIntervals, frameSpan } from './render-timeline.js';
import { hashRender, assertRenderActive } from './render-layout.js';

export async function prepareNext(pipeline, id,{signal,onProgress,live,automatic,ranges}={}) {
  assertRenderActive(signal);
  const empty={done:true,preparedSeconds:0,totalSeconds:0,bytes:0};
  if(ranges && !ranges.some(range=>range.selected!==false)){
    pipeline.preparationPlans.delete(id);return empty;
  }
  const operation={sessionId:id},leases=[];pipeline.operations.add(operation);
  try {
    const plan=await pipeline.describe(id,pipeline.store.edit(id),null,{signal,background:true,live,ranges});
    if(!plan.profile&&plan.waiting)return {done:false,preparedSeconds:0,totalSeconds:(plan.allBlocks||[]).reduce((sum,b)=>sum+(b.endMs-b.startMs)/1000,0),bytes:0,waiting:plan.waiting,live:true,retryAfterMs:plan.retryAfterMs||10000,...(plan.waiting==='tail'&&plan.nextEligibleAt!==undefined?{nextEligibleAt:plan.nextEligibleAt}:{})};
    if(ranges && !plan.blocks.length){pipeline.preparationPlans.delete(id);return empty;}
    plan.preparing=true;operation.plan=plan;
    const seconds=block=>frameSpan(block.startMs/1000,block.endMs/1000,plan.profile?.fps).duration;
    const totalSeconds=(plan.allBlocks||plan.blocks).reduce((sum,b)=>sum+seconds(b),0);
    const cache=pipeline.media.renderCache;
    let state=pipeline.preparationPlans.get(id);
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
        const pixels=await pipeline.blockPixels(plan,block,span);
        block.progressStamp=hashRender([block.source.id,block.startMs,block.endMs,block.progressStamp,pixels]);
        fingerprints.push(block.progressStamp);
      }
    }else if(!resume){
      const bySource=!ranges&&intervals.length&&plan.blocks.length>1?Map.groupBy(plan.blocks,b=>b.source.id):null;
      for(const {source,from,to} of intervals){
        assertRenderActive(signal);
        const children=bySource?.get(source.id)?.map(block=>({block,...frameSpan(block.startMs/1000,block.endMs/1000,plan.profile?.fps)}));
        fingerprints.push(await pipeline.sourceFingerprint(source,from,to,children));
        if(children)for(const child of children)if(child.fingerprint)inventory.set(child.block,child.fingerprint);
      }
    }
    const signature=live?hashRender(['live',scope,plan.profileHash,fingerprints]):
      hashRender([scope,plan.profileHash,[...plan.snapshot.excluded].sort(),plan.snapshot.filterLottery,
        plan.linkmicEvents,fingerprints,null,pipeline.blockSeconds,plan.cameraEvents,plan.gifts?.stamp]);
    const pinReady=async entries=>{
      const unavailable=new Set();
      for(const ready of entries) {
        assertRenderActive(signal);const lease=await acquirePreparedVideo(cache,plan,ready.spec);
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
      if(await pipeline.sourceFingerprint(block.source,span.from,span.to)!==spec.sourceFingerprint)state=null;
    }
    let deferredReady;
    if(!state||state.signature!==signature||state.sourceShape!==sourceShape||(!live&&state.layout!==plan.layout)||state.revision!==cache.revision) {
      const retained=state&&previous?new Map(previous.ready.map(row=>[row.block.progressStamp,row])):null;
      state={signature,scope,sourceShape,fingerprints,layout:plan.layout,preparedSeconds:0,totalSeconds,bytes:0,missing:[],ready:[],
        ...(live?{live:true,cursor:previous?.cursor??0}:{})};
      const candidates=live?await cache.candidateBlocks?.(id,plan.profileHash,plan.plainProfileHash):null;
      for(const block of plan.blocks) {
        assertRenderActive(signal);
        const prior=block.progressStamp&&retained?.get(block.progressStamp);
        // progressStamp includes the exact block profile and the local overlays.
        if(prior){
          state.preparedSeconds+=seconds(block);state.bytes+=prior.bytes;state.ready.push({...prior,block});
          continue;
        }
        if(candidates&&!candidates.has(block.source.id+':'+block.startMs+':'+block.endMs)){
          state.missing.push(block);continue;
        }
        const spec=await pipeline.spec(plan,block,inventory.get(block)),lease=await acquirePreparedVideo(cache,plan,spec);
        if(lease){state.preparedSeconds+=seconds(block);state.bytes+=lease.bytes;leases.push(lease);state.ready.push({block,spec,bytes:lease.bytes});}
        else state.missing.push(block);
      }
      if(retained)await pinReady(state.ready.filter(r=>retained.get(r.block.progressStamp)?.spec===r.spec&&
        (cache.maxBytes!==Infinity||r.spec===audit?.spec)));
      state.revision=cache.revision;pipeline.preparationPlans.delete(id);pipeline.preparationPlans.set(id,state);
      while(pipeline.preparationPlans.size>2)pipeline.preparationPlans.delete(pipeline.preparationPlans.keys().next().value);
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
      const media=pipeline.media,policy=media.idlePolicy,decision=live||(automatic&&media.isRecording?.())?{concurrency:1,reason:'live-recording'}:policy?await policy.choose(id,signature,plan,state.missing,cache):{concurrency:1};
      const timing=media.preparationContext?.getStore();if(timing)timing.policy={...decision,...(plan.live?.pace??{})};
      let batch=state.missing.slice(0,decision.concurrency);
      const adjacent=state.missing.slice(0,2).map(b=>({...b,from:b.startMs/1000,to:b.endMs/1000}));
      const sequenceBytes=adjacent.reduce((sum,p)=>sum+Math.ceil((p.to-p.from)*2*1024**2),0);
      const cacheUsed=cache.maxBytes===Infinity?0:[...(cache.entries?.values()||[])].reduce((sum,e)=>sum+e.bytes,0);
      if(!live&&!automatic&&decision.concurrency===1&&!['last-block','cache-budget','disk-pressure','memory-pressure','small-device','resources-unavailable'].includes(decision.reason)&&
        pipeline.sequenceAllowed(plan,adjacent)&&cacheUsed+(cache.reserved||0)+sequenceBytes<=cache.maxBytes)batch=state.missing.slice(0,2);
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
          const sequence=capacity===1&&pipeline.sequenceAllowed(plan,parts)?renderRendezvous(parts.length,async(files,signal)=>{
            const selected=parts.flatMap((p,i)=>files[i]?[{...p,file:files[i]}]:[]);
            try{if(selected.length)await pipeline.renderSequence(plan,selected[0].source,selected,{signal,background:true});}
            catch(error){assertRenderActive(signal);pipeline.media.assertExportActive?.();if(pipeline.media.closed||mediaFailure(error)==='action')throw error;
              for(const p of selected)await pipeline.renderVideo(plan,p.source,p.from,p.to,p.file,{signal,background:true});}
          }):null;
          const results=await Promise.allSettled(blocks.map(async(block,index)=>{
            try{const lease=await pipeline.acquire(plan,block,{signal:batchSignal,background:true,...(sequence?{render:(file,options)=>sequence.render(index,file,options)}:{})});sequence?.skip(index);leases.push(lease);return {block,lease,spec:lease.spec??await pipeline.spec(plan,block)};}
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
          if(await pipeline.sourceFingerprint(source,from,to)!==fingerprints[i]){
            pipeline.preparationPlans.delete(id);return {done:false,preparedSeconds:0,totalSeconds,bytes:0};
          }
        }
        if(deferredReady)await pinReady(state.ready.slice(0,deferredReady));
      }
    }
    if(!state.missing.length)delete state.giftPlan;
    if(live){
      // Only complete, selected blocks with a stable codec and index reached
      // this inventory. The open tail is never backlog, even in a long take.
      const pendingSeconds=state.missing.length*liveBlockSeconds(plan.live.pace,pipeline.blockSeconds,plan.live.blockSeconds===30);
      const completedSeconds=state.preparedSeconds-beforeBatch;
      return {done:false,...report(),live:true,pendingSeconds,completedSeconds,
        ...(!state.missing.length?{waiting:plan.waiting||'tail',retryAfterMs:plan.retryAfterMs||10000,
          ...(plan.waiting==='tail'&&plan.nextEligibleAt!==undefined?{nextEligibleAt:plan.nextEligibleAt}:{})}:{})};
    }
    return {done:!state.missing.length&&state.revision===cache.revision&&pipeline.preparationPlans.get(id)===state,...report()};
  }catch(error){
    if(live&&error.code==='PREP_PICTURE_BUDGET'){
      const progress=pipeline.preparationPlans.get(id);
      return {done:false,preparedSeconds:progress?.preparedSeconds||0,totalSeconds:progress?.totalSeconds||0,
        bytes:progress?.bytes||0,live:true,waiting:'picture-budget',retryAfterMs:30000};
    }
    if(live&&['PREP_STALE','PREP_SOURCE_STALE','PREP_PENDING'].includes(error.code)){
      if(error.code!=='PREP_PENDING')pipeline.preparationPlans.delete(id);
      return {done:false,preparedSeconds:0,totalSeconds:0,bytes:0,live:true,
        waiting:error.code==='PREP_SOURCE_STALE'?'codec':'metadata',retryAfterMs:10000,stale:error.code!=='PREP_PENDING'};
    }
    throw error;
  }finally{try{for(const lease of leases)await lease.release();}finally{pipeline.operations.delete(operation);}}
}

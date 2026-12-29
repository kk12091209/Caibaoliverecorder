import test from 'node:test';
import assert from 'node:assert/strict';
import {foregroundRenderConcurrency,automaticExtraWorkers,preparedCpuWorker} from '../server/foreground-render-policy.js';
import {MediaScheduler} from '../server/media-scheduler.js';
import {RenderPipeline} from '../server/render-plan.js';
import {Media} from '../server/media.js';

const GiB=1024**3,tick=()=>new Promise(resolve=>setImmediate(resolve));
const plan={profile:{width:1920,height:1080,fps:60,encoder:{id:'h264_videotoolbox',hardware:true}}};
const parts=Array.from({length:6},(_,i)=>({source:{id:'source'},from:i*60,to:(i+1)*60}));
const resources=async()=>({cores:8,total:16*GiB,available:8*GiB});
function gate(){let resolve;return {promise:new Promise(r=>{resolve=r;}),resolve:()=>resolve()};}

test('long cold exports expand only on a measured encoder with enough CPU and memory',async()=>{
  assert.equal(await foregroundRenderConcurrency(plan,parts,{resources}),4);
  assert.equal(await foregroundRenderConcurrency(plan,parts,{resources,recording:true}),1);
  assert.equal(await foregroundRenderConcurrency({...plan,profile:{...plan.profile,encoder:{hardware:false}}},parts,{resources}),1);
  assert.equal(await foregroundRenderConcurrency({...plan,profile:{...plan.profile,encoder:{hardware:true,id:'h264_nvenc'}}},parts,{resources}),2);
  assert.equal(await foregroundRenderConcurrency(plan,parts.slice(0,2),{resources}),2);
  for(const cores of [3,4]){
    const sample=async()=>({cores,total:8*GiB,available:4*GiB});
    assert.equal(await foregroundRenderConcurrency(plan,parts.slice(0,2),{resources:sample}),cores===3?1:2);
  }
  for(const sample of [{cores:4,total:16*GiB,available:8*GiB},{cores:8,total:16*GiB,available:2*GiB}])
    assert.equal(await foregroundRenderConcurrency(plan,parts,{resources:async()=>sample}),2);
  assert.equal(await foregroundRenderConcurrency({...plan,profile:{...plan.profile,width:3840,height:2160}},parts,{resources:async()=>({cores:8,total:16*GiB,available:5*GiB})}),2);
  assert.equal(await foregroundRenderConcurrency(plan,parts,{resources:async()=>{throw Error('sample unavailable');}}),2);
});

test('four foreground workers reserve preview capacity and recording blocks additional workers',async()=>{
  let recording=false,capacity=4;const scheduler=new MediaScheduler({recording:()=>recording,foregroundLimit:()=>capacity});
  const hold=gate(),events=[];
  const work=name=>async()=>{events.push(name);await hold.promise;};
  const pending=Array.from({length:5},(_,i)=>scheduler.run('foreground',null,work(`render${i}`)));
  pending.push(scheduler.run('interactive',null,work('preview')));
  await tick();assert.equal(scheduler.active.size,5);assert.ok(events.includes('preview'));assert.equal(scheduler.queue.length,1);
  recording=true;hold.resolve();await Promise.all(pending);assert.equal(scheduler.active.size,0);
  const live=gate();const queued=[scheduler.run('foreground',null,()=>live.promise),scheduler.run('foreground',null,()=>live.promise),scheduler.run('interactive',null,()=>live.promise)];
  await tick();assert.equal(scheduler.active.size,2);assert.equal(scheduler.queue.length,1);live.resolve();await Promise.all(queued);
  scheduler.close();
});

test('a four-session failure drains siblings, keeps completed blocks and retries at two',async()=>{
  const scopes=[],media={store:{},idlePolicy:{resources},withForegroundBatch:async(capacity,work)=>{scopes.push(capacity);return work();}};
  const renderer=new RenderPipeline(media,()=>''),calls=new Map(),completed=gate();let active=0;
  renderer.inspect=async()=>({encodingSignature:'same'});
  renderer.renderVideo=async(_plan,_source,from,_to,_file,{signal})=>{
    calls.set(from,(calls.get(from)||0)+1);active++;
    try{
      if(scopes.length===1){
        if(from===0){completed.resolve();return;}
        if(from===60){await completed.promise;await tick();throw Error('GPU session limit');}
        await new Promise(resolve=>signal.aborted?resolve():signal.addEventListener('abort',resolve,{once:true}));
        throw Object.assign(Error('cancelled'),{name:'AbortError'});
      }
      assert.ok(active<=2,'the previous four-worker attempt must fully settle');await tick();
    }finally{active--;}
  };
  const result=await renderer.renderForegroundParts(plan,parts,'/unused');
  assert.deepEqual(scopes,[4,2]);assert.equal(calls.get(0),1);assert.equal(result.workers,2);assert.equal(result.parallelRetry,true);assert.equal(active,0);
  assert.equal(result.files.length,6);
});

test('foreground capacity is restored after cancellation or failure',async()=>{
  const fake={foregroundBatches:new Set(),scheduler:{drain(){}}};
  await assert.rejects(Media.prototype.withForegroundBatch.call(fake,4,async()=>{assert.equal([...fake.foregroundBatches][0].capacity,4);throw Error('cancelled');}),/cancelled/);
  assert.equal(fake.foregroundBatches.size,0);
});

test('a single available hardware session is retained after both parallel budgets fail',async()=>{
  const scopes=[],media={store:{},idlePolicy:{resources},withForegroundBatch:async(capacity,work)=>{scopes.push(capacity);return work();}};
  const renderer=new RenderPipeline(media,()=>''),rendered=[];
  renderer.inspect=async()=>({encodingSignature:'same'});
  renderer.renderVideo=async(_plan,_source,from)=>{if(scopes.at(-1)>1)throw Error('one hardware session available');rendered.push(from);};
  const result=await renderer.renderForegroundParts(plan,parts,'/unused');
  assert.deepEqual(scopes,[4,2,1]);assert.equal(result.workers,1);assert.equal(result.serialRetry,true);
  assert.deepEqual(rendered,parts.map(p=>p.from));
});

test('cancellation drains expanded workers without starting a lower-budget retry',async()=>{
  const scopes=[],media={store:{},idlePolicy:{resources},withForegroundBatch:async(capacity,work)=>{scopes.push(capacity);return work();}};
  const renderer=new RenderPipeline(media,()=>'' );let active=0;
  renderer.renderVideo=async()=>{active++;try{await tick();throw Object.assign(Error('cancelled'),{name:'AbortError'});}finally{active--;}};
  await assert.rejects(renderer.renderForegroundParts(plan,parts,'/unused'),{name:'AbortError'});
  assert.deepEqual(scopes,[4]);assert.equal(active,0);
});

test('single-encoder probes serialize independent overlay blocks even on large hosts',async()=>{
  const only={profile:{...plan.profile,encoder:{id:'h264_qsv',hardware:true,maxSessions:1}}};
  assert.equal(await foregroundRenderConcurrency(only,parts,{resources}),1);
});

test('automatic exports expand to two only with healthy measured headroom and retreat during recording',async()=>{
  const auto={...plan,automatic:true};
  assert.equal(await foregroundRenderConcurrency(auto,parts,{resources}),2);
  assert.equal(await foregroundRenderConcurrency(auto,parts,{resources,recording:true}),1);
  for(const state of [null,{cores:2,total:8*GiB,available:5*GiB},{cores:8,total:16*GiB,available:2*GiB}]){
    assert.equal(await foregroundRenderConcurrency(auto,parts,{resources:async()=>state}),1);
  }
  const {balancedSpans,frameSpan}=await import('../server/render-timeline.js');
  const cuts=balancedSpans(.017,122.03,60,true);
  assert.equal(cuts.length,4);
  assert.equal(cuts.reduce((sum,c)=>sum+frameSpan(c.from,c.to,60).frames,0),frameSpan(.017,122.03,60).frames);
});

test('extra automatic workers require idle hardware, AC power and a cool sample, then retire on interaction or pressure',async()=>{
  const good={supported:true,source:'macos-native',sampledAt:Date.now(),thermal:'nominal',acPower:true,
    lowPowerMode:false,totalMemoryBytes:16*GiB,availableMemoryBytes:8*GiB,cpuUsage:.2};
  const auto={...plan,fullExport:true,automatic:true,sourceExport:{duration:720}};
  const batch=[...parts,...parts];
  const m={idlePolicy:{resources},exportLoad:async()=>good,previews:new Map()};
  const check=await automaticExtraWorkers(m,auto,batch);
  assert.equal(await check(),true);
  m.previews.set('new',true);assert.equal(await check(),false);
  m.previews.clear();assert.equal(await check(),false);
  for(const change of [{lowPowerMode:true},{acPower:false},{thermal:'fair'},{thermal:'critical'},{cpuUsage:.4},
    {supported:false},{availableMemoryBytes:2*GiB},{sampledAt:Date.now()-30000}]){
    assert.equal(await automaticExtraWorkers({...m,exportLoad:async()=>({...good,...change})},auto,batch),undefined);
  }
  const first=await automaticExtraWorkers({...m,exportLoad:async()=>good},{...auto,profile:{...plan.profile,
    encoder:{hardware:true,id:'h264_nvenc'}}},batch);
  assert.equal(first,undefined);
  assert.equal(await automaticExtraWorkers(m,auto,[...batch,{repairSpec:{}}]),undefined);
  assert.equal(await automaticExtraWorkers(m,auto,parts),undefined);
  assert.equal(await automaticExtraWorkers({...m,isRecording:()=>true},auto,batch),undefined);
  let sample=good;
  const monitor=await automaticExtraWorkers({...m,exportLoad:async()=>sample},auto,batch);
  sample={...good,cpuUsage:.93,sampledAt:good.sampledAt+1};
  assert.equal(await monitor(),false);
});

test('a burst lets preview run immediately; no fifth encoder or new parallel job may start during recording',async()=>{
  let recording=false;
  const scheduler=new MediaScheduler({recording:()=>recording,automaticLimit:()=>4,foregroundLimit:()=>4});
  const hold=gate(),order=[];
  const rendering=Array.from({length:6},(_,i)=>scheduler.run('automatic',null,async()=>{order.push(i);await hold.promise;}));
  await tick();assert.deepEqual(order,[0,1,2,3]);
  const action=gate();
  const preview=scheduler.run('interactive',null,async()=>{order.push('user');await action.promise;});
  await tick();assert.equal(order[4],'user');
  recording=true;hold.resolve();await tick();
  assert.ok(scheduler.active.size<=2);
  action.resolve();await Promise.all([...rendering,preview]);
  assert.deepEqual(order,[0,1,2,3,'user',4,5]);
  scheduler.close();
});

test('automatic full exports stop drawing new extra blocks once recording starts',{timeout:5000},async()=>{
  const scoped=[],entered=[],wait=gate(),launched=gate();let recording=false,active=0;
  const m={store:{},idlePolicy:{resources},isRecording:()=>recording,withForegroundBatch:async(capacity,work)=>{scoped.push(capacity);return work();},
    exportLoad:async()=>({source:'macos-native',supported:true,sampledAt:Date.now(),acPower:true,lowPowerMode:false,
      thermal:'nominal',totalMemoryBytes:16*GiB,availableMemoryBytes:9*GiB,cpuUsage:.2})};
  const renderer=new RenderPipeline(m,()=>''),auto={...plan,automatic:true,fullExport:true,sourceExport:{duration:720}};
  renderer.inspect=async()=>({encodingSignature:'consistent'});
  renderer.renderVideo=async()=>{
    active++;entered.push(active);
    if(entered.length===4){recording=true;launched.resolve();}
    await wait.promise;await tick();active--;
  };
  const batch=Array.from({length:12},(_,i)=>({source:parts[0].source,from:i*60,to:(i+1)*60}));
  const task=renderer.renderForegroundParts(auto,batch,'work');
  await launched.promise;assert.deepEqual(entered,[1,2,3,4]);
  wait.resolve();await task;
  assert.deepEqual(scoped,[4]);
  assert.equal(entered.length,12);
  assert.ok(entered.slice(6).every(n=>n<=2));
});

const cpuPlan={fullExport:true,profile:{width:720,height:1280,fps:60,encoder:{hardware:false,id:'libx264',threads:4}}};
const partial=parts.map((part,i)=>i?part:{...part,file:'warm.mp4',cached:true});
const cpuHost=(change={})=>({store:{},idlePolicy:{threads:2,mode:'adaptive'},previews:new Map(),
  livePreparationResources:async()=>({supported:true,source:'windows-native',acPower:true,lowPowerMode:false,sampledAt:Date.now(),
    cores:8,totalMemoryBytes:16*GiB,availableMemoryBytes:6*GiB,cpuUsage:.18,...change})});

test('a partially cached software export only recovers the foreground thread budget with fresh power and load data',async()=>{
  for(const change of [{cores:4},{totalMemoryBytes:8*GiB},{availableMemoryBytes:3*GiB},{acPower:false},{lowPowerMode:true},
    {cpuUsage:null},{cpuUsage:.41},{sampledAt:Date.now()-22000},{source:'other'},{source:'macos-native',thermal:'fair'}]){
    assert.equal(await preparedCpuWorker(cpuHost(change),cpuPlan,partial),undefined);
  }
  const host=cpuHost(),check=await preparedCpuWorker(host,cpuPlan,partial);
  assert.equal(await check('next'),true);
  for(const change of [{live:{}},{preparing:true},{fullExport:false},{cpuCheckpoints:true},
    {profile:{...cpuPlan.profile,encoder:{...cpuPlan.profile.encoder,threads:2}}}]){
    assert.equal(await preparedCpuWorker(host,{...cpuPlan,...change},partial),undefined);
  }
  assert.equal(await preparedCpuWorker(host,cpuPlan,parts),undefined);
  assert.equal(await preparedCpuWorker(host,cpuPlan,[...partial,{repairSpec:{}}]),undefined);
  assert.equal(await preparedCpuWorker({...host,isRecording:()=>true},cpuPlan,partial),undefined);
  assert.equal(await preparedCpuWorker({...host,livePreparationResources:async()=>{throw Error('missing');}},cpuPlan,partial),undefined);
  const mac=await preparedCpuWorker(cpuHost({source:'macos-native',thermal:'nominal'}),cpuPlan,partial);
  assert.equal(await mac('running'),true);
  host.livePreparationResources=cpuHost({cpuUsage:.91}).livePreparationResources;
  assert.equal(await check('running'),false);
  host.livePreparationResources=cpuHost().livePreparationResources;
  assert.equal(await check('next'),false,'do not oscillate within one export');
});

test('the spare CPU worker drops its unfinished interval on preview and preserves all completed blocks',{timeout:10000},async()=>{
  const media=cpuHost(),renderer=new RenderPipeline(media,()=>''),begin=gate(),calls=[];
  const timer=setTimeout(()=>begin.resolve(),4000);
  const operation={};media.exportContext={getStore:()=>operation};
  renderer.inspect=async()=>({encodingSignature:'same'});
  renderer.renderVideo=async(_plan,_source,from,_to,_file,{signal})=>{
    calls.push(from);
    if(from===60)await begin.promise;
    if(from===120&&calls.filter(item=>item===120).length===1){
      media.previews.set('user',true);
      begin.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      throw Object.assign(Error('yield'),{code:'PREP_CANCELLED'});
    }
  };
  try{
    const result=await renderer.renderForegroundParts(cpuPlan,partial,'/unused');
    assert.equal(result.reusedSeconds,60);assert.equal(result.files.length,partial.length);
    assert.deepEqual(calls.toSorted((a,b)=>a-b),[60,120,120,180,240,300]);
    assert.equal(operation.reducedParallelism,true);
    assert.ok(!operation.assistedBlocks);
  }finally{clearTimeout(timer);}
});

test('a cancellation of the whole export cannot restart a secondary software interval',async()=>{
  const media=cpuHost(),renderer=new RenderPipeline(media,()=>''),scopes=[];
  media.withForegroundBatch=async(capacity,work)=>{scopes.push(capacity);return work();};
  renderer.renderVideo=async()=>{await tick();throw Object.assign(Error('user cancelled'),{code:'EXPORT_CANCELLED'});};
  await assert.rejects(renderer.renderForegroundParts(cpuPlan,partial,'/unused'),{code:'EXPORT_CANCELLED'});
  assert.deepEqual(scopes,[2]);
});

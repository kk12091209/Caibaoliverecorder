import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick,setTimeout as delay} from 'node:timers/promises';
import {cooperativeLevel,configureCooperation,resumeCooperation,renderAssisted} from '../server/cooperative-encoding.js';
import {appleWorkerBudget} from '../server/foreground-render-policy.js';
import {RenderPipeline} from '../server/render-plan.js';
import {assertRenderActive} from '../server/render-layout.js';
import {exportMetrics} from '../server/export-metrics.js';
import {videoMetadata} from '../server/export-encoding.js';

const GiB=1024**3;
const resources=async()=>({cores:10,total:16*GiB,available:6*GiB});
const sample=()=>({supported:true,source:'macos-native',sampledAt:Date.now(),acPower:true,lowPowerMode:false,thermal:'fair',
  totalMemoryBytes:16*GiB,availableMemoryBytes:5*GiB,cpuUsage:.22});
const source={id:'capture',closed:2};
const parts=Array.from({length:18},(_,i)=>({from:i*60,to:(i+1)*60,source}));
function createPlan(){
  const size={width:720,height:1280};
  return {fullExport:true,automatic:true,profile:{...size,fps:60,arguments:['-g','120','-bf','0'],
    encoder:{id:'h264_videotoolbox',hardware:true}},info:{...size,hasAvcColorDescription:false},sourceExport:{duration:1080,canCopyStreams:true,entries:[{source}]}};
}
const meta={encodingSignature:'High,level32,avcC',videoStreams:1,codec:'h264',audioStreams:0,
  fps:60,frames:3600,bFrames:0,startTime:0,duration:60};

test('only measured long full AVC profiles can use a software contributor',async()=>{
  const plan=createPlan();
  assert.equal(cooperativeLevel(plan),'3.2');
  const size={width:1920,height:1080};
  assert.equal(cooperativeLevel({...plan,profile:{...plan.profile,...size},info:size}),'4.2');
  const changes=[{fullExport:false},{live:true},{cpuCheckpoints:true},{linkmicEvents:[{}]},{cameraEvents:[{}]},
    ...[{width:1279},{fps:30},{encoder:{hardware:true,id:'h264_nvenc'}},{encoder:{...plan.profile.encoder,maxSessions:1}}]
      .map(patch=>({profile:{...plan.profile,...patch}})),
    ...[{canCopyStreams:false},{duration:90},{entries:[{source:{closed:1}}]},{entries:[{source},{source}]}]
      .map(patch=>({sourceExport:{...plan.sourceExport,...patch}}))];
  for(const patch of changes)assert.equal(cooperativeLevel({...plan,...patch}),undefined);
  const media={exportAcceleration:'auto',ffmpeg:'external/ffmpeg',idlePolicy:{resources},exportLoad:async()=>sample()};
  const job={};
  await configureCooperation(media,job,plan,parts);
  assert.equal(plan.assist,undefined);
  assert.equal(job.cooperativeAvc,undefined);
});

test('a resumed assisted checkpoint keeps its hardware profile without requiring the optional tool',async()=>{
  const job={processingRecovery:{completedSteps:5},cooperativeAvc:1},plan=createPlan();
  assert.equal(resumeCooperation(job,plan),true);
  assert.equal(resumeCooperation({processingRecovery:{}},plan),false);
  for(const change of [{cached:true},{file:'old.mp4'},{repairSpec:{}},{reuse:{}}]){
    const cached=createPlan();
    await configureCooperation({},job,cached,[...parts,change]);
    assert.equal(cached.profile.cooperativeAvc,undefined);
  }
  await configureCooperation({},job,plan,parts);
  assert.equal(plan.profile.cooperativeAvc,1);
  assert.deepEqual(plan.profile.arguments.slice(-4),['-profile:v','high','-level:v','3.2']);
  assert.equal(plan.assist,undefined);
});

test('cooperation measures the first hardware block and retires on missing power, CPU, memory or thermal headroom',async()=>{
  let current=sample();
  const media={idlePolicy:{resources},exportLoad:async()=>current};
  const offer=()=>appleWorkerBudget(media,createPlan().profile,true);
  for(const changes of [{acPower:false},{lowPowerMode:true},{thermal:'serious'},{thermal:'critical'},{sampledAt:0},
    {availableMemoryBytes:3*GiB},{totalMemoryBytes:8*GiB},{source:'windows-native'},{supported:false}]){
    current={...sample(),...changes};
    assert.equal(await offer(),undefined);
  }
  current=sample();
  for(const enter of [{closed:true},{previews:new Map([['active',1]])},{isRecording:()=>true},
     {canStartAutomaticMedia:()=>false},{idlePolicy:{mode:'single',resources}},
     {idlePolicy:{resources:async()=>({...await resources(),cores:8})}}]){
    assert.equal(await appleWorkerBudget({...media,...enter},createPlan().profile,true),undefined);
  }
  const busy=await offer();current={...sample(),cpuUsage:.66};
  assert.equal(await busy(),false);
  current=sample();assert.equal(await busy(),false);
  const check=await offer();
  assert.equal(await check(),true);
  current={...sample(),sampledAt:Date.now()+1,cpuUsage:.68};assert.equal(await check(),true);
  current={...sample(),sampledAt:Date.now()+2,cpuUsage:.92};assert.equal(await check(),false);
  current=sample();assert.equal(await check(),false);
});

function mocked(behavior){
  const operation={stages:{},route:'prepared-v9',started:performance.now(),controller:new AbortController()},plan=createPlan();
  plan.assist={level:'3.2',permit:async()=>true,tool:'/test/ffmpeg'};
  const calls=[],saved=[],media={store:{},idlePolicy:{resources},previews:new Map(),exportContext:{getStore:()=>operation}};
  const renderer=new RenderPipeline(media,()=>{});
  const checkpoint={run:async(_key,render,names)=>{
    const result=await render();
    saved.push(names[0]);return result;
  }};
  renderer.renderVideo=async(_plan,_source,from,_to,file,options)=>{
    const cpu=!!options.assisted;
    calls.push({cpu,from,file});
    if(cpu){
      assert.equal(options.assisted.tool,plan.assist.tool);
      assert.ok(options.assisted.arguments.includes('libx264'));
      assert.ok(options.assisted.arguments.some(arg=>arg.includes('stitchable=1')));
    }
    await tick();
    const info=await behavior?.({cpu,from,file,options,media,calls,renderer})||meta;
    renderer.encodedInfo.set(file,info);
    return info;
  };
  const run=()=>renderer.renderForegroundParts(plan,parts,'work',{checkpoint});
  return {run,calls,saved,operation,renderer,media,plan};
}

test('memory reservations charge only unallocated buffers and keep a strict runtime floor',async()=>{
  let current={...sample(),availableMemoryBytes:3.9*GiB};
  const offer=()=>appleWorkerBudget({idlePolicy:{resources},exportLoad:async()=>current},createPlan().profile,true);
  assert.equal(await offer(),undefined);
  current={...sample(),availableMemoryBytes:4.5*GiB};
  const check=await offer();
  current={...sample(),availableMemoryBytes:3.8*GiB};
  assert.equal(await check('next'),true);
  current={...sample(),availableMemoryBytes:3.21*GiB};
  assert.equal(await check('running'),true);
  current={...sample(),availableMemoryBytes:3.19*GiB};
  assert.equal(await check('running'),false);
  current=sample();assert.equal(await check('next'),false);
});

test('a busy first read defers assistance without stalling any hardware worker',{timeout:5000},async()=>{
  for(const permanent of [true,false]){
    const {run,plan,calls,saved}=mocked();
    let checks=0;
    plan.assist.permit=async phase=>phase==='next'&&(++checks<=3||permanent)?null:true;
    await run();
    assert.ok(checks>3);
    assert.equal(calls.some(c=>c.cpu),!permanent);
    assert.equal(saved.length,parts.length);
    assert.equal(new Set(saved).size,parts.length);
  }
  let current={...sample(),cpuUsage:.74};
  const budget=await appleWorkerBudget({idlePolicy:{resources},exportLoad:async()=>current},createPlan().profile,true);
  assert.equal(await budget('next'),null);
  current={...current,sampledAt:current.sampledAt+1,cpuUsage:.3};
  assert.equal(await budget('next'),true);
  assert.equal(budget.threads,3);
  current={...current,sampledAt:current.sampledAt+1,cpuUsage:.46};
  const moderate=await appleWorkerBudget({idlePolicy:{resources},exportLoad:async()=>current},createPlan().profile,true);
  assert.equal(await moderate('next'),true);
  assert.equal(moderate.threads,2);
  current={...current,sampledAt:current.sampledAt+1,cpuUsage:.84};
  assert.equal(await moderate('running'),true);
  assert.equal(await moderate('next'),null);
  current={...current,sampledAt:current.sampledAt+1,cpuUsage:.31};
  assert.equal(await moderate('next'),true);
  assert.equal(moderate.threads,1);
  current={...current,sampledAt:current.sampledAt+1,cpuUsage:.96};
  assert.equal(await moderate('running'),false);
});

test('one contiguous assisted interval, all files in order, exactly one checkpoint per block',async()=>{
  const {run,calls,saved,operation}=mocked();
  const result=await run(),assisted=calls.filter(x=>x.cpu).map(x=>x.from);
  assert.equal(result.workers,3);
  assert.equal(assisted.length,operation.assistedBlocks);
  assert.equal(operation.assistedSeconds,assisted.length*60);
  assert.ok(assisted.length>=2);
  assert.ok(assisted.every((t,i)=>t===(parts.length-3-i)*60));
  assert.equal(new Set(saved).size,parts.length);assert.equal(saved.length,parts.length);
  assert.equal(result.renderedSeconds,1080);assert.equal(result.reusedSeconds,0);
  assert.deepEqual(result.files.map(x=>x.file),calls.slice().sort((a,b)=>a.from-b.from).map(x=>x.file));
  const record=exportMetrics({id:'test',mode:'dual',encoder:'h264_videotoolbox'},operation);
  assert.equal(record.metrics.assistedSeconds,assisted.length*60);
  assert.match(record.summary,/CPU 协同编码/);
  const retried=exportMetrics({id:'test',mode:'dual',encoder:'libx264',preparationFallback:'new profile'},
    {...operation,route:'regular-v1'});
  assert.equal(retried.metrics.assistedSeconds,undefined);
  assert.doesNotMatch(retried.summary,/CPU 协同编码/);
});

test('unsafe headers, frame loss, offsets and encoder rejection return only the uncommitted segment',async()=>{
  for(const issue of [{encodingSignature:'different'},{startTime:.01},{frames:3599},{bFrames:1},{duration:59.8},
    {fps:30},{audioStreams:1},{videoStreams:2},{codec:'hevc'},'failure','late','stalled']){
    const {run,calls,saved,operation}=mocked(async({cpu})=>{
      if(!cpu)return;
      if(issue==='failure')throw new Error('tool unavailable');
      if(issue==='stalled')throw Object.assign(new Error('watchdog'),{code:'MEDIA_STALLED'});
      if(issue==='late'){await delay(20);return {...meta,encodingSignature:'bad'};}
      return {...meta,...issue};
    });
    const result=await run();
    assert.equal(operation.assistFallback,issue==='failure'?'encoder':issue==='stalled'?'stalled':'format');
    assert.equal(result.files.length,parts.length);
    assert.equal(calls.filter(x=>x.cpu).length,1);
    assert.equal(new Set(calls.filter(x=>!x.cpu).map(x=>x.from)).size,parts.length);
    assert.equal(calls.length,parts.length+1);
    assert.equal(saved.length,parts.length);
    assert.equal(new Set(saved).size,parts.length);
    assert.equal(operation.assistedBlocks,undefined);
  }
});

test('preview and recording can take the CPU back during encoding without abandoning completed blocks',{timeout:6000},async()=>{
  for(const preview of [true,false]){
    const {run,calls,saved,operation}=mocked(async({media,cpu,options})=>{
      if(!cpu)return;
      if(preview)media.previews.set('user',{});
      else media.isRecording=()=>true;
      try{await delay(2000,null,{signal:options.signal});}
      catch(error){
        if(preview)assertRenderActive(options.signal);
        throw error;
      }
      assert.fail('CPU worker failed to yield');
    });
    await run();
    assert.equal(operation.assistFallback,'pressure');
    assert.equal(calls.filter(x=>x.cpu).length,1);assert.equal(saved.length,parts.length);
  }
});

test('disk and user cancellation errors are terminal even when only a CPU segment fails',async()=>{
  for(const code of ['EIO','ENOSPC','EPERM','EXPORT_CANCELLED','ABORT_ERR','PREP_CANCELLED']){
    const {run,calls}=mocked(({cpu})=>{if(cpu)throw Object.assign(new Error('terminal'),{code});});
    await assert.rejects(run(),{code});assert.equal(calls.filter(x=>x.cpu).length,1);
  }
  const {renderer,plan}=mocked();
  const c=new AbortController();c.abort();
  renderer.renderVideo=async()=>meta;
  await assert.rejects(renderAssisted(renderer,plan,{source,from:0,to:60,duration:60,file:'unused'},meta,{signal:c.signal}),{name:'AbortError'});
});

test('AVC colour metadata prevents a wasted software encode without changing the source or resumed clock',async()=>{
  const video={codec_type:'video',codec_name:'h264',width:720,height:1280,extradata_hash:'avcC'};
  const read=fields=>videoMetadata([{...video,...fields}]);
  const untagged=read({color_primaries:'unknown',color_space:'unspecified'});
  assert.equal(untagged.hasAvcColorDescription,false);
  for(const field of ['color_primaries','color_transfer','color_space']){
    const info=read({[field]:'bt709'});
    assert.equal(info.hasAvcColorDescription,true);
    const plan={...createPlan(),info,power:'normal'};
    await configureCooperation({get exportAcceleration(){assert.fail('must skip before opening the worker');}},{},plan,parts);
    assert.equal(plan.assist,undefined);assert.equal(plan.profile.cooperativeAvc,undefined);
    const old={processingRecovery:{route:'prepared-v9'},cooperativeAvc:1};
    assert.ok(resumeCooperation(old,plan));
    await configureCooperation({},old,plan,parts);
    assert.equal(plan.profile.cooperativeAvc,1);
    assert.equal(plan.assist,undefined);
  }
  const legacy=createPlan();delete legacy.info.hasAvcColorDescription;
  await configureCooperation({get exportAcceleration(){assert.fail('uncertain old metadata');}},{},legacy,parts);
  let checked=false;
  await configureCooperation({get exportAcceleration(){checked=true;return 'software';}},{},{...createPlan(),info:untagged},parts);
  assert.ok(checked);
});

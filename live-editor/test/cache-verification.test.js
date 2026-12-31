import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {VerificationBudget,verificationRate} from '../server/cache-verification.js';
import {acquireForExport,cacheNotes} from '../server/export-cache-audit.js';
import {foregroundParts} from '../server/render-foreground.js';
import {frameSpan,renderBlocks} from '../server/render-timeline.js';
import {exportMetrics} from '../server/export-metrics.js';

const sample=()=>({supported:true,source:'windows-native',sampledAt:Date.now(),cpuUsage:.35,
  cores:8,totalMemoryBytes:16*1024**3,availableMemoryBytes:6*1024**3,acPower:true,lowPowerMode:false});
const mediaInfo={codec:'h264',width:1280,height:720,videoStreams:1,pixelFormat:'yuv420p',
  audioStreams:0,frames:1800,encodingSignature:'fixture',fps:60,bFrames:0,duration:30,startTime:0};
const source={id:'test-source',start:0,duration:3810.252,closed:2};
const profile={fps:60,width:1280,height:720,encoder:{id:'h264_amf',hardware:true}};
const segment={source,from:0,to:source.duration};
const part={...segment,startMs:0,endMs:30000,to:30};
function fixture(){
  const op={controller:new AbortController(),stages:{},started:performance.now(),duration:source.duration};
  const state={live:false,health:'healthy',releases:0,decodes:0};
  const lease=()=>({release:()=>{state.releases++;},file:'synthetic.mp4'});
  const blocks=renderBlocks([source],30).filter(b=>b.endMs<=3690000);
  const entries=new Map(blocks.map(b=>[source.id+':'+b.startMs+':'+b.endMs,
    {spec:{sessionId:'session',sourceId:source.id,startMs:b.startMs,endMs:b.endMs}}]));
  const cache={entries,emptySession:async()=>false,async acquire(spec,options){
    if(spec.startMs>=3690000)return null;
    await options.budget.admit();
    if(!await options.recover('synthetic.mp4')){options.reason='legacyFailed';return null;}
    options.recovered='legacy';
    return lease();
  }};
  const media={closed:false,renderCache:cache,exportContext:{getStore:()=>op},exportSignal:()=>op.controller.signal,
    isRecording:()=>state.live,cacheWriterHealth:()=>({state:state.health}),livePreparationResources:async()=>sample(),
    probe:async()=>mediaInfo,process:async(args,{onFrame})=>{state.decodes++;onFrame(1800);}};
  const pipeline={media,encodedInfo:new Map(),spec:async(_,b)=>({startMs:b.startMs,sourceFingerprint:'fixed'})};
  const plan={id:'session',fullExport:true,profile,blocks:renderBlocks([source],60,60,undefined,new Set(entries.keys()))};
  return {state,op,media,pipeline,plan};
}

test('late recording at 510s retries the interrupted legacy block and retains all 3690 seconds', {timeout:15000},async()=>{
  const {state,op,media,pipeline,plan}=fixture(),leases=[];
  let interrupted=false,paced=0;
  media.process=async(args,{onFrame,signal})=>{
    if(++state.decodes===18){
      state.live=true;state.health='observing';onFrame(400);
      interrupted=signal.aborted;state.health='healthy';return;
    }
    if(state.live){assert.ok(args.includes('-readrate'));paced++;}
    onFrame(1800);
  };
  const pieces=await foregroundParts(pipeline,plan,[segment],leases);
  assert.ok(interrupted);assert.equal(paced,106);
  assert.equal(leases.length,123);
  assert.equal(pieces.length,126);
  assert.equal(pieces.filter(p=>!p.cached).reduce((n,p)=>n+frameSpan(p.from,p.to,60).duration,0),120.25);
  assert.equal(op.cacheWaits,1);
  assert.deepEqual(cacheNotes(op.cacheAudit).stats,{inventory:3690,missing:120.25,legacy:3690,paced:3180});
  const {summary}=exportMetrics({id:'job',mode:'dual',encoder:'h264_amf'},op);
  assert.match(summary,/核验让位 1 次/);assert.doesNotMatch(summary,/旧片段解码或时钟不符/);
  for(const l of leases)l.release();assert.equal(state.releases,123);
});

test('pending validation is cancellable and a changed source is never admitted',{timeout:10000},async()=>{
  for(const mode of ['abort','source']){
    const {state,op,pipeline,plan}=fixture();
    state.live=true;state.health='pressure';
    const pending=acquireForExport(pipeline,plan,part,await pipeline.spec(plan,part),{});
    await delay(20);
    assert.match(op.renderPhase,/等待录制/);
    if(mode==='abort')op.controller.abort();
    else {pipeline.spec=async()=>({sourceFingerprint:'changed'});state.live=false;}
    await assert.rejects(pending,e=>mode==='abort'?e.name==='AbortError':e.code==='SOURCE_CHANGED');
    assert.equal(state.decodes,0);
  }
});

test('bad clocks still miss a single block, while thermal and writer pressure only defer',async()=>{
  const {state,op,pipeline,plan,media}=fixture(),audit={};
  state.live=true;
  media.probe=async()=>({...mediaInfo,frames:1799});
  assert.equal(await acquireForExport(pipeline,plan,part,await pipeline.spec(plan,part),audit),null);
  assert.equal(audit.legacyFailed,30);
  assert.equal(state.decodes,0);
  const gate=new VerificationBudget(media,op.controller.signal,op);
  await gate.admit();assert.equal(gate.rate.threads,2);
  state.health='pressure';assert.throws(()=>gate.check(),{code:'CACHE_VERIFY_DEFERRED'});
  state.health='healthy';media.livePreparationResources=async()=>({...sample(),thermal:'serious'});
  await assert.rejects(gate.admit(),{code:'CACHE_VERIFY_DEFERRED'});
  state.live=false;await gate.admit();assert.equal(gate.rate.readRate,0);
  assert.equal(verificationRate(undefined).threads,1);
  assert.equal(verificationRate({...sample(),cpuUsage:.98}),null);
  assert.equal(verificationRate({...sample(),sampledAt:1}).readRate,6);
});

test('zero reuse explains verified misses without exposing raw settings, exceptions or cached input as a hit',()=>{
  const job={id:'sample',mode:'dual',encoder:'h264_amf'};
  const metrics=(cacheAudit,extra={})=>exportMetrics(job,{controller:new AbortController(),started:10,stages:{},
    platform:'douyin',duration:60,output:{reused:0,rendered:60},cacheAudit,...extra},200);
  for(const [audit,code] of [
    [{inventory:0,missing:60},'empty'],[{inventory:60,profile:60},'profile'],
    [{inventory:60,layout:30,missing:15},'layout'],[{inventory:60,source:60},'source'],
    [{inventory:60,digestMismatch:40,legacyFailed:20},'integrity'],
    [{inventory:60,boundary:60},'boundary'],[{inventory:60,unavailable:60},'unavailable'],
  ]){
    const result=metrics({...audit,'private-user':42});
    assert.equal(result.metrics.cacheMiss,code);
    assert.equal(result.metrics.cacheRatio,0);
    assert.equal(result.metrics.platform,'douyin');
    assert.match(result.summary,/平台 抖音/);
    assert.match(result.summary,/未复用原因/);
    assert.doesNotMatch(JSON.stringify(result),/private-user/);
  }
  assert.equal(metrics({inventory:0},{emptyLiveReason:'protected'}).metrics.cacheMiss,'protected');
  assert.equal(metrics({inventory:60,profile:60},{emptyLiveReason:'protected'}).metrics.cacheMiss,'profile');
  assert.equal(metrics({inventory:60,missing:30},{incompatibleBlocks:true}).metrics.cacheMiss,'incompatible');
  assert.equal(metrics({inventory:60,profile:30},{output:{reused:30,rendered:30}}).metrics.cacheMiss,undefined);
  assert.equal(metrics({inventory:0},{failed:true}).metrics.cacheMiss,undefined);
  assert.doesNotMatch(JSON.stringify(metrics({inventory:0},{emptyLiveReason:'private-user',platform:'private-user'})),/private-user/);
});

test('short cached intervals with a changed profile are distinguished from absent files',async()=>{
  const {op,media,plan,pipeline}=fixture();
  media.renderCache.acquire=async()=>null;
  const spec={sessionId:'session',sourceId:source.id,startMs:0,endMs:60000,profileHash:'requested'};
  const audit={};
  const minute={...part,endMs:60000,to:60};
  await acquireForExport(pipeline,plan,minute,spec,audit);
  assert.equal(audit.profile,60);
  for(const item of media.renderCache.entries.values())item.spec.profileHash='requested';
  await acquireForExport(pipeline,plan,minute,spec,audit);
  assert.equal(audit.boundary,60);
  assert.equal(audit.missing,undefined);
  assert.equal(op.cacheWaits,undefined);
});

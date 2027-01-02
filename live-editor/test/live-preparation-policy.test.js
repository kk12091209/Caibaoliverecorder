import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { LivePreparationPolicy } from '../server/live-preparation-policy.js';
import { liveSystemResources,liveResourceHelperPath } from '../server/live-system-resources.js';

const GiB=1024**3,base={recordingIdentity:'one',recordingCount:1,recordingHealthy:true,sourceReady:true,foreground:false,hardwareAvailable:true};
function fixture(options={}) {
  let time=0,resource={supported:true,acPower:true,lowPowerMode:false,thermal:'nominal',totalMemoryBytes:16*GiB,availableMemoryBytes:6*GiB,cpuUsage:.2};
  const policy=new LivePreparationPolicy({now:()=>time,resources:async()=>({...resource,sampledAt:time}),...options});
  return {policy,now:()=>time,setTime:value=>{time=value;},advance:value=>{time+=value;},resource,
    evaluate:(context={})=>policy.evaluate({...base,...context}),ready:async()=>{await policy.evaluate(base);time+=30000;return policy.evaluate(base);}};
}

test('live work starts only after a healthy observation and grants one global token',async()=>{
  const f=fixture();assert.equal((await f.evaluate()).reason,'health-observation');f.advance(29999);assert.equal((await f.evaluate()).allowed,false);
  f.advance(1);assert.equal((await f.evaluate()).allowed,true);const token=f.policy.start('one');assert.ok(token);
  assert.equal(f.policy.start('one'),null);assert.equal((await f.evaluate()).reason,'already-processing');
  assert.equal((await f.evaluate({recordingIdentity:'two'})).urgent,true);
  assert.equal(f.policy.finish({identity:'one'}),false);assert.equal(f.policy.finish(token),true);assert.equal(f.policy.finish(token),false);
});

test('actual work and cancelled work repay their complete duty budget through rest',async()=>{
  const f=fixture();await f.ready();const token=f.policy.start('one');f.advance(13000);f.policy.finish(token);
  let result=await f.evaluate();assert.equal(result.reason,'work-budget');assert.equal(result.usedMs,13000);assert.equal(result.urgent,false);
  f.advance(31000);assert.equal((await f.evaluate()).allowed,true);const next=f.policy.start('one');f.advance(5000);f.policy.finish(next,{outcome:'interrupted'});
  result=await f.evaluate();assert.equal(result.reason,'work-budget');assert.equal(result.usedMs,18000);
  assert.equal(f.policy.state('one').failures,0);
});

test('a long block is allowed to finish and cannot create immediate follow-up work',async()=>{
  const f=fixture();await f.ready();const token=f.policy.start('one');f.advance(40000);
  assert.equal((await f.evaluate()).reason,'already-processing');assert.equal((await f.evaluate()).urgent,false);
  f.policy.finish(token);const result=await f.evaluate();assert.equal(result.usedMs,40000);assert.ok(result.retryAfterMs>90000);
  f.advance(result.retryAfterMs);assert.equal((await f.evaluate()).allowed,true);
});

test('foreground, readiness and busy CPU are pauses without failure escalation',async()=>{
  const f=fixture();await f.ready();assert.equal((await f.evaluate({foreground:true})).urgent,false);
  assert.equal((await f.evaluate({sourceReady:false})).reason,'source-not-ready');
  f.resource.cpuUsage=.8;assert.equal((await f.evaluate()).reason,'cpu-busy');
  f.resource.cpuUsage=.2;f.resource.thermal='fair';assert.equal((await f.evaluate()).reason,'thermal-warm');
  assert.equal(f.policy.state('one').failures,0);
});

test('recording incidents latch once, cool down, and disable the third incident for that recording',async()=>{
  const f=fixture();await f.ready();const token=f.policy.start('one');
  for(let incident=1;incident<=3;incident++){
    const bad=await f.evaluate({recordingHealthy:false});assert.equal(bad.urgent,true);assert.equal(f.policy.state('one').failures,incident);
    await f.evaluate({recordingHealthy:false});assert.equal(f.policy.state('one').failures,incident);
    if(incident===1)f.policy.finish(token,{outcome:'interrupted'});
    if(incident<3){assert.equal((await f.evaluate()).reason,'recovery-cooldown');f.advance(incident===1?60000:120000);assert.equal((await f.evaluate()).reason,'health-observation');f.advance(30000);assert.equal((await f.evaluate()).allowed,true);}
  }
  f.advance(1000000);assert.equal((await f.evaluate()).reason,'disabled-for-recording');
  assert.equal((await f.evaluate({recordingIdentity:'new'})).reason,'health-observation');f.advance(30000);assert.equal((await f.evaluate({recordingIdentity:'new'})).allowed,true);
});

test('processing errors use the same bounded fallback, interruption does not',async()=>{
  const f=fixture();await f.ready();const token=f.policy.start('one');f.advance(1000);f.policy.finish(token,{outcome:'failure'});
  assert.equal(f.policy.state('one').failures,1);assert.equal((await f.evaluate()).reason,'recovery-cooldown');
});

test('initial or missing recorder telemetry observes without consuming the incident budget',async()=>{
  const f=fixture();for(let i=0;i<5;i++){assert.equal((await f.evaluate({recordingHealthy:false,recordingState:'observing'})).reason,'recording-observation');f.advance(30000);}
  assert.equal(f.policy.state('one').failures,0);assert.equal((await f.evaluate({recordingHealthy:undefined})).reason,'recording-observation');
  assert.equal((await f.evaluate()).reason,'health-observation');f.advance(30000);assert.equal((await f.evaluate()).allowed,true);
});

test('unsafe recorder, ingest, loop, thermal and memory signals request urgent cancellation',async()=>{
  for(const context of [{recordingWriteHealthy:false},{ingestLagMs:16000},{loopDelayMs:300}]){
    const f=fixture();await f.ready();assert.equal((await f.evaluate(context)).urgent,true);assert.equal(f.policy.state('one').failures,1);
  }
  for(const update of [{thermal:'serious'},{thermal:'critical'},{availableMemoryBytes:GiB}]){
    const f=fixture();await f.ready();Object.assign(f.resource,update);assert.equal((await f.evaluate()).urgent,true);
  }
});

test('unknown, stale, unsupported and low-power resources fail closed without inventing a thermal state',async()=>{
  for(const update of [{supported:false},{acPower:null},{lowPowerMode:undefined},{thermal:'unknown'},{totalMemoryBytes:undefined},{availableMemoryBytes:undefined}]){
    const f=fixture();await f.ready();const token=f.policy.start('one');Object.assign(f.resource,update);
    const result=await f.evaluate();assert.equal(result.allowed,false);assert.equal(result.urgent,true);f.policy.finish(token,{outcome:'interrupted'});
  }
  for(const sample of [{sampledAt:-31000},{sampledAt:1001}]){
    const f=fixture({resources:async()=>({supported:true,...sample})});assert.equal((await f.evaluate()).reason,'resources-stale');
  }
  const f=fixture({resources:async()=>{throw Error('helper unavailable');}});assert.equal((await f.evaluate()).allowed,false);
});

test('grants expire, clock changes pause, and simultaneous checks cannot restore obsolete permission',async()=>{
  const f=fixture();await f.ready();f.advance(1001);assert.equal(f.policy.start('one'),null);
  f.setTime(1);assert.equal((await f.evaluate()).reason,'clock-changed');assert.equal(f.policy.start('one'),null);
  let resolve;const queued=fixture({healthyMs:0,resources:()=>new Promise(r=>{resolve=r;})});
  const pending=queued.evaluate();await queued.evaluate({recordingCount:2});resolve({...queued.resource,sampledAt:0});
  assert.equal((await pending).reason,'superseded');assert.equal(queued.policy.start('one'),null);
});

function samplerFixture() {
  let now=0,calls=0,mode='ok',tick=0;
  const sampler=liveSystemResources({platform:'darwin',now:()=>now,totalMemory:()=>16*GiB,
    cpus:()=>[{times:{idle:++tick*80,user:tick*20,sys:0,nice:0,irq:0}}],
    query:async(file)=>{calls++;await Promise.resolve();if(mode==='error')throw Error('unavailable');
      if(file==='/usr/bin/memory_pressure')return {stdout:mode==='memory-invalid'?'unknown':'System-wide memory free percentage: 40%'};
      return {stdout:JSON.stringify({version:1,sampledAt:mode==='stale'?now-6000:now,acPower:true,lowPowerMode:false,thermal:mode==='thermal-unknown'?'unknown':'nominal'})};}});
  return {sampler,calls:()=>calls,setMode:value=>{mode=value;},advance:value=>{now+=value;}};
}

test('system resources coalesce, refresh infrequently and never reuse healthy samples after a failed refresh',async()=>{
  const f=samplerFixture();const samples=await Promise.all([f.sampler(),f.sampler(),f.sampler()]);assert.equal(f.calls(),2);assert.equal(samples[0].supported,true);
  assert.equal(samples[0].availableMemoryBytes,16*GiB*.4);assert.equal(samples[0].cpuUsage,null);
  f.advance(9999);await f.sampler();assert.equal(f.calls(),2);f.advance(1);assert.ok(Math.abs((await f.sampler()).cpuUsage-.2)<1e-9);
  f.setMode('error');f.advance(10000);assert.equal((await f.sampler()).supported,false);assert.equal(f.calls(),6);
  await f.sampler();assert.equal(f.calls(),6,'failed probes also have a bounded retry interval');
});

test('malformed native or memory samples and unsupported platforms cannot enable live work',async()=>{
  for(const mode of ['memory-invalid','thermal-unknown','stale']){const f=samplerFixture();f.setMode(mode);assert.equal((await f.sampler()).supported,false);}
  const unsupported=liveSystemResources({platform:'win32',windowsHelper:null,query:()=>assert.fail('must not launch a Mac helper')});
  assert.deepEqual((await unsupported()).reason,'platform-unavailable');
  assert.equal(liveResourceHelperPath({root:'/source/live-editor',env:{}}),path.join('/source','.tools/runtime/resources/live-system-resources'));
  assert.equal(liveResourceHelperPath({root:'/App.app/Contents/Resources/live-editor',env:{}}),path.join('/App.app/Contents/Resources','runtime/resources/live-system-resources'));
});

test('Windows reads real power flags from the desktop host, measures CPU deltas and discards stale health',async()=>{
  let t=10000,called=0,idle=100,broken=false;
  const power={version:1,acPower:true,lowPowerMode:false};
  const sampler=liveSystemResources({platform:'win32',windowsHelper:'C:\\app\\录播机.exe',cores:()=>8,
    totalMemory:()=>16*GiB,freeMemory:()=>8*GiB,now:()=>t,
    cpus:()=>[{times:{idle,user:t-idle,sys:0,nice:0,irq:0}}],
    query:async(file,args)=>{
      called++;assert.equal(file,'C:\\app\\录播机.exe');assert.deepEqual(args,['--live-power']);
      if(broken)throw Error('not installed');
      return {stdout:JSON.stringify({...power,sampledAt:t})};
    }});
  const one=await sampler();
  assert.equal(one.source,'windows-native');
  assert.equal(one.cpuUsage,null);assert.equal(one.thermal,undefined);
  t+=10000;idle+=8000;
  const [a,b]=await Promise.all([sampler(),sampler()]);
  assert.equal(a,b);assert.equal(called,2);assert.ok(Math.abs(a.cpuUsage-.2)<1e-8);
  const policy=new LivePreparationPolicy({resources:sampler,now:()=>t,healthyMs:0});
  assert.ok((await policy.evaluate(base)).allowed);
  const token=policy.start('one');assert.ok(token);
  t+=10000;idle+=8000;power.lowPowerMode=true;
  const saving=await policy.evaluate(base);
  assert.equal(saving.reason,'power-saving');assert.equal(saving.urgent,true);
  policy.finish(token,{outcome:'interrupted'});
  t+=10000;broken=true;assert.equal((await sampler()).supported,false);
  t+=10000;broken=false;power.lowPowerMode=false;
  assert.equal((await policy.evaluate(base)).reason,'cpu-observation');
  t+=10000;idle+=8000;power.acPower=undefined;
  assert.equal((await sampler()).supported,false);
});

test('Windows with no thermal reading uses stricter CPU, writer and memory limits, never a fabricated temperature',async()=>{
  const win=()=>{const f=fixture();Object.assign(f.resource,{source:'windows-native',thermal:undefined,cores:8});return f;};
  for(const change of [{cores:2},{cores:undefined},{cpuUsage:null},{cpuUsage:.63},{cpuUsage:NaN},{availableMemoryBytes:2.9*GiB},{acPower:false}]){
    const f=win();Object.assign(f.resource,change);assert.equal((await f.ready()).allowed,false);
  }
  const f=win();assert.equal((await f.ready()).allowed,true);
  assert.equal((await f.evaluate({ingestLagMs:5001})).reason,'ingest-behind');
  const g=win();await g.ready();assert.ok(g.policy.start('one'));g.resource.cpuUsage=.96;
  assert.equal((await g.evaluate()).urgent,true);
});

const softwareWriter={hardwareAvailable:false,softwareAvailable:true,recordingWriteHealthy:true,
  writeLatencyMs:15,indexWriteLatencyMs:5,ingestLagMs:0,loopDelayMs:20};
function cpuFixture({platform='windows-native',cores=4,total=8,...rest}={}){
  const f=fixture();
  Object.assign(f.resource,{source:platform,cores,totalMemoryBytes:total*GiB,thermal:platform==='macos-native'?'nominal':undefined,...rest});
  const evaluate=change=>f.evaluate({...softwareWriter,...change});
  return {...f,evaluate,ready:async()=>{await evaluate();f.advance(30000);return evaluate();}};
}

test('one proven CPU encoder can use spare time on modest Windows and Mac devices at a bounded rate',async()=>{
  for(const platform of ['windows-native','macos-native'])for(const [cores,total,readRate,maxPixels] of
      [[4,8,1,1280*720],[6,16,1.5,1280*720],[8,8,1,1280*720],[8,16,2.5,1920*1080]]){
    const f=cpuFixture({platform,cores,total});
    assert.equal((await f.evaluate()).reason,'health-observation');
    f.advance(30000);
    const result=await f.evaluate();
    assert.equal(result.allowed,true);assert.deepEqual(result.pace,{mode:'software',readRate,maxPixels});
    const token=f.policy.start('one');assert.ok(token);assert.equal(f.policy.start('one'),null);
    f.resource.cpuUsage=.62;f.advance(20000);assert.equal((await f.evaluate()).reason,'already-processing');
    f.advance(44000);f.policy.finish(token);
    f.resource.cpuUsage=.15;const rest=await f.evaluate();
    assert.equal(rest.reason,'work-budget');assert.ok(rest.retryAfterMs>149000);
  }
});

test('software cannot start on a missing probe, unknown resource, stale writer, battery, pressure or hot device',async()=>{
  for(const change of [{cores:3},{total:4},{availableMemoryBytes:2.7*GiB},{cpuUsage:.29},{cpuUsage:null},
    {platform:'macos-native',thermal:'fair'},{platform:'other',thermal:'nominal'},{acPower:false},{lowPowerMode:true}]){
    assert.equal((await cpuFixture(change).ready()).allowed,false,JSON.stringify(change));
  }
  for(const change of [{softwareAvailable:undefined},{ingestLagMs:undefined},{ingestLagMs:2100},{loopDelayMs:150},
    {writeLatencyMs:151},{indexWriteLatencyMs:undefined},{writeLatencyMs:undefined},{recordingWriteHealthy:undefined}]){
    const f=cpuFixture();await f.ready();assert.equal((await f.evaluate(change)).allowed,false);
    assert.equal(f.policy.start('one'),null);
  }
});

test('preview, indexing or CPU pressure promptly interrupt paced work without exhausting the recorder fault budget',async()=>{
  for(const change of [{foreground:true},{writeLatencyMs:190},{ingestLagMs:2500},{loopDelayMs:208},{cpu:true}]){
    const f=cpuFixture();await f.ready();const token=f.policy.start('one');assert.ok(token);
    if(change.cpu)f.resource.cpuUsage=.8;
    const d=await f.evaluate(change);assert.equal(d.allowed,false);assert.equal(d.urgent,true);
    f.policy.finish(token,{outcome:'interrupted'});assert.equal(f.policy.state('one').failures,0);
  }
  const f=fixture();await f.ready();assert.ok(f.policy.start('one'));
  assert.equal((await f.evaluate({foreground:true})).urgent,true);
});

test('measured warm Macs allow one paced hardware worker only when headroom is proven',async()=>{
  const f=fixture();Object.assign(f.resource,{source:'macos-native',cores:8,thermal:'fair'});
  const r=await f.ready();assert.equal(r.allowed,true);assert.equal(r.pace.mode,'hardware');assert.equal(r.pace.readRate,4);
  f.resource.cpuUsage=.5;const busy=await f.evaluate();assert.equal(busy.reason,'cpu-busy');assert.equal(busy.allowed,false);
  f.resource.cpuUsage=null;assert.equal((await f.evaluate()).reason,'cpu-observation');
  f.resource.cpuUsage=.1;f.resource.availableMemoryBytes=2.8*GiB;assert.equal((await f.evaluate()).allowed,false);
  f.resource.availableMemoryBytes=5*GiB;f.resource.thermal='serious';assert.equal((await f.evaluate()).urgent,true);
});

test('native Mac CPU counters must span a fresh interval even after a failed query or a long sleep',async()=>{
  const f=samplerFixture();
  const first=await f.sampler();assert.ok(first.cores>=1);assert.equal(first.cpuUsage,null);
  f.advance(10000);assert.ok((await f.sampler()).cpuUsage>0);
  f.advance(40000);assert.equal((await f.sampler()).cpuUsage,null);
  f.setMode('error');f.advance(10000);assert.equal((await f.sampler()).supported,false);
  f.setMode('ok');f.advance(10000);assert.equal((await f.sampler()).cpuUsage,null);
});

test('an isolated index flush neither discards 30 seconds of writer history nor interrupts a healthy block',async()=>{
  const f=cpuFixture();await f.ready();
  assert.equal((await f.evaluate({indexWriteLatencyMs:210})).reason,'index-pressure');
  f.advance(4999);assert.equal((await f.evaluate()).allowed,false);
  f.advance(1);assert.equal((await f.evaluate()).allowed,true);
  const token=f.policy.start('one');assert.ok(token);
  assert.equal((await f.evaluate({loopDelayMs:110})).urgent,false);
  f.advance(1000);assert.equal((await f.evaluate()).reason,'already-processing');
  f.advance(1000);assert.equal((await f.evaluate({indexWriteLatencyMs:208})).urgent,false);
  f.advance(1000);assert.equal((await f.evaluate({indexWriteLatencyMs:196})).urgent,true);
  f.policy.finish(token,{outcome:'interrupted'});
  assert.equal(f.policy.state('one').failures,0);
});

test('the first short CPU checkpoint keeps the 90 s recording tail',async()=>{
  const f=cpuFixture();await f.ready();
  assert.equal((await f.evaluate({sourceSeconds:101.99})).allowed,false);
  assert.equal((await f.evaluate({sourceSeconds:102})).allowed,true);
  const g=cpuFixture({cores:8,total:16});await g.ready();
  assert.equal((await g.evaluate({sourceSeconds:119.9})).allowed,false);
  assert.equal((await g.evaluate({sourceSeconds:120})).allowed,true);
  const h=fixture();await h.ready();
  assert.equal((await h.evaluate({sourceSeconds:149})).allowed,false);
});

test('limited Windows devices need measured headroom even when a GPU is present',async()=>{
  const f=fixture();Object.assign(f.resource,{source:'windows-native',cores:4,totalMemoryBytes:7.5*GiB,availableMemoryBytes:3.5*GiB,thermal:undefined});
  const d=await f.ready();assert.equal(d.allowed,true);assert.deepEqual(d.pace,{mode:'hardware',readRate:2,maxPixels:1920*1080});
  assert.ok(f.policy.start('one'));f.resource.cpuUsage=.81;assert.equal((await f.evaluate()).urgent,true);
  const g=cpuFixture({cores:8,total:7.6});assert.equal((await g.ready()).pace.readRate,1);
  const busy=cpuFixture({cores:8,total:7.6,cpuUsage:.28});assert.equal((await busy.ready()).allowed,false);
  assert.equal((await cpuFixture({total:6.8}).ready()).reason,'small-device');
  assert.equal((await cpuFixture({platform:'macos-native',total:7.6}).ready()).reason,'small-device');
});

test('a single delayed idle poll re-observes a proven healthy writer without spending its failure allowance',async()=>{
  const f=cpuFixture();await f.ready();
  const delay={recordingState:'healthy',loopDelayMs:422};
  const result=await f.evaluate(delay);
  assert.equal(result.reason,'event-loop-pressure');assert.equal(result.allowed,false);
  assert.equal(f.policy.state('one').failures,0);
  f.advance(1000);assert.equal((await f.evaluate()).reason,'health-observation');
  f.advance(29999);assert.equal((await f.evaluate()).allowed,false);
  f.advance(1);assert.equal((await f.evaluate()).allowed,true);assert.ok(f.policy.start('one'));
  assert.equal((await f.evaluate(delay)).urgent,true);assert.equal(f.policy.state('one').failures,1);
  const g=cpuFixture();await g.ready();await g.evaluate(delay);g.advance(1000);
  assert.equal((await g.evaluate(delay)).urgent,true);assert.equal(g.policy.state('one').failures,1);
  for(const change of [{ingestLagMs:1},{writeLatencyMs:101},{indexWriteLatencyMs:165},{loopDelayMs:550}]){
    const h=cpuFixture();await h.ready();
    assert.equal((await h.evaluate({...delay,...change})).urgent,true);
    assert.equal(h.policy.state('one').failures,1);
  }
});

test('the hardware grid remains on half minutes across changing thermal measurements and preserves tail headroom',async()=>{
  const f=fixture();Object.assign(f.resource,{source:'macos-native',cores:8});
  await f.ready();assert.equal((await f.evaluate({sourceSeconds:119})).allowed,false);
  const normal=await f.evaluate({sourceSeconds:120});assert.equal(normal.allowed,true);
  assert.equal(normal.blockSeconds,30);
  f.resource.thermal='fair';const warm=await f.evaluate({sourceSeconds:121});
  assert.equal(warm.pace.mode,'hardware');assert.equal(warm.blockSeconds,normal.blockSeconds);
  const h=fixture();Object.assign(h.resource,{source:'windows-native',cores:8,thermal:undefined});
  assert.equal((await h.ready()).blockSeconds,30);
});

// Feed the real admission policy one observation per second, including the
// rest intervals. A clock jump alone must never unlock higher throughput.
function continuous({cores=10,total=16,windows=false,software=false,adaptive=true,thermal='fair',writerClock=false}={}){
  const f=fixture({adaptive});
  Object.assign(f.resource,{cpuUsage:.15,cores,totalMemoryBytes:total*GiB,source:windows?'windows-native':'macos-native',thermal:windows?undefined:thermal});
  const context={...softwareWriter,hardwareAvailable:!software,softwareAvailable:software,writerSource:'flv-1',generation:2,
    recordingState:'healthy',sourceSeconds:500};
  const check=(change={})=>f.evaluate({...context,...(writerClock?{writerAdvancedAt:f.now()}:{}),...change});
  async function tick(seconds,changes={}){
    let result;
    for(let i=0;i<seconds;i++){
      context.sourceSeconds++;f.advance(1000);result=await check(changes);
    }
    return result;
  }
  async function unit(pendingSeconds=120,work=8,outcome='success'){
    const decision=await check();assert.equal(decision.allowed,true,decision.reason);
    const token=f.policy.start('one');assert.ok(token);assert.equal(f.policy.start('one'),null);
    await tick(work);f.policy.finish(token,{outcome,pendingSeconds,completedSeconds:decision.blockSeconds});
    return decision;
  }
  async function build(pending=120){
    await check();await tick(30);assert.ok(!(await unit(pending)).catchUp);await tick(22);
    assert.ok(!(await unit(pending)).catchUp);return tick(22);
  }
  return {...f,context,check,tick,unit,build};
}

test('a measured backlog raises one worker’s pace and duty only after productive healthy blocks',async()=>{
  for(const [profile,rate,budget,block] of [
    [{},6,22000,30],[{windows:true,cores:4,total:8},2.5,20000,30],
    [{thermal:'nominal'},undefined,24000,30],[{windows:true,software:true,cores:4,total:8},1.25,20000,12],
    [{software:true,thermal:'nominal',cores:6},1.75,22000,12],[{windows:true,software:true,cores:8},3.25,22000,30]
  ]){
    const f=continuous(profile),decision=await f.build();
    assert.equal(decision.catchUp,true);assert.equal(decision.allowed,true);
    assert.equal(decision.pace?.readRate,rate);assert.equal(decision.blockSeconds,block);assert.equal(decision.budgetMs,budget);
    const token=f.policy.start('one');assert.equal(token.budgetMs,budget);assert.equal(token.catchUp,true);
    assert.equal((await f.check()).reason,'already-processing');
  }
});

test('do not accelerate the safety tail, stale estimates, an edited scope, missing measurements or a reference run',async()=>{
  for(const pending of [0,30,59,NaN,Infinity,-5]){
    const f=continuous();assert.ok(!(await f.build(pending)).catchUp);
  }
  const fixed=continuous({adaptive:false});assert.ok(!(await fixed.build()).catchUp);
  const f=continuous();await f.build();
  for(const override of [{ingestLagMs:1},{indexWriteLatencyMs:121},{writeLatencyMs:81},{loopDelayMs:80},{recordingWriteHealthy:undefined}]){
    assert.ok(!(await f.check(override)).catchUp);
  }
  for(const change of [{generation:3},{writerSource:'flv-2'},{sourceSeconds:1},{foreground:true},{recordingCount:2}]){
    const g=continuous();await g.build();
    assert.ok(!(await g.check(change)).catchUp);assert.ok(!(await g.check()).catchUp);
  }
  const h=continuous();await h.build();h.advance(60000);assert.ok(!(await h.check()).catchUp);
  const i=continuous();await i.build();i.resource.cpuUsage=.39;assert.ok(!(await i.check()).catchUp);
  i.resource.cpuUsage=.1;i.resource.availableMemoryBytes=3.3*GiB;assert.ok(!(await i.check()).catchUp);
});

test('pressure interrupts a faster unit and restores its full base rest without losing the recording',async()=>{
  for(const [change,resource,reason] of [
    [{writeLatencyMs:151},{},'recording-write-pressure'],[{loopDelayMs:170},{},'event-loop-pressure'],
    [{indexWriteLatencyMs:255},{},'index-pressure'],[{ingestLagMs:1200},{},'ingest-behind'],
    [{},{cpuUsage:.7},'cpu-busy'],[{},{acPower:false},'power-saving'],[{},{lowPowerMode:true},'power-saving'],
    [{},{availableMemoryBytes:2.9*GiB},'memory-pressure'],[{foreground:true},{},'foreground'],
    [{recordingCount:2},{},'single-recording-required']
  ]){
    const f=continuous();await f.build();const token=f.policy.start('one');
    await f.tick(6);const saved={...f.resource};Object.assign(f.resource,resource);
    const stop=await f.check(change);assert.equal(stop.reason,reason);assert.equal(stop.urgent,true);
    f.policy.finish(token,{outcome:'interrupted'});Object.assign(f.resource,saved);
    assert.equal(f.policy.state('one').failures,0);
    const early=await f.tick(13);assert.equal(early.allowed,false);
    assert.ok(!(await f.tick(35)).catchUp);
  }
});

test('budget and pace fall back as soon as a measured backlog drains or the CPU is no longer idle',async()=>{
  const f=continuous();await f.build();assert.ok((await f.unit(120)).catchUp);
  // At 22 s after start the measured 8 s block has repaid 8 * 60 / 22.
  const lighter=await f.tick(14);assert.equal(lighter.allowed,true);assert.equal(lighter.catchUp,true);
  f.resource.cpuUsage=.39;const base=await f.check();assert.equal(base.budgetMs,18000);assert.equal(base.reason,'work-budget');
  f.resource.cpuUsage=.2;await f.tick(8);await f.unit(0);const drained=await f.tick(22);
  assert.equal(drained.allowed,true);assert.equal(drained.budgetMs,18000);assert.ok(!drained.catchUp);assert.equal(drained.pace.readRate,4);
});

test('spaced recorder stalls recover only after ten observed minutes and five verified minutes, hard errors stay',async()=>{
  const f=continuous();await f.check();const incidents=()=>f.policy.state('one').failures;
  await f.check({loopDelayMs:550});await f.tick(91);assert.equal(incidents(),1);
  // 9 productive half-minutes in more than ten minutes of healthy observations.
  for(let i=0;i<9;i++){await f.unit();await f.tick(62);}
  assert.equal(incidents(),1);await f.unit();assert.equal(incidents(),0);
  await f.check({recordingWriteHealthy:false});assert.equal(incidents(),1);
  await f.tick(91);await f.unit(120,8,'failure');assert.equal(incidents(),2);
  await f.tick(151);
  for(let i=0;i<12;i++){await f.unit();await f.tick(52);}
  assert.equal(incidents(),1,'encoding failure remains a strike');
  await f.check({recordingHealthy:false});await f.tick(151);
  assert.equal((await f.check({loopDelayMs:600})).reason,'disabled-for-recording');
  assert.equal((await f.tick(700)).reason,'disabled-for-recording');
});

test('time jumps, cache checks and stopped or stale writers cannot retire a fault or create acceleration',async()=>{
  const f=continuous();await f.check({ingestLagMs:16000});await f.tick(91);
  const state=f.policy.state('one');f.advance(3600000);
  for(let i=0;i<12;i++){await f.unit();await f.tick(22);}
  assert.equal(state.failures,1);
  f.context.generation++;await f.tick(620);
  for(let i=0;i<3;i++){
    const token=f.policy.start('one');assert.ok(token);await f.tick(2);
    f.policy.finish(token,{outcome:'success'});await f.tick(28);
  }
  assert.equal(state.failures,1);assert.ok(!(await f.check()).catchUp);
  f.context.generation++;await f.check();
  for(let n=0;n<700;n++){f.advance(1000);await f.check();}
  assert.equal(state.feedback.observedMs,0);
});

test('the one-second grant includes time spent obtaining resource measurements',async()=>{
  const f=fixture();await f.ready();
  const expired=await f.evaluate({writerCheckedAt:28999});
  assert.equal(expired.reason,'recording-observation');assert.equal(f.policy.start('one'),null);
  assert.equal((await f.evaluate({writerCheckedAt:29100})).allowed,true);
  f.advance(101);assert.equal(f.policy.start('one'),null);
  assert.equal((await f.evaluate({writerCheckedAt:30500})).allowed,false);
  assert.equal((await f.evaluate({writerSource:'a'})).allowed,true);
  const job=f.policy.start('one');assert.ok(job);
  const changed=await f.evaluate({writerSource:'b'});assert.equal(changed.urgent,true);
  assert.equal(changed.reason,'recording-changed');f.policy.finish(job,{outcome:'interrupted'});
});

test('accelerator setbacks clear after real successful retries, previews never count as pressure failures',async()=>{
  const f=continuous();await f.build();
  const state=f.policy.state('one');
  const job=f.policy.start('one');await f.tick(5);
  f.resource.cpuUsage=.72;assert.equal((await f.check()).urgent,true);
  f.policy.finish(job,{outcome:'interrupted'});
  assert.equal(state.feedback.fastStrikes,1);f.resource.cpuUsage=.18;
  for(let i=0;i<6;i++){
    await f.tick(22);assert.ok(!(await f.unit()).catchUp);
  }
  for(let i=0;i<3;i++){
    await f.tick(22);assert.ok((await f.unit()).catchUp);
  }
  assert.equal(state.feedback.fastStrikes,0);
  await f.tick(22);
  const preview=f.policy.start('one');assert.equal(preview.catchUp,true);
  assert.equal((await f.check({foreground:true})).urgent,true);f.policy.finish(preview,{outcome:'interrupted'});
  assert.equal(state.feedback.fastStrikes,0);assert.equal(state.feedback.baseStrikes,0);
});

test('the last pending block can drain without starting a boost for a lone block',async()=>{
  const f=continuous();await f.build(60);
  assert.equal((await f.unit(30)).catchUp,true);
  const last=await f.tick(22);assert.equal(last.catchUp,true);
  f.resource.cpuUsage=.385;assert.ok(!(await f.check()).catchUp,'the last unit still needs actual headroom');
  f.resource.cpuUsage=.2;await f.unit(0);const done=await f.tick(22);
  assert.ok(!done.catchUp);assert.equal(done.budgetMs,18000);
  assert.ok(!(await continuous().build(30)).catchUp);
});

test('a recent CPU sample during rest preserves the backlog but never overrides the wait or CPU gate',async()=>{
  for(const [load,keep] of [[.43,true],[.6,false]]){
    const f=continuous();await f.build();
    f.resource.cpuUsage=load;
    const paused=await f.tick(10);assert.equal(paused.allowed,false);assert.equal(paused.reason,'cpu-busy');
    f.resource.cpuUsage=.20;assert.equal((await f.tick(4)).allowed,false);
    const allowed=await f.tick(1);
    assert.equal(allowed.allowed,true);assert.equal(!!allowed.catchUp,keep);
  }
  const f=continuous();await f.build();f.resource.cpuUsage=.43;await f.tick(100);
  f.resource.cpuUsage=.2;assert.ok(!(await f.tick(5)).catchUp,'stale inventory cannot unlock faster work');
});

test('separate writer and index pressure reports retain the same immediate stop and recovery protections',async()=>{
  for(const [write,index,reason] of [[1,553,'index-pressure'],[520,9,'recording-write-pressure'],[520,553,'recording-write-pressure'],[undefined,553,'recording-write-pressure']]){
    const f=cpuFixture();await f.ready();const job=f.policy.start('one');
    const d=await f.evaluate({recordingWriteHealthy:false,writeLatencyMs:write,indexWriteLatencyMs:index});
    assert.equal(d.reason,reason);assert.equal(d.urgent,true);assert.equal(d.retryAfterMs,60000);
    const s=f.policy.state('one');assert.equal(s.failures,1);assert.equal(s.feedback.transientFailures,1);
    f.policy.finish(job,{outcome:'interrupted'});
    assert.equal((await f.evaluate()).reason,'recovery-cooldown');
  }
  for(const [change,reason] of [[{loopDelayMs:160},'event-loop-pressure'],[{ingestLagMs:2001},'ingest-behind'],[{indexWriteLatencyMs:480},'index-pressure']]){
    const f=cpuFixture();await f.ready();const d=await f.evaluate(change);
    assert.equal(d.reason,reason);assert.equal(d.allowed,false);assert.equal(f.policy.state('one').failures,0);
  }
});

// Approximate a 252 ms editor stall during a foreground hold. A single
// delayed index write and a slow recorder are different signals.
function pausedWriter(){
  const f=cpuFixture({cores:8,total:16});
  let now=0;
  const poll=(span,change={})=>{
    f.advance(span);now+=span;
    return f.evaluate({foreground:true,recordingState:'healthy',writerSource:'source-a',generation:1,
      writerAdvancedAt:now-50,sourceSeconds:1500+now/1000,writeLatencyMs:.8,...change});
  };
  const delay=(change={})=>poll(1000,{loopDelayMs:252.45,indexWriteLatencyMs:302,...change});
  return {...f,poll,delay};
}

test('a single foreground stall cannot permanently park a healthy recording after two real incidents',async()=>{
  const f=pausedWriter(),state=f.policy.state('one');
  for(const wait of [60000,120000]){
    assert.equal((await f.poll(1000,{recordingWriteHealthy:false,writeLatencyMs:520})).urgent,true);
    await f.poll(wait,{foreground:false});assert.equal((await f.poll(30000,{foreground:false})).allowed,true);
  }
  assert.equal(state.failures,2);
  await f.poll(1000);
  const hold=await f.delay();assert.equal(hold.allowed,false);assert.equal(hold.urgent,false);
  assert.equal(hold.reason,'event-loop-pressure');assert.equal(f.policy.start('one'),null);
  assert.equal(state.failures,2);assert.equal(state.disabled,false);
  assert.equal((await f.poll(1000)).reason,'foreground');
  assert.equal((await f.poll(1000,{foreground:false})).reason,'health-observation');
  assert.equal((await f.poll(29999,{foreground:false})).allowed,false);
  const ready=await f.poll(1,{foreground:false});assert.equal(ready.allowed,true);assert.ok(!ready.catchUp);
  assert.equal(state.failures,2,'no previous incident was erased');
  const token=f.policy.start('one');assert.ok(token);
  const busy=await f.delay();assert.equal(busy.urgent,true);assert.equal(busy.reason,'disabled-for-recording');
  assert.equal(busy.disabledBy,'event-loop-pressure');
  f.policy.finish(token,{outcome:'interrupted'});
  assert.equal((await f.poll(400000,{foreground:false})).reason,'disabled-for-recording');
});

test('a foreground recheck blocks grants until both the original and the index advance and latency subsides',async()=>{
  const f=pausedWriter();await f.delay();
  for(const change of [
    {writerAdvancedAt:950},{sourceSeconds:1501},{indexWriteLatencyMs:151},{loopDelayMs:101}
  ]){
    const r=await f.poll(500,{foreground:false,...change});
    assert.equal(r.allowed,false);assert.equal(r.reason,'event-loop-pressure');
    assert.equal(f.policy.start('one'),null);
  }
  assert.equal((await f.poll(500,{foreground:false})).reason,'health-observation');
  assert.equal(f.policy.state('one').failures,0);
  assert.equal((await f.poll(30000,{foreground:false})).allowed,true);
});

test('real stalls, missing telemetry and unconfirmed foreground delays keep the original fault thresholds',async()=>{
  for(const change of [{foreground:false},{writerAdvancedAt:undefined},{writerAdvancedAt:-1},{writerAdvancedAt:1001},
    {sourceSeconds:NaN},{writerSource:undefined},{writeLatencyMs:101},{indexWriteLatencyMs:401},{ingestLagMs:1},
    {loopDelayMs:501},{recordingWriteHealthy:false},{recordingHealthy:false}]){
    const f=pausedWriter();const result=await f.delay(change);
    assert.equal(result.urgent,true,JSON.stringify(change));assert.equal(f.policy.state('one').failures,1);
  }
  for(const [elapsed,change] of [[1000,{loopDelayMs:252}],[1000,{writerSource:'source-b'}],[1000,{generation:2}],
    [1000,{indexWriteLatencyMs:420}],[1000,{writeLatencyMs:105}],[1000,{sourceSeconds:1490}],
    [1200,{writerAdvancedAt:950}],[5001,{}],[1000,{recordingWriteHealthy:false}],[1000,{ingestLagMs:1}]]){
    const f=pausedWriter();await f.delay();
    const reply=await f.poll(elapsed,change);assert.equal(reply.urgent,true,JSON.stringify(change));
    assert.equal(f.policy.start('one'),null);assert.equal(f.policy.state('one').failures,1);
    assert.equal((await f.poll(1000,{foreground:false})).reason,'recovery-cooldown');
  }
  const f=pausedWriter();await f.delay();await f.poll(1000);
  assert.equal((await f.delay()).urgent,true,'a second stall within 30 seconds is a fault');
});

const measuredSoftware={software:true,windows:true,cores:8,writerClock:true};

test('sustained catch-up earns shorter rests only after fast, measured, published CPU blocks',async()=>{
  for(const platform of [{windows:true},{windows:false,thermal:'nominal'}]){
    const f=continuous({...measuredSoftware,...platform});
    const first=await f.build(240);
    assert.equal(first.budgetMs,22000);assert.equal(first.pace.readRate,3.25);
    // A new allowance cannot shorten the rest owed on an earlier job.
    await f.unit(240,11);assert.equal((await f.tick(18)).allowed,false);
    const next=await f.tick(1);assert.equal(next.budgetMs,26000);assert.equal(next.allowed,true);
    await f.unit(240,11);assert.equal((await f.tick(14)).allowed,false);
    const third=await f.tick(1);assert.equal(third.budgetMs,30000);assert.equal(third.allowed,true);
    assert.deepEqual(third.pace,first.pace);assert.equal(third.tailSeconds,90);
    await f.unit(240,11);assert.equal((await f.tick(10)).allowed,false);
    assert.equal((await f.tick(1)).allowed,true);
    // A smaller queue reduces the budget even when resources stay idle.
    await f.unit(120,11);const reduced=await f.tick(11);
    assert.equal(reduced.budgetMs,26000);assert.equal(reduced.allowed,false);
    assert.equal((await f.tick(4)).allowed,true);
    await f.unit(30,11);const tail=await f.tick(12);
    assert.equal(tail.budgetMs,22000);assert.equal(tail.allowed,false);
    const full=await f.tick(7);assert.equal(full.allowed,false);assert.equal(full.usedMs,22000);
    await f.tick(5);await f.unit(0,11);
    const normal=await f.tick(26);assert.equal(normal.budgetMs,18000);assert.ok(!normal.catchUp);
  }
});

test('shorter CPU rests require both a live writer and an in-flight load measurement, never just cache or time',async()=>{
  for(const profile of [{writerClock:false},{cores:4,total:8},{cores:6},{total:10},{software:false}]){
    const f=continuous({...measuredSoftware,...profile});await f.build(240);
    for(let i=0;i<3;i++){
      await f.unit(240,11);const next=await f.tick(32);
      assert.ok(next.budgetMs<=24000,JSON.stringify(profile));
    }
  }
  for(const reason of ['cache','jump','stale-cpu','slow','cpu','memory','behind','writer-stale','no-clock-growth','uncertain-index']){
    const f=continuous(measuredSoftware);await f.build(240);
    const token=f.policy.start('one');assert.ok(token?.catchUp);
    const start=f.now();
    if(reason==='jump')f.advance(11000);
    else{
      const sampler=f.policy.resources;
      if(reason==='stale-cpu')f.policy.resources=async()=>({...await sampler(),sampledAt:start});
      if(reason==='cpu')f.resource.cpuUsage=.54;
      if(reason==='memory')f.resource.availableMemoryBytes=3.6*GiB;
      const change=reason==='behind'?{ingestLagMs:100}:reason==='writer-stale'?{writerAdvancedAt:start}:
        reason==='uncertain-index'?{indexWriteLatencyMs:146}:reason==='no-clock-growth'?{sourceSeconds:f.context.sourceSeconds}:{};
      const running=await f.tick(reason==='slow'?14:11,change);
      assert.equal(running.urgent,false,reason);
      f.policy.resources=sampler;f.resource.cpuUsage=.15;f.resource.availableMemoryBytes=6*GiB;
    }
    f.policy.finish(token,reason==='cache'?{}:{completedSeconds:30,pendingSeconds:240});
    assert.ok((await f.tick(50)).budgetMs<=22000,reason);
  }
});

test('a shorter rest is revoked before launch on lost headroom or pressure during the previous block',async()=>{
  for(const reason of ['cpu','writer','writer-age','index','lag','room','power','edit','foreground','memory','hot','stale']){
    const f=continuous({...measuredSoftware,windows:false,thermal:'nominal'});await f.build(240);
    await f.unit(240,11);await f.tick(19);await f.unit(240,11);await f.tick(15);
    assert.equal((await f.unit(240,11)).budgetMs,30000);
    assert.equal((await f.tick(11)).allowed,true);
    if(reason==='cpu')f.resource.cpuUsage=.22;
    if(reason==='memory')f.resource.availableMemoryBytes=3.6*GiB;
    if(reason==='power')f.resource.acPower=false;
    if(reason==='hot')f.resource.thermal='fair';
    if(reason==='stale')f.policy.resources=async()=>({...f.resource,sampledAt:f.now()-13000});
    const change={writer:{writeLatencyMs:70},'writer-age':{writerAdvancedAt:f.now()-1200},index:{indexWriteLatencyMs:118},
      lag:{ingestLagMs:1},room:{recordingCount:2},edit:{generation:3},foreground:{foreground:true}}[reason];
    const decision=await f.check(change);assert.equal(decision.allowed,false,reason);
    assert.equal(f.policy.start('one'),null,reason);
  }
  const g=continuous(measuredSoftware);await g.build(240);await g.unit(240,11);await g.tick(19);
  const active=g.policy.start('one');assert.equal(active.budgetMs,26000);
  const stop=await g.tick(1,{indexWriteLatencyMs:255});assert.equal(stop.urgent,true);
  g.policy.finish(active,{outcome:'interrupted'});
  assert.ok(!(await g.tick(32)).catchUp);
  assert.equal(g.policy.state('one').feedback.fastStrikes,1);
});

test('after a five-second index pause the next block must still be ordinary',async()=>{
  for(const [change,keep] of [[{},true],[{indexWriteLatencyMs:251},false],[{writeLatencyMs:100},false],
    [{ingestLagMs:1},false],[{loopDelayMs:101},false],[{writerAdvancedAt:null},false],
    [{generation:4},false],[{writerSource:'new'},false],[{repeat:true},false]]){
    const f=continuous(measuredSoftware);await f.build(240);
    const pause=await f.tick(1,{indexWriteLatencyMs:190,...change});
    assert.equal(pause.allowed,false);assert.equal(f.policy.start('one'),null);
    if(change.repeat)await f.tick(1,{indexWriteLatencyMs:170});
    assert.equal((await f.tick(4)).allowed,false);await f.tick(1);
    const trial=await f.unit(240,13);assert.ok(!trial.catchUp);assert.equal(trial.pace.readRate,2.5);
    const next=await f.tick(31);assert.equal(!!next.catchUp,keep,JSON.stringify(change));
    assert.ok(next.budgetMs<=22000);
  }
});

test('reconciliation cannot extend the original writer deadline on a shortened rest',async()=>{
  const f=continuous(measuredSoftware);await f.build(240);await f.unit(240,11);await f.tick(19);
  const grant=await f.check({writerAdvancedAt:f.now()-780});
  assert.equal(grant.allowed,true);assert.equal(grant.budgetMs,26000);
  f.advance(221);assert.equal(f.policy.start('one'),null);
  const g=continuous(measuredSoftware);await g.build(240);await g.unit(240,11);await g.tick(19);
  g.policy.resources=async()=>({...g.resource,sampledAt:g.now()-11900});
  assert.equal((await g.check()).budgetMs,26000);
  g.advance(101);assert.equal(g.policy.start('one'),null);
});

test('an interrupted high-duty task drops back for this recording, user preemption does not spend that protection',async()=>{
  for(const foreground of [true,false]){
    const f=continuous(measuredSoftware);await f.build(240);await f.unit(240,11);await f.tick(19);
    const token=f.policy.start('one');assert.equal(token.budgetMs,26000);
    const action=await f.tick(1,foreground?{foreground:true}:{writeLatencyMs:151});
    assert.equal(action.urgent,true);f.policy.finish(token,{outcome:'interrupted'});
    assert.equal(f.policy.state('one').feedback.shortRestStopped,!foreground);
    assert.equal(f.policy.state('next').feedback.shortRestStopped,false);
    await f.tick(185);
    const budgets=[];
    for(let i=0;i<8;i++){
      const decision=await f.unit(240,11);
      budgets.push(decision.budgetMs);await f.tick(32);
    }
    assert.ok(budgets.includes(22000));
    assert.equal(budgets.includes(30000),foreground);
  }
});

test('a small software machine can earn only two seconds and never inherits an eight-core allowance',async()=>{
  for(const config of [{cores:4,total:8,base:20000},{cores:6,total:12,base:22000},{cores:8,total:10,base:22000}]){
    const f=continuous({...measuredSoftware,...config});
    const first=await f.build(240);assert.equal(first.budgetMs,config.base);
    for(let i=0;i<3;i++){
      const at=await f.unit(240,11);
      assert.equal(at.pace.readRate,first.pace.readRate);
      assert.equal(at.budgetMs,config.base+(i>=2?2000:0));
      await f.tick(30);
    }
    f.resource.cpuUsage=.16;
    assert.equal((await f.check()).budgetMs,config.base);
    f.resource.cpuUsage=.15;f.resource.availableMemoryBytes=3.9*GiB;
    assert.equal((await f.check()).budgetMs,config.base);
    f.resource.availableMemoryBytes=6*GiB;
    const elevated=await f.check();assert.equal(elevated.budgetMs,config.base+2000);
    const token=f.policy.start('one');assert.ok(token);
    f.resource.cpuUsage=.46;
    assert.equal((await f.tick(11)).urgent,false);
    f.policy.finish(token,{outcome:'success',completedSeconds:token.blockSeconds,pendingSeconds:240});
    f.resource.cpuUsage=.15;
    assert.equal((await f.tick(30)).budgetMs,config.base);
  }
});

test('a faster grade cannot rely on a stale load sample, a previous CPU topology, or a cheap cache check',async()=>{
  const f=continuous(measuredSoftware);await f.build(240);
  await f.unit(240,11);await f.tick(19);await f.unit(240,11);
  assert.equal((await f.tick(19)).budgetMs,30000);
  f.resource.cores=6;
  const lower=await f.check();assert.equal(lower.budgetMs,22000);
  assert.equal(lower.usedMs,22000);assert.equal(lower.allowed,false);
  assert.equal((await f.tick(1)).allowed,true);
  const token=f.policy.start('one');assert.ok(token);f.resource.cores=8;
  await f.tick(10);f.policy.finish(token,{outcome:'success'});
  const plain=await f.tick(38);assert.equal(plain.budgetMs,18000);
  assert.ok(!plain.catchUp);
});

test('idle index recovery needs ten consecutive seconds of new original and index evidence, never a higher duty',async()=>{
  const f=continuous(measuredSoftware);await f.build(240);
  await f.unit(240,11);await f.tick(19);await f.unit(240,11);
  await f.tick(3);
  assert.equal((await f.tick(1,{indexWriteLatencyMs:187})).reason,'index-pressure');
  assert.ok(!(await f.tick(9)).catchUp);
  const state=f.policy.state('one').feedback;
  assert.equal(state.units,1);
  const after=await f.tick(1);
  assert.equal(state.units,2);assert.equal(state.sustained,0);
  assert.equal(after.allowed,false,'repay the full previous block');
  const due=await f.tick(5);assert.equal(due.usedMs,22000);assert.equal(due.allowed,false);
  const next=await f.tick(1);assert.equal(next.allowed,true);
  assert.equal(next.catchUp,true);assert.equal(next.budgetMs,22000);
  assert.equal(next.pace.readRate,3.25);
});

test('a time jump, frozen data, a fresh stall or only one real block cannot restore the second success',async()=>{
  for(const reason of ['writer','index','index-delay','backlog','second-stall','generation','room','jump','no-load','single','last-block']){
    const f=continuous(measuredSoftware);
    if(reason==='single'){
      await f.check();await f.tick(30);await f.unit(240,11);await f.tick(33);
    }else await f.build(reason==='last-block'?60:240);
    await f.tick(1,{indexWriteLatencyMs:173});
    const at=f.now();
    if(reason==='jump')f.advance(11000);
    if(reason==='no-load')f.policy.resources=async()=>({...f.resource,sampledAt:at});
    const change={writer:{writerAdvancedAt:at},index:{sourceSeconds:f.context.sourceSeconds},
      'index-delay':{indexWriteLatencyMs:115},backlog:{ingestLagMs:1},'second-stall':{indexWriteLatencyMs:180},
      generation:{generation:4},room:{writerSource:'new'}}[reason];
    await f.tick(4);await f.tick(1,change);
    const decision=await f.tick(5,reason==='index'?change:{});
    assert.ok(!decision.catchUp,reason);assert.ok(f.policy.state('one').feedback.units<2,reason);
  }
});

// A disk can stall before even one complete block is outside the
// protected tail. These three real delays occurred before any grant.
function openingDelays({changes={},adaptive=true,hardware=false}={}){
  const f=fixture({adaptive});
  Object.assign(f.resource,{source:'windows-native',thermal:undefined,cores:8,cpuUsage:.15});
  const tick=async(override={},advance=1000)=>{
    f.advance(advance);
    const s=f.now()/1000;
    const pulse=[16,29,41].includes(s);
    return f.evaluate({...softwareWriter,hardwareAvailable:hardware,softwareAvailable:!hardware,writerSource:'capture',generation:3,
      writerAdvancedAt:f.now()-100,writerCheckedAt:f.now(),recordingState:'healthy',sourceSeconds:s,sourceReady:s>=102,
      ...(pulse?{writeLatencyMs:525,indexWriteLatencyMs:717,recordingWriteHealthy:false}:{}),...changes[s],...override});
  };
  const until=async seconds=>{
    let result;
    while(f.now()<seconds*1000){
      result=await tick();
      if(f.now()<641000)assert.equal(result.allowed,false,'too early at '+f.now());
    }
    return result;
  };
  return {...f,tick,until};
}

test('three write stalls before the tail opens permit one low-speed trial only after five minutes of cooldown and five of real progress',async()=>{
  const f=openingDelays();
  const before=await f.until(640);
  assert.equal(before.allowed,false);assert.equal(f.policy.state('one').disabled,true);
  assert.equal(f.policy.state('one').failures,3);
  const grant=await f.tick();
  assert.equal(grant.allowed,true);assert.equal(grant.catchUp,undefined);assert.equal(grant.budgetMs,18000);
  assert.equal(grant.pace.readRate,2);assert.equal(grant.blockSeconds,30);
  const trial=f.policy.start('one');assert.equal(trial.startupTrial,true);
  assert.equal(f.policy.start('one'),null);
  for(let i=0;i<16;i++)assert.equal((await f.tick()).reason,'already-processing');
  assert.equal(f.policy.state('one').disabled,true,'a grant cannot clear an incident');
  f.policy.finish(trial,{outcome:'success',completedSeconds:30,pendingSeconds:360});
  assert.equal(trial.recovered,true);assert.equal(f.policy.state('one').failures,2);
  const follow=await f.until(712);assert.equal(follow.allowed,true);
  assert.equal(follow.pace.readRate,2);assert.ok(!follow.catchUp);
  const active=f.policy.start('one');assert.ok(active);
  const stop=await f.tick({recordingWriteHealthy:false,writeLatencyMs:801});
  assert.equal(stop.urgent,true);assert.equal(stop.reason,'disabled-for-recording');
  assert.equal(active.safetyStop,true);assert.ok(!active.pressure);
  f.policy.finish(active,{outcome:'interrupted'});
  assert.equal((await f.until(1600)).allowed,false,'a new real incident is final');
});

test('a damaged, replaced, previously active or unobserved writer cannot get a startup retry',async()=>{
  const invalid=[
    {adaptive:false},{hardware:true},{changes:{16:{writerAdvancedAt:undefined}}},
    {changes:{16:{recordingHealthy:false}}},{changes:{29:{loopDelayMs:6000,writeLatencyMs:6000}}},
    {changes:{41:{writerSource:'new'}}},{changes:{41:{generation:4}}},
    {changes:{41:{sourceSeconds:90}}},{changes:{80:{recordingWriteHealthy:false,writeLatencyMs:901}}},
    {changes:{200:{recordingCount:2}}},{changes:{440:{writerSource:'other'}}},{changes:{550:{generation:5}}},
    {changes:{490:{recordingHealthy:false}}}
  ];
  for(const options of invalid){
    const f=openingDelays(options);const result=await f.until(1250);
    assert.ok(!result.allowed,JSON.stringify(options));assert.equal(f.policy.start('one'),null);
  }
  const f=openingDelays();await f.until(41);
  assert.equal((await f.tick({},700000)).allowed,false,'a time jump is not recovery');
  for(let i=0;i<700;i++)assert.equal((await f.tick({sourceSeconds:745})).allowed,false);
});

test('startup recovery requires real progress, a quiet final window and a fresh CPU measurement',async()=>{
  for(const cause of ['frozen writer','late index','slow write','loop','source','busy','battery','no sample','foreground']){
    const f=openingDelays();await f.until(625);
    const prior=f.policy.resources;
    if(cause==='busy')f.resource.cpuUsage=.29;
    if(cause==='battery')f.resource.acPower=false;
    if(cause==='no sample')f.policy.resources=async()=>({...f.resource,sampledAt:621000});
    const obs={'frozen writer':{writerAdvancedAt:f.now()-5000},'late index':{indexWriteLatencyMs:134},
      'slow write':{writeLatencyMs:92},loop:{loopDelayMs:92},source:{sourceSeconds:625},foreground:{foreground:true}}[cause];
    for(let i=0;i<20;i++)assert.equal((await f.tick(obs)).allowed,false,cause);
    assert.equal(f.policy.start('one'),null,cause);
    f.policy.resources=prior;f.resource.cpuUsage=.15;f.resource.acPower=true;
    assert.equal((await f.tick()).allowed,false,cause);
  }
});

test('an interrupted, overrun, incomplete or cached startup trial cannot reopen preparation',async()=>{
  for(const cause of ['write','index','delay','load','room','power','foreground','cancel','cache','short','no observation','slow','error']){
    const f=openingDelays();await f.until(641);
    const token=f.policy.start('one');assert.ok(token?.startupTrial,cause);
    const sample={write:{writeLatencyMs:161},index:{indexWriteLatencyMs:175},delay:{loopDelayMs:145},
      room:{recordingCount:2},foreground:{foreground:true}}[cause];
    if(cause==='load')f.resource.cpuUsage=.67;
    if(cause==='power')f.resource.acPower=false;
    if(sample||cause==='load'||cause==='power'){
      const denied=await f.tick(sample);assert.equal(denied.urgent,true,cause);
    }else if(cause==='no observation')f.advance(16000);
    else await f.until(cause==='slow'?663:657);
    f.policy.finish(token,{outcome:cause==='cancel'?'interrupted':cause==='error'?'failure':'success',
      completedSeconds:cause==='cache'?undefined:cause==='short'?12:30,pendingSeconds:270});
    f.resource.cpuUsage=.15;f.resource.acPower=true;
    assert.equal(f.policy.state('one').disabled,true,cause);
    assert.ok(!(await f.until(1500)).allowed,cause);
  }
});

test('a single unreadable resource sample breaks the last thirty seconds before a startup test',async()=>{
  const f=openingDelays();await f.until(638);f.resource.lowPowerMode=true;
  assert.equal((await f.tick()).reason,'power-saving');f.resource.lowPowerMode=false;
  assert.equal((await f.until(641)).allowed,false);
  assert.equal((await f.until(669)).allowed,false);
  assert.equal((await f.tick()).allowed,true);
});

test('a late index freeze cannot prove a shorter rest or keep a startup trial alive',async()=>{
  for(const during of [true,false]){
    const f=continuous(measuredSoftware);await f.build(240);
    const token=f.policy.start('one');assert.ok(token?.catchUp);
    await f.tick(during?6:11);
    if(during)await f.tick(5,{sourceSeconds:f.context.sourceSeconds});
    f.policy.finish(token,{completedSeconds:30,pendingSeconds:240});
    if(!during)await f.tick(12,{sourceSeconds:f.context.sourceSeconds});
    const next=await f.tick(20);assert.equal(next.budgetMs,22000);
  }
  for(const cause of ['frozen','rewind','timeout']){
    const f=openingDelays();await f.until(641);
    const trial=f.policy.start('one');assert.ok(trial?.startupTrial);
    await f.until(cause==='timeout'?660:649);
    if(cause==='frozen')for(let i=0;i<3;i++)await f.tick({sourceSeconds:649});
    const decision=await f.tick(cause==='timeout'?{}:{sourceSeconds:cause==='rewind'?646:649});
    assert.ok(decision.urgent,cause);
    assert.equal(decision.reason,'disabled-for-recording');
    f.policy.finish(trial,{completedSeconds:30,pendingSeconds:240});
    assert.equal(f.policy.state('one').disabled,true);
  }
});

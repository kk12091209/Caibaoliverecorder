import test from 'node:test';
import assert from 'node:assert/strict';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';

function session({bili=false,software=false,mac=false,small=false,adaptive=true,commits=false}={}){
  let at=1000000;
  const resource={supported:true,source:mac?'macos-native':'windows-native',cores:small?4:8,
    acPower:true,lowPowerMode:false,totalMemoryBytes:(small?8:16)*1024**3,
    availableMemoryBytes:5*1024**3,cpuUsage:.12,...(mac?{thermal:'nominal'}:{})};
  const policy=new LivePreparationPolicy({adaptive,now:()=>at,
    resources:async()=>({...resource,sampledAt:Math.floor(at/10000)*10000})});
  async function tick(changes={},ms=1000){
    at+=ms;
    const output=bili?Math.floor(at/2000)*2000-100:at-100;
    return policy.evaluate({recordingCount:1,recordingIdentity:'session',generation:2,
      writerSource:'source',recordingHealthy:true,recordingState:'healthy',recordingWriteHealthy:true,
      writerCheckedAt:at,writerAdvancedAt:bili?undefined:output,outputAdvancedAt:output,indexPending:false,
      ...(commits&&!bili?{ioSettledAt:output-50}:{}),
      writeLatencyMs:20,indexWriteLatencyMs:35,ingestLagMs:0,loopDelayMs:22,sourceReady:true,
      sourceSeconds:at/1000,foreground:false,hardwareAvailable:!software,softwareAvailable:software,...changes});
  }
  async function advance(seconds,changes){
    let result;
    for(let i=0;i<seconds;i++)result=await tick(changes);
    return result;
  }
  async function trip(first={},loopDelayMs=550){
    await tick();
    for(let n=0;n<3;n++){
      const stop=await tick({loopDelayMs,...(n?{}:first)});
      assert.equal(stop.urgent,true);
      if(n<2)await advance(n===0?91:151);
      else assert.equal(stop.reason,'disabled-for-recording');
    }
  }
  return {policy,resource,tick,advance,trip,start:()=>policy.start('session'),state:()=>policy.state('session'),now:()=>at};
}

for(const setup of [{},{mac:true},{bili:true},{bili:true,mac:true},{software:true},{software:true,small:true}])
  test('without dual write receipts three response stalls allow only one measured, paced trial '+JSON.stringify(setup),async()=>{
    const f=session(setup);await f.trip();
    assert.equal((await f.advance(299)).allowed,false);
    assert.equal((await f.advance(60)).allowed,false);
    const grant=await f.tick();
    assert.ok(grant.allowed);assert.equal(grant.budgetMs,18000);assert.equal(grant.catchUp,undefined);
    assert.equal(grant.pace.readRate,setup.small ? .75 : 2);assert.equal(grant.blockSeconds,setup.small?12:30);
    const trial=f.start();assert.equal(trial.loopTrial,true);assert.equal(f.start(),null);
    assert.equal(f.state().disabled,true);
    for(let i=0;i<16;i++)assert.equal((await f.tick()).reason,'already-processing');
    f.policy.finish(trial,{outcome:'success',completedSeconds:trial.blockSeconds,pendingSeconds:480});
    assert.ok(trial.recovered);assert.equal(f.state().failures,2);
    assert.equal((await f.tick()).allowed,false,'full duty rest applies');
    const next=await f.advance(60);
    assert.ok(next.allowed);assert.ok(!next.catchUp);assert.equal(next.pace.readRate,setup.small ? .75 : 2);
    await f.tick({loopDelayMs:650});
    assert.equal((await f.advance(480)).allowed,false,'a repeat incident cannot keep testing the recorder');
  });

test('hard faults, missing evidence and stale progress cannot rearm a recording',async()=>{
  for(const cause of [{recordingHealthy:false},{recordingWriteHealthy:false},{ingestLagMs:16000},
    {indexWriteLatencyMs:499},{loopDelayMs:4500}]){
    const f=session();await f.trip(cause);
    assert.equal((await f.advance(600)).allowed,false);assert.equal(f.start(),null);
  }
  for(const condition of ['foreground','pending','missing','index','telemetry','jump','time','writer','change','hot','battery','memory','cpu']){
    const f=session({mac:true});await f.trip();await f.advance(345);
    const changes={foreground:{foreground:true},pending:{indexPending:true},missing:{outputAdvancedAt:undefined,writerAdvancedAt:undefined},
      index:{sourceSeconds:f.now()/1000},telemetry:{writerCheckedAt:f.now()-5000},time:{generation:4},writer:{writerSource:'reconnected'}}[condition];
    Object.assign(f.resource,({hot:{thermal:'fair'},battery:{acPower:false},memory:{availableMemoryBytes:3.2*1024**3},
      cpu:{cpuUsage:.4},change:{cores:10}})[condition]);
    if(condition==='jump')await f.tick({},600000);
    assert.equal((await f.advance(18,changes)).allowed,false,condition);
    assert.equal(f.start(),null);
  }
  const f=session({adaptive:false});await f.trip();assert.equal((await f.advance(600)).allowed,false);
});

test('pressure during trial, interrupted jobs, cache hits, overruns and stale CPU samples leave protection latched',async()=>{
  for(const cause of ['writer','loop','lag','foreground','power','missing','clock-loss','reconnect','cached','overrun','cancel','cpu','no-poll']){
    const f=session();await f.trip();await f.advance(360);const token=f.start();assert.ok(token?.loopTrial);
    if(cause==='cpu'){
      const stamp=f.now();f.policy.resources=async()=>({...f.resource,sampledAt:stamp});
    }
    if(cause!=='no-poll'){
      await f.advance(12);
      if(cause==='power')f.resource.lowPowerMode=true;
      const changes={writer:{writeLatencyMs:119},loop:{loopDelayMs:135},lag:{indexPending:true},foreground:{foreground:true},
        missing:{writerAdvancedAt:undefined,outputAdvancedAt:undefined},'clock-loss':{writerAdvancedAt:undefined},reconnect:{writerSource:'other'}}[cause];
      if(changes||cause==='power')assert.equal((await f.tick(changes)).urgent,true,cause);
      if(cause==='cpu')await f.advance(2);
    }
    f.policy.finish(token,{outcome:cause==='cancel'?'interrupted':'success',elapsedMs:cause==='overrun'?24000:13000,
      completedSeconds:cause==='cached'?0:30,pendingSeconds:120});
    assert.ok(f.state().disabled,cause);assert.ok(!token.recovered,cause);
    assert.equal((await f.advance(420)).allowed,false,cause);
  }
});

async function guarded(setup={}){
  const f=session({commits:true,...setup});
  // Exceed the idle recheck bound so all three are real policy incidents.
  await f.trip({},1100);
  if(setup.mac)f.resource.thermal='fair';
  const first=await f.advance(360);
  assert.equal(first.allowed,true);
  const token=f.start();assert.ok(token.loopTrial);
  return {f,token};
}
function end(f,token,outcome='interrupted',extra={}){
  assert.ok(f.policy.finish(token,{outcome,completedSeconds:30,pendingSeconds:1200,...extra}));
}

for(const setup of [{},{mac:true},{software:true},{software:true,small:true}])
  test('foreground interruption pays back the entire trial, then needs a fresh minute and one real block '+JSON.stringify(setup),async()=>{
    const {f,token}=await guarded(setup);
    await f.advance(5);
    assert.ok((await f.tick({foreground:true})).urgent);
    end(f,token);
    assert.equal(token.trialReason,'foreground');
    assert.equal(token.retryMs,120000);assert.equal(f.state().failures,3);
    assert.equal(f.policy.used(),6000);
    assert.equal((await f.advance(179)).allowed,false);assert.equal(f.start(),null);
    const offer=await f.tick();assert.equal(offer.allowed,true);
    assert.equal(offer.pace.readRate,setup.small ? .75 : 2);
    assert.equal(offer.budgetMs,18000);assert.ok(!offer.catchUp);assert.equal(offer.tailSeconds,90);
    const second=f.start();assert.ok(second.loopTrial);assert.equal(second.attempt,2);assert.equal(f.start(),null);
    await f.advance(16);end(f,second,'success',{completedSeconds:second.blockSeconds});
    assert.ok(second.recovered);assert.equal(f.state().failures,2);
    assert.equal((await f.tick()).allowed,false);
    const next=await f.advance(60);assert.equal(next.allowed,true);assert.ok(!next.catchUp);
  });

test('several interrupted probes back off progressively, cap at twenty minutes and never create positive feedback',async()=>{
  const {f,token}=await guarded();let current=token;
  for(const seconds of [120,300,600,1200,1200]){
    await f.advance(10);
    end(f,current,'success',{completedSeconds:undefined});
    assert.equal(current.trialReason,'no-block');assert.equal(current.retryMs,seconds*1000);
    assert.equal(f.state().feedback.units,0);
    assert.equal((await f.advance(seconds+59)).allowed,false);
    assert.equal((await f.tick()).allowed,true);
    current=f.start();assert.ok(current.loopTrial);
  }
});

test('a repeat trial never accepts stale or partial recording evidence, bursty checks or a swapped source',async()=>{
  for(const cause of ['original','ack','old','index','pending','clock-gap','source','edit','external','missing','hot','cpu','power','memory','io-during']){
    const {f,token}=await guarded({mac:true});
    end(f,token,'interrupted',{reason:'foreground'});
    await f.advance(122);
    const override={original:{writerAdvancedAt:3},ack:{ioSettledAt:undefined},old:{ioSettledAt:f.now()-5000},
      index:{sourceSeconds:f.now()/1000},pending:{indexPending:true},source:{writerSource:'other'},edit:{generation:6},
      external:{writerAdvancedAt:undefined},missing:{writerCheckedAt:3},'io-during':{recordingWriteHealthy:false,writeLatencyMs:712}};
    Object.assign(f.resource,({hot:{thermal:'serious'},power:{acPower:false},cpu:{cpuUsage:.5},memory:{availableMemoryBytes:2.5*1024**3}})[cause]);
    if(cause==='clock-gap')await f.tick({},60000);
    const d=await f.advance(59,override[cause]);assert.equal(d.allowed,false,cause);assert.equal(f.start(),null,cause);
    if(['source','edit','io-during'].includes(cause))assert.ok(!(await f.advance(600)).allowed,cause);
  }
});

test('no recovery after hard or mixed pressure. Only transient editor and load observations can restart probation',async()=>{
  for(const [cause,changes,reason,canRetry] of [
    ['minor loop',{loopDelayMs:145},'event-loop-pressure',true],
    ['bounded loop',{loopDelayMs:630},'event-loop-pressure',true],
    ['CPU',{},'cpu-busy',true],['raw',{writeLatencyMs:118},'recording-write-pressure',false],
    ['index',{indexWriteLatencyMs:450},'index-pressure',false],
    ['lag',{indexPending:true},'ingest-behind',false],
    ['stall',{loopDelayMs:3000},'event-loop-pressure',false],
    ['room',{recordingCount:2},'single-recording-required',false],
    ['failed',{},'processing-failed',false],['timeout',{},'trial-timeout',true],
    ['unconfirmed',{indexWriteLatencyMs:299},'index-unconfirmed',false],
    ['power',{},'power-saving',false]
  ]){
    const {f,token}=await guarded();
    await f.advance(12);
    if(cause==='CPU')f.resource.cpuUsage=.61;
    if(cause==='power')f.resource.lowPowerMode=true;
    if(!['failed','timeout'].includes(cause))await f.tick(changes);
    end(f,token,cause==='failed'?'failure':cause==='unconfirmed'||cause==='timeout'?'success':'interrupted',
      cause==='timeout'?{elapsedMs:23000}:{});
    assert.equal(token.trialReason,reason,cause);
    assert.equal(!!token.retryMs,canRetry,cause);
    f.resource.cpuUsage=.1;f.resource.lowPowerMode=false;
    assert.equal((await f.advance(500)).allowed,canRetry,cause);
    assert.equal(f.state().disabled,true);
  }
});

test('a parked loop hold moves the deadline, skips no quiet time and does not accumulate fictitious encoder failures',async()=>{
  const {f,token}=await guarded();await f.advance(4);end(f,token,'interrupted',{reason:'foreground'});
  await f.advance(160);
  assert.ok((await f.tick({loopDelayMs:850})).urgent);
  assert.equal(f.state().failures,3);
  assert.equal((await f.advance(359)).allowed,false);
  assert.equal((await f.tick()).allowed,true);
  const active=f.start();assert.equal(active.attempt,2);
  await f.advance(15);await f.tick({indexWriteLatencyMs:310});
  end(f,active,'success');assert.equal(active.trialReason,'index-unconfirmed');
  assert.equal((await f.advance(600)).allowed,false);
});

test('a completed editor delay at rest may retire its own charge only. True write pressure and stale evidence keep the charge',async()=>{
  for(const variant of ['rest','inflight','foreground','pending','active','frozen','overlap','severe','cpu','missing-writer']){
    const f=session({commits:true});await f.advance(40);
    const t=variant==='active'?f.start():null;
    const d=await f.tick({loopDelayMs:variant==='severe'?1100:610,...({inflight:{ioSettledAt:undefined},
      foreground:{foreground:true},overlap:{recordingWriteHealthy:false,writeLatencyMs:610},
      'missing-writer':{writerAdvancedAt:undefined}})[variant]});
    assert.ok(d.urgent);assert.equal(d.allowed,false);
    if(t)end(f,t);
    assert.equal(f.state().failures,1);
    if(variant==='cpu')f.resource.cpuUsage=.41;
    let confirmations=0;
    const frozen=f.now()/1000;
    for(let i=0;i<60;i++){
      const next=await f.tick(variant==='pending'&&i===5?{indexPending:true}:variant==='frozen'?{sourceSeconds:frozen}:{});
      assert.ok(!next.allowed);
      if(next.verifiedLoop)confirmations++;
    }
    assert.equal(confirmations,variant==='rest'?1:0,variant);
    assert.equal(f.state().failures,variant==='rest'?0:1,variant);
  }
});

test('an editor spike immediately after a verified hardware block needs a newer receipt and double the observation. Cancelled blocks never count',async()=>{
  for(const mode of ['confirmed','cancel','old','write','gap','busy']){
    const f=session({commits:true});await f.advance(40);
    const token=f.start();await f.advance(8);end(f,token,mode==='cancel'?'interrupted':'success');
    const conditions=mode==='write'?{recordingWriteHealthy:false,writeLatencyMs:612}:
      {loopDelayMs:620,...(mode==='old'?{ioSettledAt:f.now()-50}:{})};
    assert.ok((await f.tick(conditions,500)).urgent);
    for(let i=1;i<30;i++){
      f.resource.cpuUsage=mode==='busy'&&i===24 ? .46 : .14;
      assert.ok(!(await f.tick({},mode==='gap'&&i===22?3600:1000)).allowed);
      assert.equal(f.state().failures,1,mode);
    }
    const recovery=await f.tick();
    assert.equal(!!recovery.verifiedLoop,mode==='confirmed',mode);
    assert.equal(f.state().failures,mode==='confirmed'?0:1,mode);
    assert.equal(f.start(),null);
  }
});

test('an unconfirmed trial cannot become a warm hardware trial mid-block',async()=>{
  const f=session({mac:true});await f.trip();await f.advance(360);
  const token=f.start();assert.equal(token.loopTrial,true);assert.equal(token.proof.requireCommit,false);
  await f.advance(5);f.resource.thermal='fair';
  assert.ok((await f.tick()).urgent);
  end(f,token);assert.equal(token.trialReason,'thermal-warm');assert.equal(token.retryMs,undefined);
  assert.equal((await f.advance(600)).allowed,false);
});

test('a fully retired write strike cannot silently veto a later, independent loop trial',async()=>{
  const f=session({commits:true});await f.advance(40);
  await f.tick({recordingWriteHealthy:false,writeLatencyMs:785,foreground:true});
  assert.equal(f.state().failures,1);assert.equal(f.state().recovery.write,true);
  await f.advance(91);
  for(let i=0;i<12;i++){
    const t=f.start();assert.ok(t);
    await f.advance(10);end(f,t,'success');await f.advance(50);
  }
  assert.equal(f.state().failures,0);assert.ok(!f.state().recovery);
  await f.trip({},1100);assert.ok((await f.advance(360)).allowed);assert.equal(f.start().loopTrial,true);
});

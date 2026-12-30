import test from 'node:test';
import assert from 'node:assert/strict';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';

function session({bili=false,software=false,mac=false,small=false,adaptive=true}={}){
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
      writeLatencyMs:20,indexWriteLatencyMs:35,ingestLagMs:0,loopDelayMs:22,sourceReady:true,
      sourceSeconds:at/1000,foreground:false,hardwareAvailable:!software,softwareAvailable:software,...changes});
  }
  async function advance(seconds,changes){
    let result;
    for(let i=0;i<seconds;i++)result=await tick(changes);
    return result;
  }
  async function trip(first={}){
    await tick();
    for(let n=0;n<3;n++){
      const stop=await tick({loopDelayMs:550,...(n?{}:first)});
      assert.equal(stop.urgent,true);
      if(n<2)await advance(n===0?91:151);
      else assert.equal(stop.reason,'disabled-for-recording');
    }
  }
  return {policy,resource,tick,advance,trip,start:()=>policy.start('session'),state:()=>policy.state('session'),now:()=>at};
}

for(const setup of [{},{mac:true},{bili:true},{bili:true,mac:true},{software:true},{software:true,small:true}])
  test('three response stalls allow only one measured, paced trial '+JSON.stringify(setup),async()=>{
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

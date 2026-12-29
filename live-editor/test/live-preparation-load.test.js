import test from 'node:test';
import assert from 'node:assert/strict';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';

const GiB=1024**3;

// A virtual recorder, not a throughput benchmark. Use the same 6 min of
// foreground work in each run. Input cadence and time per job are explicit;
// actual FFmpeg + writer timings belong to benchmark-live-preparation.mjs.
async function record({adaptive=true,software=false,windows=false,cores=10,
  thermal='fair',pressure=()=>false,workCost=1,observations,sampleMs=1000}={}){
  let ms=0,load=.15,job=null,eligible=0,completed=0,end=0,fast=0,catchAt;
  const starts=[],cancelled=[],applied=[];
  const policy=new LivePreparationPolicy({now:()=>ms,adaptive,resources:async()=>({
    supported:true,source:windows?'windows-native':'macos-native',thermal:windows?undefined:thermal,
    acPower:true,lowPowerMode:false,cores,totalMemoryBytes:(cores===4?8:16)*GiB,
    availableMemoryBytes:4*GiB,cpuUsage:load,sampledAt:ms-ms%sampleMs
  })});
  for(;ms<=3600000;ms+=1000){
    const time=ms/1000,foreground=time>=1440&&time<1800;
    const c={recordingIdentity:'one',recordingCount:1,recordingHealthy:true,recordingState:'healthy',
      recordingWriteHealthy:true,writeLatencyMs:3,indexWriteLatencyMs:10,loopDelayMs:20,ingestLagMs:0,
      hardwareAvailable:!software,softwareAvailable:software,sourceReady:true,sourceSeconds:time,foreground,
      writerSource:'test-input',writerAdvancedAt:ms,...observations?.(time)};
    if(job&&ms>=end){
      completed+=job.blockSeconds;
      if(job.catchUp)fast+=job.blockSeconds;
      assert.ok(completed<=eligible&&eligible<=time-90);
      policy.finish(job,{completedSeconds:job.blockSeconds,pendingSeconds:eligible-completed});
      applied.push({time,completed});
      job=null;
    }
    if(time>1800&&time-90-completed<60)catchAt??=time;
    load=job&&pressure(job,ms-job.startedAt,time) ? .81 : .15;
    const decision=await policy.evaluate(c);
    if(job&&decision.urgent){
      cancelled.push({time,reason:decision.reason,fast:job.catchUp});
      policy.finish(job,{outcome:'interrupted'});
      job=null;
    }
    if(!decision.allowed)continue;
    assert.equal(job,null);
    assert.equal(foreground,false);
    const block=decision.blockSeconds;
    eligible=Math.floor((time-90)/block)*block;
    if(eligible<=completed)continue;
    assert.ok(decision.usedMs<decision.budgetMs);
    job=policy.start('one');assert.ok(job);
    const rate=decision.pace?.readRate??10;
    starts.push({time,fast:job.catchUp,rate,budget:job.budgetMs});
    end=ms+1000*(Math.max(3,block/rate)+workCost);
  }
  return {applied,completed,catchAt,fast,starts,cancelled,failures:policy.state('one').failures};
}

test('a reserved foreground window creates a backlog, and spare capacity drains it without consuming the tail',async()=>{
  for(const options of [{},{thermal:'nominal'},{windows:true,cores:4},{windows:true,software:true,cores:4},{windows:true,software:true,cores:8}]){
    const base=await record({...options,adaptive:false});
    const auto=await record(options);
    assert.equal(base.fast,0);assert.ok(auto.fast>0);
    assert.equal(auto.failures,0);assert.equal(auto.cancelled.filter(c=>c.reason!=='foreground').length,0);
    assert.ok(auto.completed>=base.completed);
    if(base.catchAt)assert.ok(auto.catchAt<base.catchAt);
    else assert.ok(auto.completed>base.completed);
    assert.ok(auto.starts.every(row=>row.time<1440||row.time>=1800));
  }
});

test('repeated pressure on faster work backs off, then leaves normal work enabled for the whole recording',async()=>{
  for(const options of [{},{windows:true,software:true,cores:4},{windows:true,software:true,cores:8}]){
    const result=await record({...options,pressure:(job,elapsed)=>job.catchUp&&elapsed>=5000});
    const failed=result.cancelled.filter(c=>c.reason==='cpu-busy');
    assert.equal(failed.length,3);assert.ok(failed.every(c=>c.fast));
    assert.ok(failed[1].time-failed[0].time>=180);assert.ok(failed[2].time-failed[1].time>=600);
    assert.equal(result.failures,0);assert.equal(result.fast,0);
    assert.ok(result.applied.at(-1).time>3500,'a failed acceleration must not disable normal preparation');
  }
});

test('ordinary work backs off under sustained CPU pressure and recovers at a gentler pace',async()=>{
  const options={software:true,windows:true,cores:4};
  const stalled=await record({...options,pressure:()=>true});
  assert.equal(stalled.completed,0);assert.ok(stalled.starts.length<=8);
  for(const [index,wait] of [30,90,300,900].entries())
    assert.ok(stalled.starts[index+1].time-stalled.starts[index].time>=wait);
  const recovered=await record({...options,pressure:(_job,_elapsed,time)=>time<200});
  assert.equal(recovered.starts[0].rate,1);
  assert.equal(recovered.starts[1].rate,.75);
  assert.ok(recovered.fast>0,'healthy lower-rate work should allow recovery later');
  assert.equal(recovered.failures,0);
});

test('an hour with two incidents and a busy editor resumes only if the original stream and index recover together',async()=>{
  const run=change=>record({software:true,windows:true,cores:8,observations:time=>{
    if(time===1205||time===1360)return {recordingWriteHealthy:false,indexWriteLatencyMs:766};
    if(time===1544)return {loopDelayMs:252.45,indexWriteLatencyMs:302,writeLatencyMs:.78};
    return change(time);
  }});
  const resumed=await run(()=>({}));
  assert.ok(resumed.starts.every(s=>s.time<1440||s.time>=1830));
  const next=resumed.starts.find(s=>s.time>=1830);
  assert.ok(next&&!next.fast,'wait for regular work before accelerating again');
  assert.ok(resumed.starts.some(s=>s.time>next.time&&s.fast));
  assert.ok(resumed.applied.at(-1).time>3500);
  for(const change of [
    time=>time===1545?{loopDelayMs:260}:{},
    time=>time>=1545&&time<1552?{writerAdvancedAt:1544000}:{},
    time=>time>=1545&&time<1552?{sourceSeconds:1544}:{},
    time=>time===1545?{recordingWriteHealthy:false,writeLatencyMs:550}:{}
  ]){
    const halted=await run(change);
    assert.ok(halted.failures>=3);
    assert.ok(halted.starts.every(s=>s.time<1440));
  }
});

test('measured software throughput can reduce a six-minute hold without a faster input or another worker',async()=>{
  const run={software:true,windows:true,cores:8,sampleMs:10000};
  const reserved=await record({...run,observations:()=>({writerAdvancedAt:undefined})});
  const routed=await record(run);
  const midway=r=>r.applied.filter(b=>b.time<=1800).at(-1).completed;
  assert.ok(routed.starts.some(s=>s.budget===30000));
  assert.ok(reserved.starts.every(s=>s.budget<=22000));
  assert.ok(routed.starts.every(s=>s.rate<=3.25&&s.budget<=30000));
  assert.ok(routed.completed-midway(routed)>1800,'after resuming, the verified prefix grows faster than the recording');
  assert.ok(routed.completed>=reserved.completed+180);
  assert.equal(routed.failures,0);assert.ok(routed.completed<=3510);
  const slow=await record({...run,workCost:5});
  assert.ok(slow.starts.every(s=>s.budget<=22000),'an encoder that cannot keep up does not qualify');
  const starved=await record({...run,pressure:job=>job.budgetMs>22000});
  assert.ok(starved.cancelled.some(s=>s.reason==='cpu-busy'));
  assert.equal(starved.cancelled.filter(s=>s.reason==='cpu-busy').length,1);
  assert.ok(starved.applied.at(-1).time>3500);
});

test('a startup-only stall can recover through one conservative block but never through another stall',async()=>{
  const profile={software:true,windows:true,cores:8,sampleMs:10000};
  const pulses=time=>[16,29,41].includes(time)?{recordingWriteHealthy:false,writeLatencyMs:525,indexWriteLatencyMs:717}:{};
  const clean=await record({...profile,observations:pulses});
  assert.ok(clean.starts[0].time>=641);
  assert.ok(clean.starts.slice(0,4).every(s=>!s.fast&&s.rate===2));
  assert.ok(clean.applied.at(-1).time>3500);
  assert.ok(clean.starts.some(s=>s.fast));
  assert.ok(clean.starts.every(s=>s.budget<=22000),'no shorter rests after a startup recovery');
  const stopped=await record({...profile,observations:t=>t===269?{loopDelayMs:1153}:pulses(t)});
  assert.equal(stopped.starts.length,0);
  const failed=await record({...profile,observations:t=>t===650?{writeLatencyMs:160}:pulses(t)});
  assert.equal(failed.starts.length,1);assert.equal(failed.applied.length,0);
});

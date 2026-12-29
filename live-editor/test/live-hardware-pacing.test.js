import assert from 'node:assert/strict';
import test from 'node:test';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';

const GiB=1024**3;
// Poll on the app clock, reuse one OS reading for 10 s and receive
// native output progress every 2 s. The index has its own clock.
function machine({cores=10,cpu=.32,thermal='fair',adaptive=true}={}) {
  let sec=0;
  const now=()=>1_000_000+sec*1000;
  const r={supported:true,source:'macos-native',thermal,cores,cpuUsage:cpu,
    acPower:true,lowPowerMode:false,totalMemoryBytes:16*GiB,availableMemoryBytes:5*GiB};
  const policy=new LivePreparationPolicy({now,adaptive,resources:async()=>{
    const sampledAt=now()-sec%10*1000;
    return {sampledAt,cpuSince:sampledAt-10000,...r};
  }});
  const step=async(next={},n=1)=>{
    sec+=n;
    return policy.evaluate({recordingIdentity:'room',writerSource:'flv',generation:3,recordingCount:1,
      sourceReady:true,recordingHealthy:true,recordingState:'healthy',recordingWriteHealthy:true,ingestLagMs:0,
      outputAdvancedAt:now()-sec%2*1000,indexPending:false,loopDelayMs:22,writeLatencyMs:4,indexWriteLatencyMs:4,
      hardwareAvailable:true,sourceSeconds:420+sec,writerCheckedAt:now(),...next});
  };
  async function tick(n,c){
    let a;
    for(let i=0;i<n;i++)a=await step(c);
    return a;
  }
  const start=()=>policy.start('room');
  const end=(token,completion={completedSeconds:30,pendingSeconds:210})=>policy.finish(token,completion);
  async function run(duration,completion) {
    const token=start();assert.ok(token);
    assert.equal(start(),null);
    const last=await tick(duration);assert.equal(last.urgent,false);
    end(token,completion);return token;
  }
  async function prime() {
    assert.ok((await tick(31)).allowed);
    await run(8);
    return tick(23);
  }
  return {policy,r,now,step,tick,prime,run,start,end,advance:n=>{sec+=n;}};
}

test('a warm Mac keeps its existing base speed, budgets verified low-speed work independently and steps back up',async()=>{
  const f=machine();
  const normal=await f.prime();assert.equal(normal.pace.readRate,4);
  f.r.cpuUsage=.44;
  for(const expected of [18000,22000,24000]){
    const d=await f.step();
    assert.equal(d.tempered,true);assert.equal(d.budgetMs,expected);
    assert.equal(d.pace.readRate,3);assert.equal(d.blockSeconds,30);assert.equal(d.tailSeconds,90);assert.ok(!d.catchUp);
    const job=await f.run(11);
    assert.ok(job.measured);
    const rest=Math.ceil(11*60000/expected)-11;
    assert.equal((await f.tick(rest-1)).allowed,false);
  }
  f.r.cpuUsage=.31;
  await f.tick(11);
  const normalAgain=await f.step();
  assert.ok(normalAgain.allowed);assert.equal(normalAgain.pace.readRate,4);
  await f.run(8);const fast=await f.tick(28);
  assert.ok(fast.catchUp);assert.equal(fast.pace.readRate,6);
});

test('a load reading overlapping real work cannot spend the same compulsory rest twice',async()=>{
  const f=machine();
  await f.tick(32);await f.run(9);
  f.r.cpuUsage=.56;
  const hold=await f.step();
  assert.equal(hold.reason,'work-budget');assert.ok(hold.overlap);assert.equal(f.start(),null);
  await f.tick(7);f.r.cpuUsage=.27;
  assert.equal((await f.tick(12)).allowed,false);
  assert.equal((await f.step()).allowed,true);
  const g=machine();await g.prime();g.r.cpuUsage=.56;
  const busy=await g.step();assert.equal(busy.reason,'cpu-busy');assert.ok(!busy.allowed);
});

test('the 2x band is bounded, slower tasks earn no bonus, and memory pressure is never counted as heat',async()=>{
  for(const [cores,cpu]of [[4,.44],[6,.45],[10,.51]]){
    const f=machine({cores});await f.prime();f.r.cpuUsage=cpu;
    const d=await f.step();assert.ok(d.tempered);assert.equal(d.pace.readRate,2);
    const job=await f.run(19);assert.equal(job.budgetMs,18000);
    assert.equal((await f.tick(47)).budgetMs,18000);
    f.r.availableMemoryBytes=2.9*GiB;const low=await f.step();
    assert.equal(low.reason,'memory-pressure');assert.equal(f.start(),null);
  }
});

test('no relaxation with unverified progress, replaced scope, unsupported resources, foreground or high load',async()=>{
  for(const change of [
    {outputAdvancedAt:undefined},{outputAdvancedAt:0},{indexPending:true},{ingestLagMs:100},
    {writerCheckedAt:0},{sourceSeconds:15},{recordingCount:2},{writerSource:'new'},{generation:4},
    {recordingWriteHealthy:false},{indexWriteLatencyMs:101},{writeLatencyMs:81},
    {loopDelayMs:76},{foreground:true},{recordingHealthy:false},{sourceReady:false}
  ]){
    const f=machine();await f.prime();f.r.cpuUsage=.44;
    const d=await f.step(change);assert.ok(!d.allowed,JSON.stringify(change));assert.equal(f.start(),null);
  }
  for(const sample of [
    {cpuUsage:.53},{cpuUsage:.50,cores:4},{acPower:false},{lowPowerMode:true},{availableMemoryBytes:3.1*GiB},
    {cpuSince:undefined},{cpuSince:0},{sampledAt:0},{thermal:'critical'},{thermal:'serious'},{thermal:'unknown'}
  ]){
    const f=machine();await f.prime();Object.assign(f.r,{cpuUsage:.44},sample);
    assert.equal((await f.step()).allowed,false,JSON.stringify(sample));assert.equal(f.start(),null);
  }
  for(const f of [machine({adaptive:false}),machine()]){
    await f.prime();f.r.cpuUsage=.44;
    assert.ok(!(await f.step({},7)).allowed);
  }
});

test('the reduced-pace worker immediately yields on pressure, locks out this extra path and never grants a second worker',async()=>{
  for(const change of [{indexWriteLatencyMs:148},{recordingWriteHealthy:false,writeLatencyMs:810},
    {ingestLagMs:100},{outputAdvancedAt:0},{indexPending:true},{loopDelayMs:160},{resource:{cpuUsage:.67}},
    {resource:{thermal:'serious'}},{resource:{availableMemoryBytes:3*GiB}}]){
    const f=machine();await f.prime();f.r.cpuUsage=.44;await f.step();
    const token=f.start();assert.ok(token?.tempered);assert.equal(f.start(),null);
    await f.tick(3);Object.assign(f.r,change.resource);
    const decision=await f.step(change);assert.ok(decision.urgent,JSON.stringify(change));
    f.end(token,{outcome:'interrupted'});
    assert.equal(f.policy.state('room').hardware.stopped,true);
    assert.equal(f.policy.state('other').hardware.stopped,false);
  }
});

test('reducing load does not compromise the safety tail or create work from a cache hit',async()=>{
  for(const result of [{},{completedSeconds:0,pendingSeconds:330},{completedSeconds:30,pendingSeconds:0},
    {completedSeconds:1,pendingSeconds:160},{outcome:'interrupted'}]){
    const f=machine();await f.tick(31);await f.run(8,result);
    await f.tick(23);f.r.cpuUsage=.43;assert.ok(!(await f.step()).allowed);
  }
  const f=machine();await f.prime();f.r.cpuUsage=.44;
  const d=await f.step({outputAdvancedAt:f.now()},2.5);assert.ok(d.allowed);
  f.advance(.25);assert.equal(f.start(),null,'output proof also expires during reconciliation');
});

test('an hour of alternating encode load and idle samples improves coverage without weakening the hard stop',async()=>{
  async function run(measured,late=false) {
    const f=machine();let job=null,finish=0,prepared=0,cap=0,low=0,overlap=0,atRelease=0;
    const ledger=[];
    for(let t=1;t<=3600;t++){
      if(t===1140)atRelease=prepared;
      if(job&&t===finish){
        // Finish on the next poll without counting any unsealed portion.
        await f.step({sourceSeconds:t,...(!measured?{outputAdvancedAt:undefined}:{})});
        prepared+=30;assert.ok(prepared<=cap);
        f.end(job,{completedSeconds:30,pendingSeconds:cap-prepared});job=null;
        continue;
      }
      if(t%10===0){
        const busy=ledger.filter(x=>x>t-10&&x<=t).length;
        f.r.cpuUsage=(t>700&&t<1140||late&&t>=3200 ? .43 : .31)+busy*.019;
      }
      if(job)ledger.push(t);
      const d=await f.step({sourceSeconds:t,sourceReady:t>=102,...(!measured?{outputAdvancedAt:undefined}:{})});
      if(d.overlap)overlap++;
      if(!d.allowed)continue;
      assert.ok(!job&&d.usedMs<d.budgetMs&&d.tailSeconds===90&&d.budgetMs<=24000);
      cap=Math.floor((t-90)/30)*30;
      if(cap<=prepared)continue;
      job=f.start();assert.ok(job);if(job.tempered)low++;
      finish=t+Math.ceil(30/d.pace.readRate+1);
    }
    return {prepared,low,overlap,atRelease};
  }
  const original=await run(false),adaptive=await run(true);
  assert.equal(original.low,0);assert.ok(adaptive.overlap>0&&adaptive.low>0);
  // Both policies can eventually catch up after a long quiet spell.
  // Check coverage while busy too, including a busy end to the recording.
  assert.ok(adaptive.atRelease>=original.atRelease+240,JSON.stringify({adaptive,original}));
  assert.ok(adaptive.prepared>=original.prepared&&adaptive.prepared>=3450);
  const stop=await run(true,true),normal=await run(false,true);
  assert.ok(stop.prepared>=normal.prepared+180,JSON.stringify({stop,normal}));
});

test('a lost CPU window, a preview and a stopped source cannot silently extend a hardware grant',async()=>{
  for(const changed of [{foreground:true},{generation:4},{writerSource:'another'},{recordingCount:2},
     {recordingState:'observing'},{recordingHealthy:false},{resource:{lowPowerMode:true}},
     {resource:{cpuSince:undefined}},{resource:{sampledAt:0}},{resource:{thermal:'critical'}}]){
    const f=machine();await f.prime();f.r.cpuUsage=.45;await f.step();
    const job=f.start();assert.ok(job.tempered);
    Object.assign(f.r,changed.resource);
    const d=await f.step(changed);assert.ok(d.urgent,JSON.stringify(changed));
    f.end(job,{outcome:'interrupted'});
    if(changed.foreground)assert.equal(f.policy.state('room').hardware.stopped,false);
  }
  const f=machine();await f.prime();f.r.cpuUsage=.45;await f.step();
  const job=f.start();
  const end=await f.tick(22);assert.equal(end.reason,'slow-encoder');assert.ok(end.urgent);
  f.end(job,{outcome:'interrupted'});
  assert.ok(f.policy.state('room').hardware.stopped);
});

test('an empty queue can only try again after a whole new block and cannot earn a larger budget',async()=>{
  const f=machine();await f.tick(31);await f.run(8,{completedSeconds:30,pendingSeconds:0});
  f.r.cpuUsage=.43;
  for(let i=0;i<29;i++)assert.equal((await f.step()).allowed,false);
  const next=await f.tick(6);assert.ok(next.allowed&&next.tempered);
  assert.equal(next.budgetMs,18000);assert.equal(next.pace.readRate,3);
});

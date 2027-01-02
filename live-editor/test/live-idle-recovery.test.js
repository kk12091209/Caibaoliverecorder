import test from 'node:test';
import assert from 'node:assert/strict';
import {examples,inferredTrace,replay} from '../scripts/replay-live-preparation.mjs';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';

// Move the first editor spike ahead of the first hardware grant. There
// is no basis for an ordinary write trial at that point. Only later real
// full blocks can establish the baseline needed by a much longer hold.
const log=examples[1],trace={...inferredTrace(log),index:[607],spikes:[120,1079]};
async function run(telemetry){
  const attempts=[];
  class Recorder extends LivePreparationPolicy{
    start(id){
      const grant=super.start(id);
      if(grant?.resting)attempts.push(grant);
      return grant;
    }
  }
  const result=await replay(log,{Policy:Recorder,trace,telemetry,collect:true});
  return {result,attempts};
}
const io=(c,ms=845)=>Object.assign(c,{recordingWriteHealthy:false,writeLatencyMs:ms,ioSettledAt:undefined});

test('ten minutes of independent, idle progress and another measured minute allow one slow block',async()=>{
  const {result,attempts}=await run();
  assert.equal(attempts.length,1);
  const [a]=attempts;
  assert.ok(a.startSeconds>=1079+600+60);assert.ok(a.writeTrial&&a.recovered);
  assert.equal(a.budgetMs,18000);assert.equal(a.blockSeconds,30);assert.ok(!a.catchUp);
  assert.equal(result.events.find(e=>e.trial&&e.event==='start').rate,2);
  assert.ok(result.prepared>log.prepared);assert.equal(result.shorter,0);
});

test('an idle spike must commit after the poll and wait again, without earning sleep or foreground credit',async()=>{
  for(const cause of ['idle','preview','missing','battery']){
    const {attempts}=await run(({t,context:c,resource:r})=>{
      if(t===1710)io(c,1382);
      if(t>=1200&&t<1400){
        if(cause==='preview')c.foreground=true;
        if(cause==='missing')delete c.ioSettledAt;
        if(cause==='battery')r.acPower=false;
      }
    });
    assert.equal(attempts.length,1,cause);
    assert.ok(attempts[0].startSeconds>=(cause==='idle'?1830:1940),cause);
  }
});

test('no idle exception for actual recording failures, no proof, damaged sources or overlapping faults',async()=>{
  for(const cause of ['unhealthy','stale','missing-first','combined','hot','low-memory','source','edit','frozen',
      'no-encoder','permanent','no-ack','no-baseline','pending','backlog','new-source','continuous']){
    const {attempts,result}=await run(({t,context:c,resource:r})=>{
      if(cause==='missing-first'&&t>=121&&t<=128)delete c.ioSettledAt;
      if(cause==='no-baseline'&&t>=238&&t<1079)c.foreground=true;
      if(t===1300){
        io(c,cause==='permanent'?2501:755);
        if(cause==='unhealthy')c.recordingHealthy=false;
        if(cause==='combined')c.loopDelayMs=605;
        if(cause==='new-source')c.writerSource='different';
      }
      if(t===1410){
        if(cause==='hot')r.thermal='serious';
        if(cause==='low-memory')r.availableMemoryBytes=512*1024**2;
        if(cause==='source')c.writerSource='different';
        if(cause==='edit')c.generation++;
      }
      if(t>1300&&t<1310){
        if(cause==='pending')c.indexPending=true;
        if(cause==='stale')c.writerCheckedAt-=9000;
        if(cause==='frozen')c.sourceSeconds=1300;
        if(cause==='continuous')io(c,820);
        if(cause==='no-ack')delete c.ioSettledAt;
      }
      if(t>=1300&&cause==='backlog')c.ingestLagMs=18000;
      if(t>1300&&cause==='no-encoder')c.hardwareAvailable=false;
    });
    assert.equal(attempts.length,0,cause);assert.equal(result.passed,0,cause);
    assert.ok(result.prepared<=log.prepared,cause);
  }
});

test('no second chance after a long-hold write trial is interrupted',async()=>{
  const {result,attempts}=await run(({t,context:c})=>{if(t===1745)c.foreground=true;});
  assert.equal(attempts.length,1);assert.equal(result.passed,0);
  assert.equal(attempts[0].retryMs,undefined);assert.equal(result.prepared,log.prepared);
});

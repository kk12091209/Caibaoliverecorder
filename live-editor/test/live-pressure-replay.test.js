import test from 'node:test';
import assert from 'node:assert/strict';
import {examples,inferredTrace,replay} from '../scripts/replay-live-preparation.mjs';
import {reportTrial,sampleLiveWait} from '../server/live-preparation-report.js';

for(const log of examples){
  test(log.platform+' long recording: actual interruption anchors, one running block and a sealed 90-second tail',async()=>{
    const result=await replay(log,{collect:true});
    assert.equal(result.waits.foreground||0,log.foreground);
    assert.equal(result.prepared%30,0);assert.ok(result.prepared<=log.duration-90);
    assert.ok(result.prepared/log.duration>.90);
    const releases=result.events.filter(e=>e.event==='interrupted');
    assert.deepEqual(releases.map(e=>[e.at,e.reason]),log.yields);
    const starts=result.events.filter(e=>e.event==='start');
    assert.ok(starts.every(e=>e.prepared+30+90<=e.at&&e.budget<=28000));
    assert.equal(starts.find(e=>e.at>=inferredTrace(log).parkedAt).prepared,log.prepared);
    if(log.platform==='B站'){
      assert.equal(result.attempts,2);assert.equal(result.passed,1);
      const trials=starts.filter(e=>e.trial);
      assert.ok(trials.every(e=>e.rate===2&&e.budget===18000&&!e.shortened));
      const recovered=result.events.find(e=>e.passed);
      assert.ok(recovered.at>releases.at(-1).at+180);
      const higher=starts.filter(e=>e.shortened);
      assert.ok(higher.length>0);
      assert.ok(higher.every(e=>e.failures===0&&e.at>=recovered.at+1200));
    }
  });
  test(log.platform+' long recording: a continuing backlog or missing proof earns zero additional protected work',async()=>{
    for(const pattern of ['unsafe','no-ack']){
      const result=await replay(log,{pattern});
      assert.equal(result.prepared,log.prepared,pattern);assert.equal(result.passed,0);
    }
    const guarded=await replay(log,{pattern:'waves'});
    assert.ok(guarded.prepared>log.prepared&&guarded.prepared<log.duration-90);
  });
}

test('requalification after a measured loop recovery requires continuing commits and normal measured hardware capacity',async()=>{
  for(const condition of ['no-receipts','low-memory','small-device','recent-pressure']){
    const result=await replay(examples[0],{collect:true,telemetry({t,resource,context}){
      if(t<2100)return;
      if(condition==='no-receipts')delete context.ioSettledAt;
      if(condition==='low-memory')resource.availableMemoryBytes=3.6*1024**3;
      if(condition==='small-device')resource.cores=6;
      if(condition==='recent-pressure'&&t%500===0)context.foreground=true;
    }});
    assert.equal(result.passed,1,condition);assert.equal(result.shorter,0,condition);
  }
});

test('trial diagnostics include known reasons, measured context and retry interval, without inputs or unbounded growth',()=>{
  const report={},lines=[];
  const diagnostics={record:(_,line)=>lines.push(line)};
  const job={id:'example',token:{loopTrial:true,attempt:2,trialReason:'foreground',retryMs:300000,startSeconds:1900},
    live:{pace:{readRate:2}}};
  reportTrial(diagnostics,report,job,12246);
  assert.match(lines[0],/第 2 次试跑.*1900 秒.*读速 2.*12246 ms.*前台占用.*300 秒后重新观察/);
  assert.match(report.loopTrial,/前台占用.*共试跑 2 次/);
  job.token.trialReason='C:/private/notes?token=secret';job.token.retryMs=undefined;
  reportTrial(diagnostics,report,job,14000);
  assert.doesNotMatch(JSON.stringify([lines,report]),/private|secret/);
  assert.match(report.loopTrial,/本场保持暂停/);
  for(let n=0;n<12;n++)sampleLiveWait(report,{incident:{at:n,loop:630,index:82,write:6,failures:n}},n*1000);
  assert.equal(report.incidents.length,3);assert.match(report.incidents.at(-1),/第11秒.*主线程630ms/);
});

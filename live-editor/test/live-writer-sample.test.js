import test from 'node:test';
import assert from 'node:assert/strict';
import {reportTrial} from '../server/live-preparation-report.js';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';

function fixture({firstCpu=0}={}){
  let at=1_000_000;
  const id='recording';
  const policy=new LivePreparationPolicy({now:()=>at,resources:async()=>({
    source:'macos-native',supported:true,acPower:true,lowPowerMode:false,thermal:'fair',cores:10,
    sampledAt:at-at%10000,cpuSince:at-at%10000-10000,cpuUsage:at-1_000_000<firstCpu?null:.23,totalMemoryBytes:16*1024**3,availableMemoryBytes:5*1024**3
  })});
  const state=policy.state(id);
  async function poll(change={},ms=1000){
    at+=ms;
    const q={bytes:at+800,media:at,pos:at,at:at-120,stamp:at-60,
      slowAt:0,slowMs:0,measured:1,writing:null,indexing:null,commitConfirmed:true};
    const c={recordingIdentity:id,recordingCount:1,writerSource:'primary',generation:2,
      writerCheckedAt:at,writerAdvancedAt:at-90,outputAdvancedAt:at-90,sourceSeconds:at/1000,sourceReady:true,
      ioSettledAt:at-120,ioProgress:q,recordingState:'healthy',recordingHealthy:true,recordingWriteHealthy:true,
      ingestLagMs:0,indexPending:false,hardwareAvailable:true,loopDelayMs:22,writeLatencyMs:1,indexWriteLatencyMs:5};
    if(typeof change==='function')change(c,q,at);
    else Object.assign(c,change);
    return policy.evaluate(c);
  }
  async function run(n){
    let d;while(n--)d=await poll();
    return d;
  }
  const late=(extra=()=>{})=>poll((c,q,now)=>{
    c.writerAdvancedAt=c.outputAdvancedAt=now-1526;
    c.recordingWriteHealthy=false;c.writeLatencyMs=1426;c.ioSettledAt=undefined;
    q.writing=now-1426;q.at=now-1978;q.stamp=now-1370;
    extra(c,q,now);
  });
  return {state,policy,id,poll,late,run,now:()=>at};
}

test('a late writer sample stops the worker immediately, needs later bytes and a committed index, and earns no instant restart',async()=>{
  const f=fixture();assert.ok((await f.run(32)).allowed);
  const token=f.policy.start(f.id);assert.ok(token);
  const d=await f.late();
  assert.ok(d.urgent&&!d.allowed);assert.equal(d.reason,'recording-observation');
  assert.equal(f.state.failures,0);
  f.policy.finish(token,{outcome:'interrupted'});
  const fresh=await f.poll();
  assert.ok(fresh.writerConfirmed);assert.equal(fresh.allowed,false);assert.equal(f.state.failures,0);
  assert.equal((await f.run(29)).allowed,false);assert.ok((await f.poll()).allowed);
});

test('a fast later sample cannot erase real slow writes or conceal unconfirmed progress',async()=>{
  for(const mode of ['real','missing','epoch','source','expired','frozen','lag','backwards','slow-index','repeated-loop','fresh-slow']){
    const f=fixture();await f.run(32);assert.ok((await f.late()).urgent,mode);
    const modify=(c,q,now)=>{
      if(mode==='real'){q.slowAt=now-900;q.slowMs=853;}
      if(mode==='missing')delete q.stamp;
      if(mode==='epoch')c.generation++;
      if(mode==='source')c.writerSource='replacement';
      if(mode==='frozen')q.pos=now-1000;
      if(mode==='lag')c.indexPending=true;
      if(mode==='backwards')q.bytes=0;
      if(mode==='slow-index'){c.indexWriteLatencyMs=900;c.recordingWriteHealthy=false;}
      if(mode==='repeated-loop')c.loopDelayMs=282;
      if(mode==='fresh-slow'){c.recordingWriteHealthy=false;c.writeLatencyMs=745;q.measured=745;}
    };
    let d=await f.poll(modify,mode==='expired'?2600:1000);
    if(mode==='frozen'||mode==='repeated-loop')d=await f.poll(modify,mode==='frozen'?2000:1000);
    assert.ok(d.urgent&&!d.allowed&&!d.writerConfirmed,mode);
    assert.equal(f.state.failures,1,mode);
    if(mode==='real'){assert.equal(d.reason,'recording-write-pressure');assert.equal(d.incident.write,853);}
  }
  for(const mode of ['recent','legacy','already-slow','both']){
    const f=fixture();await f.run(32);
    const d=await f.late((c,q,now)=>{
      if(mode==='recent')q.stamp=now-190;
      if(mode==='legacy')delete q.slowAt;
      if(mode==='already-slow')q.measured=501;
      if(mode==='both')c.loopDelayMs=600;
    });
    assert.ok(d.urgent&&d.reason==='recording-write-pressure',mode);
    assert.equal(f.state.failures,1,mode);
  }
});

test('an interrupted block, delayed IPC and a synchronous index commit retain the active strikes and recover after the full hold',async()=>{
  const f=fixture();await f.run(32);
  f.state.published={count:41,source:'primary',generation:2,at:f.now()-27000};
  f.state.failures=f.state.feedback.transientFailures=1;
  const token=f.policy.start(f.id);assert.ok(token);
  assert.ok((await f.poll({writeLatencyMs:470,loopDelayMs:252,ioSettledAt:undefined})).urgent);
  f.policy.finish(token,{outcome:'interrupted'});
  const stopped=f.now();assert.equal(f.state.failures,2);
  await f.run(21);assert.ok((await f.late()).urgent);
  assert.ok((await f.poll({loopDelayMs:272})).urgent);
  assert.ok((await f.poll()).writerConfirmed);
  assert.equal(f.state.failures,2);
  await f.run(23);
  const commit=await f.poll({recordingWriteHealthy:false,indexWriteLatencyMs:925,indexWriteStage:'index',
    indexStageMs:620,loopDelayMs:621});
  assert.ok(commit.urgent);assert.equal(f.state.failures,3);assert.equal(f.state.disabled,true);
  await f.run(30);assert.equal(f.state.disabled,true);
  assert.ok((await f.poll()).verifiedPending);assert.equal(f.state.failures,2);assert.equal(f.state.recovery,false);
  assert.equal(f.state.cooldownUntil,stopped+120000);
  while(f.now()<stopped+149000)assert.equal((await f.poll()).allowed,false);
  assert.ok((await f.poll()).allowed);
});

function inFlight(c,q,at){
  Object.assign(c,{recordingWriteHealthy:false,writeLatencyMs:783,ioSettledAt:undefined,
    writerAdvancedAt:at-881,outputAdvancedAt:at-881});
  q.writing=at-783;
}

test('two acknowledged start-up peaks restart one idle observation and keep the full last cooldown',async()=>{
  const f=fixture();await f.run(39);
  assert.ok((await f.poll(inFlight)).urgent);
  await f.run(13);
  await f.poll((c,q,at)=>{
    c.writeLatencyMs=182;c.indexWriteLatencyMs=293;c.loopDelayMs=245;
    q.writing=at-182;c.ioSettledAt=undefined;
  });
  assert.ok((await f.poll(inFlight)).urgent);
  const last=f.now();
  assert.equal(f.state.failures,1);
  await f.run(30);
  assert.equal(f.state.failures,1);
  assert.ok((await f.poll()).verifiedPending);
  assert.equal(f.state.failures,0);assert.equal(f.state.cooldownUntil,last+60000);
  await f.run(58);assert.equal((await f.poll()).allowed,true);
});

test('no open-ended revalidation for continuing writes, a third spike or a missed confirmation',async()=>{
  for(const mode of ['third','missing','stationary','rollback','unusable','long']){
    const f=fixture();await f.run(39);
    await f.poll(inFlight);
    for(let i=1;i<=15;i++){
      await f.poll((c,q,at)=>{
        if(mode==='missing'&&i<=6)c.ioSettledAt=undefined;
        if(mode==='stationary'&&i===2)q.media=0;
        if(mode==='rollback'&&i===4)q.stamp=at-2000;
        if(mode==='unusable'&&i===3)delete c.ioProgress;
        if(mode==='long'&&i===1){q.slowAt=at-200;q.slowMs=2300;}
      });
    }
    await f.poll(inFlight);
    if(mode==='third'){await f.run(10);await f.poll(inFlight);}
    await f.run(45);
    assert.ok(f.state.failures>0,mode);
  }
});

test('after a successful slow block only a new independently confirmed idle strike may retire',async()=>{
  const f=fixture();await f.run(50);
  const scope={source:'primary',generation:2,count:7};
  Object.assign(f.state,{attempted:true,trialTried:true,writeResumed:scope,published:{...scope,at:f.now()-13000},
    failures:2,recovery:false});
  f.state.feedback.transientFailures=2;
  await f.poll(inFlight);assert.equal(f.state.disabled,true);
  await f.run(10);await f.poll({indexWriteLatencyMs:152});
  await f.run(22);assert.equal(f.state.disabled,true);
  await f.poll({indexWriteLatencyMs:161});
  await f.run(30);assert.equal(f.state.disabled,true);
  const d=await f.poll();assert.ok(d.verifiedPending);
  assert.equal(f.state.failures,2);assert.equal(f.state.disabled,false);
  assert.equal(f.state.trialTried,true);assert.equal(f.state.recovery,false);
});

test('only measured media under healthy load can repay one bounded strike, never a cache hit or trial',async()=>{
  for(const mode of ['clean','old','late','freeze','gap','skip','trial','real-fault','busy','long']){
    const f=fixture();
    await f.run(32);
    const job=f.policy.start(f.id);assert.ok(job);
    if(mode==='trial')f.state.trialTried=true;
    const stop=await f.poll((c,q,at)=>{
      inFlight(c,q,at);
      if(mode==='old')delete q.stamp;
      if(mode==='real-fault')c.recordingHealthy=false;
      if(mode==='long')c.writeLatencyMs=3000;
    });
    assert.ok(stop.urgent);f.policy.finish(job,{outcome:'interrupted'});
    const start=f.now(),held=start+60000;
    let blocks=0,completedAt;
    for(let s=1;s<330&&blocks<7;s++){
      const d=await f.poll((c,q)=>{
        if(mode==='late'&&s<=6)c.ioSettledAt=undefined;
        if(mode==='freeze')q.media=100;
        if(mode==='gap'&&s%13===0)delete q.stamp;
        if(mode==='busy'&&s%11===0)c.writeLatencyMs=330;
      });
      if(s<90)assert.ok(!d.allowed);
      if(!d.allowed)continue;
      const tok=f.policy.start(f.id);assert.ok(tok);
      const duration=tok.catchUp?6:8;
      await f.run(duration);s+=duration;
      f.policy.finish(tok,{outcome:'success',completedSeconds:mode==='skip'?0:30,pendingSeconds:240});
      blocks++;
      if(f.state.failures===0)completedAt??=f.now();
      if(blocks<6)assert.equal(f.state.failures,1,mode);
    }
    assert.equal(blocks,7,mode);
    if(mode==='clean')assert.ok(completedAt>=held+120000);
    else assert.equal(f.state.failures,1,mode);
  }
});

test('a second long-rest probe needs a successful first one, later publications, ten measured minutes and a fresh two minutes',async()=>{
  for(const mode of ['ok','interrupted','prior-failed','already-used','few','no-commit','old','clock-loss']){
    const f=fixture();await f.run(32);
    const key={source:'primary',generation:2};
    Object.assign(f.state,{attempted:true,trialTried:true,recovery:false,failures:2,
      writeResumed:mode==='prior-failed'?undefined:{...key,count:4,second:mode==='already-used'},
      published:{...key,count:mode==='few'?6:7,at:f.now()-13000}});
    f.state.feedback.transientFailures=2;
    const stop=await f.poll((c,q,at)=>{
      inFlight(c,q,at);c.loopDelayMs=300;
      if(mode==='old')delete q.stamp;
    });
    assert.ok(stop.urgent&&f.state.disabled);
    const start=f.now();
    let grant;
    for(let s=1;s<=750;s++){
      const d=await f.poll((c,q)=>{
        if(mode==='no-commit'&&s<=6)c.ioSettledAt=undefined;
        if(mode==='clock-loss'&&s>=700)delete q.stamp;
      });
      if(d.allowed){grant=d;break;}
    }
    if(!['ok','interrupted'].includes(mode)){assert.equal(grant,undefined,mode);continue;}
    assert.ok(f.now()-start>=720000);assert.equal(grant.pace.readRate,2);assert.equal(grant.budgetMs,18000);
    const token=f.policy.start(f.id);assert.ok(token.resting&&token.writeTrial);
    assert.equal(token.attempt,2);
    if(mode==='interrupted'){
      assert.ok((await f.poll(inFlight)).urgent);
      f.policy.finish(token,{outcome:'interrupted'});
      await f.run(1400);
      assert.ok(f.state.disabled);assert.equal(f.state.restGuard,false);
    }else{
      await f.run(16);
      f.policy.finish(token,{outcome:'success',completedSeconds:30,pendingSeconds:600});
      assert.ok(token.recovered);assert.equal(f.state.failures,2);
      assert.equal(f.state.writeResumed.second,true);
      const report={resumedSeconds:150};
      reportTrial(null,report,{id:f.id,token,live:grant},16000);
      assert.equal(report.resumedSeconds,150);assert.match(report.writeTrial,/共试跑 2 次/);
    }
  }
});

test('a stale packet overlapping a brief editor pause requires fresh receipts and cannot absolve active or actually slow I/O',async()=>{
  for(const mode of ['confirmed','slow','active','too-old','short-gap','long-then-fast','no-index']){
    const f=fixture();await f.run(32);
    const token=mode==='active'&&f.policy.start(f.id);
    const hit=await f.late((c,q,at)=>{
      c.loopDelayMs=341;
      q.writing=at-629;q.stamp=at-(mode==='short-gap'?300:387);q.at=at-1213;
      c.writerAdvancedAt=at-729;c.writeLatencyMs=629;
      if(mode==='too-old')q.stamp=at-2750;
    });
    assert.ok(hit.urgent&&!hit.allowed);
    if(token)f.policy.finish(token,{outcome:'interrupted'});
    if(['active','too-old','short-gap'].includes(mode)){
      assert.equal(f.state.failures,1,mode);continue;
    }
    assert.equal(f.state.failures,0,mode);
    const later=await f.poll((c,q,at)=>{
      if(mode==='slow'){q.slowMs=700;q.slowAt=at-700;}
      if(mode==='long-then-fast')q.rawLong=at-100;
      if(mode==='no-index')q.commitConfirmed=false;
    });
    if(mode==='confirmed')assert.ok(later.writerConfirmed&&!later.allowed);
    else{
      if(mode==='no-index')await f.poll({},2000);
      assert.equal(f.state.failures,1,mode);
    }
  }
});

test('different writer and DB sampling phases can prove an older committed position, never the newer bytes',async()=>{
  for(const mode of ['progress','never-covered','future','stale','late-queue','two-slow-writers']){
    const f=fixture();await f.run(32);
    await f.poll((c,q,at)=>{
      Object.assign(c,{recordingWriteHealthy:false,writeLatencyMs:985,indexWriteLatencyMs:2,
        loopDelayMs:194,writerAdvancedAt:at-1084,outputAdvancedAt:at-1084,ioSettledAt:undefined});
      q.writing=at-985;q.stamp=at-(mode==='late-queue'?60:283);
      if(mode==='two-slow-writers')c.indexWriteLatencyMs=680;
    });
    let retired=0;
    for(let i=1;i<=45;i++){
      const d=await f.poll((c,q,at)=>{
        // This 200 ms sample precedes the newest cursor by 120 ms. It
        // already covers the previous second's committed position.
        q.stamp=at-240;c.writerAdvancedAt=at-300;
        q.bytes=at-(mode==='never-covered'?1300:100);
        if(mode==='future')q.stamp=at-20;
        if(mode==='stale')q.stamp=at-1150;
      });
      if(d.verifiedPending)retired++;
      assert.equal(d.allowed,false);
    }
    assert.equal(retired,mode==='progress'?1:0,mode);
  }
});

test('the first CPU sample can be late without discarding timely independent writer receipts or earning quiet time',async()=>{
  for(const missing of [false,true]){
    const f=fixture({firstCpu:20000});
    await f.run(10);
    const hit=await f.poll((c,q,at)=>{
      Object.assign(c,{recordingWriteHealthy:false,writeLatencyMs:572,indexWriteLatencyMs:654});
      Object.assign(q,{slowAt:at-68,slowMs:572,measured:572});
    });
    assert.ok(hit.urgent);assert.equal(f.state.failures,1);
    let verified;
    for(let relative=12;relative<=102;relative++){
      const d=await f.poll((c,q)=>{
        q.slowAt=1010932;q.slowMs=572;
        if(missing&&relative<20)c.ioSettledAt=undefined;
      });
      if(d.verifiedPending)verified=relative;
      if(relative<101)assert.equal(d.allowed,false);
    }
    if(missing){assert.equal(verified,undefined);assert.equal(f.state.failures,1);}
    else {assert.equal(verified,50);assert.equal(f.state.failures,0);}
  }
});

test('a recorded slow completion followed immediately by another append still requires a newer dual receipt',async()=>{
  for(const mode of ['ok','missing','long','swapped']){
    const f=fixture();await f.run(34);
    f.state.attempted=true;
    f.state.published={count:9,at:f.now()-21000,source:'primary',generation:2};
    const at=f.now()+1000;
    await f.poll((c,q)=>{
      Object.assign(c,{recordingWriteHealthy:false,writeLatencyMs:644,indexWriteLatencyMs:706,ioSettledAt:undefined});
      Object.assign(q,{writing:at-180,measured:644,slowAt:at-337,slowMs:644});
    });
    assert.equal(f.state.failures,1);
    for(let i=1;i<=40;i++){
      await f.poll((c,q)=>{
        q.slowAt=at-337;q.slowMs=644;
        if(mode==='missing'&&i<=6)delete c.ioSettledAt;
        if(mode==='long')q.rawLong=at+500;
        if(mode==='swapped'&&i===3)c.writerSource='other';
      });
    }
    assert.equal(f.state.failures,mode==='ok'?0:1,mode);
    assert.ok(f.state.cooldownUntil>=at+60000);
  }
});

test('a matching delayed SQLite commit can be rechecked only at rest and with no new slow write in the gap',async()=>{
  for(const mode of ['confirmed','active','old','missing','begin','work','unmatched','new-raw','new-index','long','stale']){
    const f=fixture();await f.run(32);
    f.state.attempted=true;
    f.state.published={count:9,at:f.now()-23000,source:'primary',generation:2};
    const token=mode==='active'&&f.policy.start(f.id);
    const at=f.now()+1000;
    const decision=await f.poll((c,q)=>{
      Object.assign(q,{rawLong:0,at:at-1913,stamp:at-1186});
      Object.assign(c,{loopDelayMs:1169,writerAdvancedAt:at-1274,ioSettledAt:at-1274,
        databaseWait:{step:'commit',ms:1163,at:at-4}});
      if(mode==='old')delete q.rawLong;
      if(mode==='missing')delete c.databaseWait;
      if(mode==='begin'||mode==='work')c.databaseWait.step=mode;
      if(mode==='unmatched')c.databaseWait.ms=600;
      if(mode==='long')c.loopDelayMs=c.databaseWait.ms=2203;
      if(mode==='stale')q.stamp=at-2060;
    });
    assert.ok(decision.urgent&&!decision.allowed);
    if(token)f.policy.finish(token,{outcome:'interrupted'});
    let verified=0;
    for(let i=1;i<=40;i++){
      const d=await f.poll((c,q)=>{
        q.rawLong=0;
        if(mode==='new-raw'){q.slowAt=at-100;q.slowMs=900;}
        if(mode==='new-index')q.long=at-100;
      });
      assert.ok(!d.allowed);
      if(d.verifiedLoop)verified++;
    }
    assert.equal(verified,mode==='confirmed'?1:0,mode);
  }
});

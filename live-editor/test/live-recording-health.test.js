import test from 'node:test';
import assert from 'node:assert/strict';
import {LiveRecordingHealth} from '../server/live-recording-health.js';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';

function fixture(t,{platform='darwin'}={}){
  let now=100000,probes=0,blocked=false,enabled=0,disabled=0,resets=0;
  const room={roomId:123,platform:'bilibili',recording:true,recordingObservedAt:now,recordingStats:{totalOutputBytes:1000,sessionMaxTimestamp:1000}};
  const session={id:'recording',room:123,status:'recording',duration:180,error:''};
  const source={id:'source',session:'recording',closed:0,duration:180,error:'',header:JSON.stringify({video:'video',audio:'audio'})};
  const ingest={observedAt:now,unreadBytes:0,lastProgressAt:now,lastIngestAt:now,writeLatencyMs:1,inFlightWriteSince:null};
  const resource={supported:true,acPower:true,lowPowerMode:false,thermal:'nominal',sampledAt:now,totalMemoryBytes:16*1024**3,availableMemoryBytes:8*1024**3};
  const monitor={max:20e6,enable(){enabled++;},disable(){disabled++;},reset(){resets++;}};
  const sessions=[session],rooms=[room],sources=[source],settings=new Map();
  const health=new LiveRecordingHealth({store:{all:()=>sessions,sources:()=>sources,setting:key=>settings.get(key)},recorder:{rooms},
    ingestor:{healthSnapshot:()=>ingest},media:{liveHardwareAvailable:async()=>{probes++;return true;}},blocked:()=>blocked,
    resources:async()=>resource,now:()=>now,platform,loopMonitor:()=>monitor});
  t.after(()=>health.close());
  function tick(ms=1000,{progress=true}={}){
    now+=ms;room.recordingObservedAt=now;ingest.observedAt=now;resource.sampledAt=now;
    if(progress){room.recordingStats.totalOutputBytes+=100;room.recordingStats.sessionMaxTimestamp+=ms;ingest.lastProgressAt=now;}
    return health.context();
  }
  return {health,room,session,source,ingest,resource,monitor,sessions,rooms,sources,settings,tick,
    get now(){return now;},get probes(){return probes;},get disabled(){return disabled;},get enabled(){return enabled;},get resets(){return resets;},block:(value=true)=>{blocked=value;}};
}

test('live admission waits for actual bytes and media progress and releases its lazy monitor',async t=>{
  const f=fixture(t);assert.equal(f.enabled,0);
  assert.equal((await f.health.context()).recordingState,'observing');assert.equal(f.probes,0);
  const active=await f.tick();assert.equal(active.recordingHealthy,true);assert.equal(active.recordingWriteHealthy,true);
  assert.equal(active.hardwareAvailable,true);assert.equal(active.sourceReady,true);assert.equal(active.recordingIdentity,'recording');assert.equal(f.enabled,1);
  f.health.close();assert.equal(f.disabled,1);assert.equal((await f.health.context()).recordingHealthy,false);
});

test('unmatched or multiple rooms never borrow another recording identity',async t=>{
  const f=fixture(t);f.room.roomId=456;
  assert.equal((await f.health.context()).sessionId,undefined);assert.equal(f.probes,0);
  f.room.roomId=123;f.sessions.push({...f.session,id:'other'});
  const context=await f.health.context();assert.equal(context.recordingCount,2);assert.equal(context.sessionId,undefined);
});

test('missing stats or an unopened source stay in observation rather than claiming safety',async t=>{
  const f=fixture(t);delete f.room.recordingStats;
  assert.equal((await f.health.context()).recordingState,'observing');assert.equal(f.probes,0);
  f.sources.length=0;assert.equal((await f.health.context()).recordingState,'observing');
});

test('frozen media, recovery status and waiting sessions suppress work even with incoming bytes',async t=>{
  const f=fixture(t);await f.health.context();await f.tick();
  f.room.recordingStats.totalOutputBytes+=10000;
  const frozen=await f.tick(9000,{progress:false});assert.equal(frozen.recordingState,'unhealthy');
  await f.tick();f.room.recordingHealth={state:'recovering'};
  assert.equal((await f.health.context()).recordingState,'unhealthy');
  f.room.recordingHealth=null;f.session.status='waiting';assert.equal((await f.health.context()).recordingState,'unhealthy');
});

test('new source or reset recording counters needs fresh progress',async t=>{
  const f=fixture(t);await f.health.context();await f.tick();
  f.source.id='replacement';assert.equal((await f.health.context()).recordingState,'observing');
  await f.tick();f.room.recordingStats.totalOutputBytes=1;f.room.recordingStats.sessionMaxTimestamp=1;
  assert.equal((await f.health.context()).recordingState,'observing');
});

test('stale index samples, persistent backlog and slow/in-flight writes are visible to policy',async t=>{
  const f=fixture(t);await f.health.context();await f.tick();
  f.ingest.observedAt=f.now-9000;assert.equal((await f.health.context()).recordingState,'unhealthy');
  f.ingest.unreadBytes=2*1024**2;await f.tick();
  assert.equal((await f.tick(16000)).ingestLagMs,16000);
  f.ingest.unreadBytes=0;f.ingest.writeLatencyMs=501;
  let context=await f.tick();assert.equal(context.ingestLagMs,0);assert.equal(context.recordingWriteHealthy,false);
  f.ingest.writeLatencyMs=1;f.ingest.inFlightWriteSince=f.now-1000;
  assert.equal((await f.health.context()).recordingWriteHealthy,false);
});

test('unpowered, unsupported, busy or hot devices do not launch a new hardware probe',async t=>{
  for(const condition of ['battery','thermal','memory','foreground','windows'])await t.test(condition,async t=>{
    const f=fixture(t,{platform:condition==='windows'?'win32':'darwin'});await f.health.context();
    if(condition==='battery')f.resource.acPower=false;
    if(condition==='thermal')f.resource.thermal='serious';
    if(condition==='memory')f.resource.availableMemoryBytes=1024**3;
    if(condition==='foreground')f.block();
    const result=await f.tick();assert.equal(result.hardwareAvailable,false);assert.equal(f.probes,0);
  });
});

test('active hardware capability remains known so fair thermal state can pause without pretending hardware failed',async t=>{
  const f=fixture(t);await f.health.context();await f.tick();assert.equal(f.probes,1);
  f.resource.thermal='fair';assert.equal((await f.tick()).hardwareAvailable,true);assert.equal(f.probes,1);
  f.monitor.max=300e6;assert.equal((await f.tick()).loopDelayMs,300);assert.equal(f.probes,1);
});

test('Douyin maps only its namespaced session and considers actual original writer pressure',async t=>{
  const f=fixture(t);f.session.room=0;Object.assign(f.room,{roomId:'douyin:123',webRid:'123',platform:'douyin',recordingProgress:{observedAt:f.now,bytes:1000,mediaMs:1000,writeLatencyMs:1,inFlightWriteSince:null}});
  assert.equal((await f.health.context()).sessionId,undefined);
  f.settings.set('douyin-session:recording',{webRid:'123'});await f.health.context();
  f.room.recordingProgress.bytes+=100;f.room.recordingProgress.mediaMs+=1000;
  assert.equal((await f.health.context()).recordingHealthy,true);
  f.room.recordingProgress.inFlightWriteSince=f.now-1000;
  assert.equal((await f.health.context()).recordingWriteHealthy,false);
});

test('health is rechecked after the first asynchronous hardware probe',async t=>{
  const f=fixture(t);await f.health.context();
  f.health.media.liveHardwareAvailable=async()=>{await Promise.resolve();f.room.recordingHealth={state:'recovering'};return true;};
  const context=await f.tick();assert.equal(context.hardwareAvailable,true);assert.equal(context.recordingHealthy,false);assert.equal(context.recordingState,'unhealthy');
});

test('automatic work uses macOS pressure estimates and checks every recording writer',async t=>{
  const f=fixture(t);
  if((await import('node:os')).availableParallelism()<4){t.skip('device has no concurrent-media budget');return;}
  f.health.media.idlePolicy={resources:async()=>({available:4*1024**3})};
  const next={...f.session,id:'other',room:456},nextSource={...f.source,id:'other-source',session:next.id};
  const nextRoom={...f.room,roomId:456,recordingStats:{...f.room.recordingStats}};
  const nextIndex={...f.ingest};
  f.rooms.push(nextRoom);f.sessions.push(next);
  f.health.store.sources=id=>id===next.id?[nextSource]:[f.source];
  f.health.ingestor.healthSnapshot=id=>id===nextSource.id?nextIndex:f.ingest;
  assert.equal(f.health.automaticWorkHealthy(),false,'wait for the initial memory observation');
  await f.health.automaticMemoryPending;
  assert.equal(f.health.automaticWorkHealthy(),false,'writer not observed advancing yet');
  await f.tick();
  nextRoom.recordingObservedAt=f.now;
  nextRoom.recordingStats.totalOutputBytes+=100;
  nextRoom.recordingStats.sessionMaxTimestamp+=1000;
  nextIndex.observedAt=f.now;
  assert.equal(f.health.automaticWorkHealthy(),true);
  nextIndex.writeLatencyMs=550;
  assert.equal(f.health.automaticWorkHealthy(),false,'either recording can require the media queue to yield');
  nextIndex.writeLatencyMs=1;
  assert.equal(f.health.automaticWorkHealthy(),true);
});

test('Windows probes hardware only after measured load and power signals from the desktop host',async t=>{
  const f=fixture(t,{platform:'win32'});await f.health.context();
  Object.assign(f.resource,{source:'windows-native',cores:6,cpuUsage:null,thermal:undefined});
  assert.equal((await f.tick()).hardwareAvailable,false);assert.equal(f.probes,0);
  f.resource.cpuUsage=.76;assert.equal((await f.tick()).hardwareAvailable,false);
  f.resource.cpuUsage=.22;assert.equal((await f.tick()).hardwareAvailable,true);
  assert.equal(f.probes,1);
});

test('software capability is explicit and coalesced, and rechecked on export encoder changes',async t=>{
  const f=fixture(t,{platform:'win32'});let probes=0;
  Object.assign(f.resource,{source:'windows-native',cores:4,cpuUsage:.18,thermal:undefined});
  f.health.media.liveEncoderMode=async()=>{probes++;return probes===1?'software':'hardware';};
  await f.health.context();
  const a=await Promise.all([f.tick(),f.health.context()]);
  assert.ok(a.every(c=>c.softwareAvailable&&!c.hardwareAvailable));assert.equal(probes,1);
  f.ingest.writeLatencyMs=190;assert.equal((await f.tick()).writeLatencyMs,190);
  f.health.media.exportEncoder=Promise.resolve({});const b=await f.tick();
  assert.equal(b.softwareAvailable,false);assert.equal(b.hardwareAvailable,true);assert.equal(probes,2);
});

test('a failed hardware probe cannot be interpreted as proof of software support',async t=>{
  const f=fixture(t);f.health.media.liveHardwareAvailable=async()=>false;
  await f.health.context();const ctx=await f.tick();
  assert.equal(ctx.softwareAvailable,false);assert.equal(ctx.hardwareAvailable,false);
});

test('actual Mac telemetry must be measured before probing a warm machine',async t=>{
  const f=fixture(t);await f.health.context();
  Object.assign(f.resource,{source:'macos-native',cores:8,cpuUsage:null,thermal:'fair'});
  assert.equal((await f.tick()).resourceWait,'cpu-observation');assert.equal(f.probes,0);
  f.resource.cpuUsage=.46;assert.equal((await f.tick()).resourceWait,'cpu-busy');assert.equal(f.probes,0);
  f.resource.cpuUsage=.24;assert.equal((await f.tick()).hardwareAvailable,true);assert.equal(f.probes,1);
});

test('the original Douyin writer and durable index flush are measured independently',async t=>{
  const f=fixture(t);f.session.room=0;
  Object.assign(f.room,{webRid:'321',platform:'douyin',recordingProgress:{
    bytes:400,mediaMs:1000,observedAt:f.now,writeLatencyMs:2,inFlightWriteSince:null}});
  f.settings.set('douyin-session:recording',{webRid:'321'});await f.health.context();
  f.room.recordingProgress.bytes+=64;f.room.recordingProgress.mediaMs+=1000;
  f.ingest.writeLatencyMs=204;
  const ctx=await f.health.context();
  assert.equal(ctx.writeLatencyMs,2);assert.equal(ctx.indexWriteLatencyMs,204);
  assert.equal(ctx.ioSettledAt,f.now);
  f.ingest.inFlightWriteSince=f.now-12;
  assert.equal((await f.health.context()).ioSettledAt,undefined);
  f.ingest.inFlightWriteSince=null;
  f.ingest.unreadBytes=300*1024;
  assert.equal((await f.health.context()).ioSettledAt,undefined);
  f.ingest.unreadBytes=0;
  f.room.recordingProgress.inFlightWriteSince=f.now-230;
  assert.equal((await f.health.context()).writeLatencyMs,230);
  assert.equal((await f.health.context()).ioSettledAt,undefined);
});

test('a failed capability check is bounded to one attempt per recording and can recover next time',async t=>{
  const f=fixture(t,{platform:'win32'});let attempts=0;
  Object.assign(f.resource,{source:'windows-native',cores:4,cpuUsage:.19,totalMemoryBytes:7.7*1024**3,availableMemoryBytes:3.1*1024**3});
  f.health.media.liveEncoderMode=async()=>++attempts===1?null:'hardware';
  await f.health.context();await f.tick();await f.tick();assert.equal(attempts,1);
  f.session.id='next';f.source.id='next-source';await f.tick();
  assert.equal((await f.tick()).hardwareAvailable,true);assert.equal(attempts,2);
});

test('a reconnect re-observes the new writer without imposing a second full tail on an older sealed source',async t=>{
  const f=fixture(t);await f.health.context();await f.tick();
  f.source.closed=2;
  const next={...f.source,closed:0,id:'source-2',start:180,duration:5};
  f.sources.push(next);
  assert.equal((await f.tick()).recordingState,'observing');
  const active=await f.tick();
  assert.equal(active.recordingHealthy,true);assert.equal(active.sourceSeconds,185);assert.equal(active.sourceReady,true);
  next.header=JSON.stringify({video:'no audio yet'});
  assert.equal((await f.tick()).sourceReady,false);
});

test('a foreground delay needs separate fresh byte, media and index progress before it can be cleared',async t=>{
  const f=fixture(t);f.session.room=0;f.settings.set('douyin-session:recording',{webRid:'123'});
  Object.assign(f.room,{roomId:'douyin:123',webRid:'123',platform:'douyin',recordingProgress:{
    observedAt:f.now,bytes:1000,mediaMs:1000,writeLatencyMs:1,inFlightWriteSince:null}});
  f.block();await f.health.context();
  const w=f.room.recordingProgress;
  w.bytes+=1024;w.mediaMs+=1000;w.observedAt=f.now+1000;
  const busy=await f.tick();assert.equal(busy.foreground,true);assert.equal(busy.writerAdvancedAt,f.now);
  w.bytes+=300;w.observedAt=f.now+1000;f.source.duration++;
  assert.equal((await f.tick()).writerAdvancedAt,busy.writerAdvancedAt,'new bytes alone do not prove media progress');
  w.mediaMs+=2000;w.observedAt=f.now+1000;
  assert.equal((await f.tick()).writerAdvancedAt,f.now);
  const other=fixture(t);await other.health.context();
  const core=await other.tick();
  assert.equal(core.writerAdvancedAt,undefined,'index-only telemetry must not stand in for a separate writer');
  assert.equal(core.outputAdvancedAt,other.now);
  assert.equal((await other.tick(1000,{progress:false})).outputAdvancedAt,core.outputAdvancedAt);
});

test('original-writer telemetry can confirm a delayed foreground poll without opening a new live grant',async t=>{
  for(const [platform,mode] of [['darwin','hardware'],['win32','software']]){
    const f=fixture(t,{platform});
    Object.assign(f.resource,{source:platform==='darwin'?'macos-native':'windows-native',cores:8,cpuUsage:.1});
    f.health.media.liveEncoderMode=async()=>mode;
    const policy=new LivePreparationPolicy({now:()=>f.now,resources:f.health.resources});
    const w={observedAt:f.now,mediaMs:20000,bytes:90000,writeLatencyMs:.78,inFlightWriteSince:null};
    Object.assign(f.room,{roomId:'douyin:123',webRid:'123',platform:'douyin',recordingProgress:w});
    f.session.room=0;f.settings.set('douyin-session:recording',{webRid:'123'});
    const step=async({index=true,latency=4,loop=20}={})=>{
      w.observedAt=f.now+1000;w.mediaMs+=1000;w.bytes+=500;
      if(index)f.source.duration++;
      f.ingest.writeLatencyMs=latency;f.monitor.max=loop*1e6;
      return policy.evaluate(await f.tick());
    };
    await f.health.context();await step();
    for(let i=0;i<30;i++)await step();
    f.block();await step();
    const delayed=await step({latency:302,loop:252.45});
    assert.equal(delayed.urgent,false);assert.equal(delayed.allowed,false);
    f.block(false);
    assert.equal((await step({index:false})).reason,'event-loop-pressure');
    assert.equal(policy.start('recording'),null);
    assert.equal((await step()).reason,'health-observation');
    for(let i=0;i<29;i++)assert.equal((await step()).allowed,false);
    const next=await step();assert.equal(next.allowed,true);assert.ok(!next.catchUp);
    assert.equal(policy.state('recording').failures,0);
  }
});

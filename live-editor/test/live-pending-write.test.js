import assert from 'node:assert/strict';
import test from 'node:test';
import {LiveRecordingHealth} from '../server/live-recording-health.js';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';

test('an index read and old cursor are not fresh dual-channel confirmation',t=>{
  t.mock.method(performance,'now',()=>10000);
  const ingest={observedAt:10000,unreadBytes:0,lastProgressAt:9990,writeLatencyMs:3,inFlightWriteSince:null};
  const health=new LiveRecordingHealth({ingestor:{healthSnapshot:()=>ingest}});
  const room={roomId:1,platform:'bilibili',recordingProgress:{observedAt:9999,bytes:10000,mediaMs:4000,
    writeLatencyMs:1,inFlightWriteSince:null}};
  const read=()=>health.writer({status:'recording'},room,10000,[{id:'s',duration:4,pos:9500,closed:0}]);
  assert.equal(read().ioProgress,undefined);
  Object.assign(ingest,{committedAt:9900,committedPos:9000});
  assert.equal(read().ioProgress,undefined);
  ingest.committedPos=9500;ingest.inFlightWriteSince=9200;
  ingest.writeStage='full';ingest.writeStageAt=performance.now()-730;
  assert.equal(read().ioProgress.at,9900);
  assert.equal(read().indexWriteStage,'full');assert.ok(read().indexStageMs>=730);
  assert.equal(read().recordingWriteHealthy,false);
  room.recordingProgress.outputOnly=true;
  assert.equal(read().ioProgress,undefined);
});

async function idle(mode='ok'){
  let now=1000000;
  const id='one',ack=()=>now-100;
  const resource={cores:10,source:mode==='win'?'windows-native':'macos-native',thermal:mode==='win'?undefined:'fair',supported:true,
    totalMemoryBytes:16*1024**3,availableMemoryBytes:7*1024**3,cpuUsage:.18,acPower:true,lowPowerMode:false};
  const policy=new LivePreparationPolicy({now:()=>now,resources:async()=>({...resource,sampledAt:now-now%10000})});
  async function tick(mutate=()=>{}){
    now+=1000;
    const context={recordingIdentity:id,writerSource:'file',generation:1,recordingCount:1,recordingState:'healthy',
      hardwareAvailable:true,softwareAvailable:false,sourceSeconds:now/1000,sourceReady:true,recordingHealthy:true,
      recordingWriteHealthy:true,writerAdvancedAt:ack(),writerCheckedAt:now,indexPending:false,ingestLagMs:0,
      writeLatencyMs:1,indexWriteLatencyMs:8,loopDelayMs:22,ioSettledAt:ack(),
      ioProgress:{bytes:now+800,media:now,pos:now,at:ack(),writing:null,indexing:null,
        stamp:now-50,slowAt:0,slowMs:0,commitConfirmed:true}};
    mutate(context);
    return policy.evaluate(context);
  }
  const state=policy.state(id);
  for(let n=0;n<(mode==='unproven'?2:3);n++){
    for(let i=0;i<32;i++)await tick();
    const token=policy.start(id);assert.ok(token);
    for(let i=0;i<8;i++)await tick();
    policy.finish(token,{outcome:'success',completedSeconds:30,pendingSeconds:240});
  }
  for(let i=0;i<(mode==='recent'?2:25);i++)await tick();
  const previous=mode==='debt'?2:0;
  if(previous){
    state.failures=previous;state.feedback.transientFailures=previous;
    state.recovery=false;state.cooldownUntil=now+175000;
  }
  if(mode==='spent')state.trialTried=true;
  const active=mode==='active'?policy.start(id):null;
  if(mode==='active')assert.ok(active);
  const hit=await tick(c=>{
    c.ioSettledAt=undefined;c.recordingWriteHealthy=false;
    c.writeLatencyMs=mode==='index'?479:mode==='severe'?1550:mode==='win'?787:1200;
    c.indexWriteLatencyMs=mode==='index'?513:5;
    if(mode.startsWith('db')){
      Object.assign(c,{writeLatencyMs:1,indexWriteLatencyMs:925,indexWriteStage:'index',indexStageMs:620,
        loopDelayMs:621,ioSettledAt:ack()});
      if(mode==='db-stale')c.ioProgress.stamp-=1600;
      if(mode==='db-replaced')c.ioProgress.commitConfirmed=false;
      if(mode==='db-slow')c.ioProgress.slowAt=now-200;
      if(mode==='db-write')c.writeLatencyMs=550;
      if(mode==='db-mixed')c.loopDelayMs=810;
      if(mode==='db-rename')c.indexWriteStage='rename';
    }else if(mode==='index')c.ioProgress.indexing=now-513;
    else c.ioProgress.writing=now-c.writeLatencyMs;
    if(mode==='combined')c.loopDelayMs=230;
    if(mode==='unknown')delete c.ioProgress;
    if(mode==='completed')c.ioProgress.writing=null;
    if(mode==='outdated')c.ioProgress.at=now-4000;
    if(mode==='backlog')c.indexPending=true;
    if(mode==='soft')c.hardwareAvailable=false;
  });
  assert.ok(hit.urgent&&!hit.allowed);
  assert.equal(state.failures,previous+1);
  if(active)policy.finish(active,{outcome:'interrupted'});
  const debt=state.cooldownUntil;
  const start=now;
  let verified=0;
  for(let i=1;i<=90;i++){
    const d=await tick(c=>{
      if(mode==='late'&&i<=5||mode==='slow'&&i<=3)c.ioSettledAt=undefined;
      if(mode==='unsettled'&&i<8)c.ioProgress.indexing=now-50;
      if(mode==='unwritten'&&i<8)c.ioProgress.bytes=start+800;
      if(mode==='stale-index'&&i<8)c.ioProgress.at=start;
      if(mode==='frozen'&&i<8)c.ioProgress.pos=start;
      if(mode==='no-media'&&i<8)c.ioProgress.media=start;
      if(i===8){
        if(mode==='db-missing')delete c.ioProgress.stamp;
        if(mode==='preview')c.foreground=true;
        if(mode==='busy')resource.cpuUsage=.44;
        if(mode==='edited')c.generation=2;
        if(mode==='switched')c.writerSource='next';
        if(mode==='held')c.ioProgress.long=start;
        if(mode==='sleep')c.writerCheckedAt-=4200;
        if(mode==='hot')resource.thermal='serious';
        if(mode==='repeat')Object.assign(c,{recordingWriteHealthy:false,writeLatencyMs:792});
      }
      if(mode==='gap'&&i>=10&&i<=14)c.ioSettledAt=undefined;
    });
    if(d.verifiedPending){
      assert.ok(d.verifiedIdle);assert.ok(i>=(mode==='slow'?34:31));
      verified++;
    }
    if(i<90)assert.ok(!d.allowed);
  }
  if(verified){
    assert.equal(state.failures,previous);assert.ok(!state.disabled);
    assert.ok(state.cooldownUntil>=start+60000);
    if(previous){assert.ok(state.cooldownUntil>=start+174000);assert.equal(state.recovery,false);}
    else assert.ok(state.cooldownUntil<=debt);
  }
  return verified;
}

test('later published bytes AND index and 30 measured seconds retire only this idle charge',async()=>{
  for(const mode of ['ok','win','slow','index','debt','db'])assert.equal(await idle(mode),1,mode);
});

test('in-flight recovery never spends earlier debt, retries failed trials or looks through sustained recording pressure',async()=>{
  for(const mode of ['active','unproven','recent','spent','unknown','completed','combined','severe','outdated','backlog','soft',
    'db-stale','db-replaced','db-slow','db-write','db-mixed','db-rename','db-missing','late','unwritten','unsettled','stale-index','frozen','no-media','preview','busy','edited','switched','held',
    'sleep','hot','repeat','gap'])assert.equal(await idle(mode),0,mode);
});

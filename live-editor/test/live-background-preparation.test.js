import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../server/store.js';
import {BackgroundPreparation} from '../server/background-preparation.js';
import {MediaScheduler} from '../server/media-scheduler.js';
import {LivePreparationPolicy} from '../server/live-preparation-policy.js';
import {Media} from '../server/media.js';
import {spawn} from 'node:child_process';

const deferred=()=>{let resolve;return {promise:new Promise(r=>{resolve=r;}),resolve:value=>resolve(value)};};
const turn=()=>new Promise(resolve=>setImmediate(resolve));
async function until(check){for(let i=0;i<100;i++){if(check())return;await turn();}throw Error('condition not reached');}
const complete={done:true,preparedSeconds:60,totalSeconds:180,bytes:100};
async function fixture(t,{enabled=true,selected=true}={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'caibao-live-background-')),store=new Store(root);
  const state={now:100000,busy:'recording',calls:[],decisions:{allowed:true,tailSeconds:90},context:{sessionId:'live',recordingIdentity:'run',recordingCount:1,recordingHealthy:true,sourceReady:true,hardwareAvailable:true},finishes:[],started:[],foreground:false};
  const add=(id,status='recording')=>{const session=store.createSession({id,title:id,status});const source=store.addSource(id,path.join(root,id+'.flv'),0,session.created,status==='finished');store.run('UPDATE sources SET duration=180,closed=? WHERE id=?',status==='finished'?2:0,source.id);store.run('UPDATE sessions SET duration=180 WHERE id=?',id);return session;};
  add('live');add('finished','finished');
  if(selected)store.saveEdit('live',{revision:0,ranges:[{start:4,end:10}]});
  const policy={async evaluate(context){state.contexts??=[];state.contexts.push(context);return state.decisions;},start(id){state.started.push(id);return {id};},finish(token,outcome){state.finishes.push({token,...outcome});}};
  const media={hasForegroundWork:()=>state.foreground,async prepareNext(id,options){state.calls.push({id,options});return state.prepare ? state.prepare(id,options) : complete;}};
  const scheduler=new BackgroundPreparation(store,media,{now:()=>state.now,busyReason:()=>state.busy,idleGraceMs:0,pollMs:10,liveOptions:{context:()=>state.context,policy,enabled}});
  t.after(async()=>{await scheduler.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  return {root,store,state,media,policy,scheduler,add};
}

test('live admission only processes its exact recording session and never marks a growing source ready',async t=>{
  const {scheduler,state,store}=await fixture(t);scheduler.enqueue('finished');
  await scheduler.tick();assert.equal(state.calls.length,1);assert.equal(state.calls[0].id,'live');assert.deepEqual(state.calls[0].options.live,{tailSeconds:90});assert.equal(scheduler.status('live').status,'queued');assert.equal(scheduler.status('live').preparedSeconds,60);
  assert.deepEqual(state.started,['run']);assert.equal(state.finishes[0].outcome,'success');
  state.prepare=async()=>({...complete,preparedSeconds:120,totalSeconds:240,done:false});store.run("UPDATE sessions SET duration=240 WHERE id='live'");
  await scheduler.tick();assert.equal(scheduler.status('live').preparedSeconds,120);assert.equal(scheduler.status('live').totalSeconds,240);
  assert.equal(scheduler.status('finished').preparedSeconds,0);
});

test('live option is opt-in and preserves legacy recording gate, persisted enable state and pause',async t=>{
  const {scheduler,state,store}=await fixture(t,{enabled:false});await scheduler.tick();assert.equal(state.calls.length,0);assert.equal(scheduler.snapshot().liveEnabled,false);
  await scheduler.setLiveEnabled(true);assert.equal(store.setting('livePreparationEnabled'),true);await scheduler.pause('live');await scheduler.tick();assert.equal(state.calls.length,0);
  scheduler.resume('live');await scheduler.tick();assert.equal(state.calls.length,1);
  await assert.rejects(scheduler.setLiveEnabled('yes'),/布尔值/);
});

test('pause, disable, cancellation and shutdown discard pending blocks even between active tasks',async t=>{
  const {scheduler,media}=await fixture(t),discarded=[];
  media.discardPendingPreparation=async id=>discarded.push(id??'all');
  await scheduler.pause('live');await scheduler.setLiveEnabled(false);await scheduler.setEnabled(false);
  await scheduler.cancelSession('live');await scheduler.close();
  assert.deepEqual(discarded,['live','all','all','live','all']);
});

test('budget denial does not kill the current block and prevents another one',async t=>{
  const {scheduler,state}=await fixture(t);const block=deferred();let signal;
  state.prepare=async(_id,options)=>{signal=options.signal;await block.promise;state.now+=19000;return {...complete,done:false};};
  const work=scheduler.tick();await until(()=>signal);state.decisions={allowed:false,urgent:false,reason:'budget',budgetMs:18000,usedMs:19000};
  const other=scheduler.tick();await turn();assert.equal(signal.aborted,false);assert.equal(scheduler.status('live').status,'preparing');
  block.resolve();await Promise.all([work,other]);await scheduler.tick();assert.equal(state.calls.length,1);assert.equal(scheduler.status('live').reason,'budget');assert.equal(state.finishes[0].elapsedMs,19000);
});

test('unsafe recording signal cancels and waits for the child to stop before releasing the slot',async t=>{
  const {scheduler,state}=await fixture(t);const block=deferred();let signal,finished=false;
  state.prepare=async(_id,options)=>{signal=options.signal;await block.promise;finished=true;return complete;};
  const work=scheduler.tick();await until(()=>signal);state.decisions={allowed:false,urgent:true,reason:'recording-health'};
  let settled=false;const stop=scheduler.tick().then(()=>{settled=true;});await until(()=>signal.aborted);assert.equal(settled,false);assert.equal(finished,false);
  block.resolve();await Promise.all([work,stop]);assert.equal(finished,true);assert.equal(state.finishes[0].outcome,'interrupted');assert.equal(scheduler.status('live').reason,'recording-health');
});

test('context failure, multiple recordings and foreign session identity fail closed',async t=>{
  const {scheduler,state}=await fixture(t);
  for(const patch of [{recordingCount:2},{recordingCount:1,sessionId:'finished'},{recordingCount:1,sessionId:'missing'}]){state.context={...state.context,...patch};await scheduler.tick();}
  assert.equal(state.calls.length,0);scheduler.liveContext=async()=>{throw Error('resource check failed');};await scheduler.tick();assert.equal(state.calls.length,0);assert.equal(scheduler.lastError,'resource check failed');
});

test('closed service never starts work when delayed resource checks settle',async t=>{
  const {scheduler,state,policy}=await fixture(t);const check=deferred();policy.evaluate=()=>check.promise;
  const running=scheduler.tick();await turn();await scheduler.close();check.resolve({allowed:true});await running;assert.equal(state.calls.length,0);assert.equal(state.started.length,0);
});

test('recording completion hands the tail to the existing idle path without live options',async t=>{
  const {scheduler,state,store}=await fixture(t);state.prepare=async()=>({...complete,done:false,waiting:true,reason:'source'});
  await scheduler.tick();assert.equal(scheduler.status('live').status,'waiting');assert.notEqual(scheduler.status('live').status,'ready');
  store.run("UPDATE sessions SET status='finished' WHERE id='live'");store.run("UPDATE sources SET closed=2 WHERE session='live'");state.busy='';state.now+=10;state.prepare=null;
  await scheduler.tick();assert.equal(state.calls.length,2);assert.equal(state.calls[1].options.live,undefined);assert.equal(scheduler.status('live').status,'ready');
});

test('tail waits retain a media-time boundary and keep health checks running without probing every second',async t=>{
  const {scheduler,state,store}=await fixture(t);
  state.prepare=async()=>({...complete,done:false,waiting:'tail',nextEligibleAt:240,retryAfterMs:30000});
  await scheduler.tick();assert.equal(store.get("SELECT next_retry,live_next_source_seconds FROM preparation_jobs WHERE session='live'").next_retry,state.now+30000);
  for(let i=0;i<120;i++){state.now+=1000;await scheduler.tick();}
  assert.equal(state.calls.length,1);assert.equal(state.contexts.length,121,'health evaluation remains on every tick');
  state.decisions={allowed:false,urgent:true,reason:'recording-unhealthy'};await scheduler.tick();assert.equal(scheduler.status('live').reason,'recording-unhealthy');assert.equal(state.calls.length,1);
  state.decisions={allowed:true,tailSeconds:90};store.run("UPDATE sessions SET duration=239 WHERE id='live'");await scheduler.tick();assert.equal(state.calls.length,1);
  store.run("UPDATE sessions SET duration=240 WHERE id='live'");await scheduler.tick();assert.equal(state.calls.length,2);
});

test('metadata waits use bounded retry time without waiting for future media, and idle finish skips live backoff',async t=>{
  const {scheduler,state,store}=await fixture(t);
  state.prepare=async()=>({...complete,done:false,waiting:'metadata',nextEligibleAt:99999,retryAfterMs:5000});
  await scheduler.tick();assert.equal(store.get("SELECT live_next_source_seconds FROM preparation_jobs WHERE session='live'").live_next_source_seconds,0);
  for(let i=0;i<4;i++){state.now+=1000;await scheduler.tick();}assert.equal(state.calls.length,1);
  state.now+=1000;await scheduler.tick();assert.equal(state.calls.length,2);
  store.run("UPDATE sessions SET status='finished' WHERE id='live'");store.run("UPDATE sources SET closed=2 WHERE session='live'");state.busy='';state.prepare=null;
  await scheduler.tick();assert.equal(state.calls.length,3);assert.equal(state.calls.at(-1).options.live,undefined);
  assert.equal(store.get("SELECT live_next_source_seconds FROM preparation_jobs WHERE session='live'").live_next_source_seconds,null);
});

test('live waiting deadlines survive restart and pre-existing preparation tables migrate without losing jobs',async t=>{
  const {scheduler,state,store,media,policy}=await fixture(t);
  state.prepare=async()=>({...complete,done:false,waiting:'tail',nextEligibleAt:240,retryAfterMs:30000});await scheduler.tick();await scheduler.close();
  const options={now:()=>state.now,busyReason:()=>state.busy,idleGraceMs:0,liveOptions:{context:()=>state.context,policy}};
  const next=new BackgroundPreparation(store,media,options);
  try{state.now+=60000;await next.tick();assert.equal(state.calls.length,1);assert.equal(next.status('live').preparedSeconds,60);}finally{await next.close();}
  store.db.exec('ALTER TABLE preparation_jobs DROP COLUMN live_next_source_seconds');
  const migrated=new BackgroundPreparation(store,media,options);
  try{assert.equal(migrated.status('live').preparedSeconds,60);assert.ok(store.all('PRAGMA table_info(preparation_jobs)').some(column=>column.name==='live_next_source_seconds'));}finally{await migrated.close();}
});

test('live render failure waits and reports policy failure while finished retry remains recoverable',async t=>{
  const {scheduler,state}=await fixture(t);state.prepare=async()=>{throw Error('encoder stopped');};await scheduler.tick();assert.equal(scheduler.status('live').status,'waiting');assert.equal(state.finishes[0].outcome,'failure');
  await scheduler.tick();assert.equal(state.calls.length,1);state.now+=60000;state.prepare=null;await scheduler.tick();assert.equal(state.calls.length,2);
});

test('a finished recording retries live processing errors through idle without inheriting the live cooldown',async t=>{
  const {scheduler,state,store}=await fixture(t);state.prepare=async()=>{throw Error('live encoder busy');};await scheduler.tick();
  store.run("UPDATE sessions SET status='finished' WHERE id='live'");store.run("UPDATE sources SET closed=2 WHERE session='live'");state.busy='';state.prepare=null;
  await scheduler.tick();assert.equal(state.calls.length,2);assert.equal(state.calls.at(-1).options.live,undefined);assert.equal(scheduler.status('live').status,'ready');
});

test('disabling and closing live preparation await cancellation and do not accept late progress',async t=>{
  const {scheduler,state}=await fixture(t);const block=deferred();let options;
  state.prepare=async(_id,input)=>{options=input;await block.promise;input.onProgress(complete);return complete;};
  const work=scheduler.tick();await until(()=>options);let disabled=false;const closing=scheduler.setLiveEnabled(false).then(()=>{disabled=true;});await turn();assert.equal(options.signal.aborted,true);assert.equal(disabled,false);
  block.resolve();await Promise.all([work,closing]);assert.equal(scheduler.status('live').preparedSeconds,0);assert.equal(state.finishes[0].outcome,'interrupted');
});

test('concurrent live ticks only start one policy token and one media task',async t=>{
  const {scheduler,state}=await fixture(t);const block=deferred();state.prepare=()=>block.promise;
  const ticks=Array.from({length:20},()=>scheduler.tick());await until(()=>state.calls.length===1);assert.equal(state.started.length,1);block.resolve(complete);await Promise.all(ticks);assert.equal(state.calls.length,1);
});

test('real policy work budget and fault cooldown retain checkpoints then finish via idle',async t=>{
  const {scheduler,state,store}=await fixture(t);
  const resource=()=>({supported:true,sampledAt:state.now,acPower:true,lowPowerMode:false,thermal:'nominal',totalMemoryBytes:16*1024**3,availableMemoryBytes:8*1024**3,cpuUsage:.2});
  scheduler.livePolicy=new LivePreparationPolicy({now:()=>state.now,resources:resource,healthyMs:0});
  state.prepare=async()=>{state.now+=14000;return {...complete,done:false};};
  await scheduler.tick();assert.equal(state.calls.length,1);await scheduler.tick();assert.equal(state.calls.length,1);assert.equal(scheduler.status('live').reason,'work-budget');
  state.now+=34000;await scheduler.tick();assert.equal(state.calls.length,2);
  state.context.recordingHealthy=false;await scheduler.tick();assert.equal(scheduler.status('live').reason,'recording-unhealthy');
  state.context.recordingHealthy=true;state.now+=1000;await scheduler.tick();assert.equal(scheduler.status('live').reason,'recovery-cooldown');
  store.run("UPDATE sessions SET status='finished' WHERE id='live'");store.run("UPDATE sources SET closed=2 WHERE session='live'");state.busy='';state.prepare=null;
  await scheduler.tick();assert.equal(state.calls.length,3);assert.equal(state.calls.at(-1).options.live,undefined);assert.equal(scheduler.status('live').status,'ready');
});

test('recording scheduler only admits one explicit live worker and gives preview and export priority',async()=>{
  let recording=true;const scheduler=new MediaScheduler({recording:()=>recording}),block=deferred(),order=[];
  const first=scheduler.run('live-background',null,async()=>{order.push('live1');await block.promise;});await turn();
  const second=scheduler.run('live-background',null,()=>order.push('live2'));
  const normal=scheduler.run('background',null,()=>order.push('ordinary'));
  const foreground=scheduler.run('foreground',null,()=>order.push('export'));
  const preview=scheduler.run('interactive',null,()=>order.push('preview'));
  await preview;assert.deepEqual(order,['live1','preview']);block.resolve();await Promise.all([first,second,foreground]);assert.deepEqual(order,['live1','preview','export','live2']);
  recording=false;scheduler.drain();await normal;scheduler.close();
});

test('live scheduler waits behind active interactive work and supports cancelled encoder probes',async()=>{
  const scheduler=new MediaScheduler({recording:()=>true}),block=deferred(),order=[];
  const preview=scheduler.run('interactive',null,async()=>{order.push('preview');await block.promise;});const controller=new AbortController();
  const cancelled=scheduler.run('live-background',controller.signal,()=>assert.fail('cancelled probe started'));const rejected=assert.rejects(cancelled,{name:'AbortError'});controller.abort();
  const probe=scheduler.run('live-background',null,()=>order.push('probe'));await turn();assert.deepEqual(order,['preview']);block.resolve();await Promise.all([preview,probe,rejected]);assert.deepEqual(order,['preview','probe']);scheduler.close();
});

test('Media live preparation routes encoder validation, source probe and render into the live lane',async()=>{
  const media=new Media({root:'/private/tmp/caibao-live-media-routing'}),calls=[];media.isRecording=()=>true;
  media.processInternal=async args=>{calls.push({stage:args.includes('lavfi')?'encoder':'render',kind:[...media.scheduler.active][0].kind});};
  media.probeInternal=async()=>{calls.push({stage:'probe',kind:[...media.scheduler.active][0].kind});return {width:1920,height:1080};};
  media.renderer.prepareNext=async(_id,{signal})=>{
    const encoder=await media.renderer.encoder({background:true,signal});assert.equal(encoder.hardware,true);
    await media.probe('private-fixture.flv',{background:true,signal});
    await media.process(['render'],{background:true,signal});return {done:false,waiting:'tail'};
  };
  try{
    const result=await media.prepareNext('live',{live:{tailSeconds:90}});assert.equal(result.waiting,'tail');
    assert.deepEqual(calls,[{stage:'encoder',kind:'live-background'},{stage:'probe',kind:'live-background'},{stage:'render',kind:'live-background'}]);
    assert.equal(media.scheduler.active.size,0);assert.equal(media.scheduler.queue.length,0);
  }finally{media.close();}
});

test('Media ordinary preparation remains queued during recording and aborts without starting a process',async()=>{
  const media=new Media({root:'/private/tmp/caibao-live-media-ordinary'}),controller=new AbortController();media.isRecording=()=>true;
  media.processInternal=async()=>assert.fail('ordinary background process started during recording');
  media.renderer.prepareNext=async(_id,{signal})=>{await media.process(['render'],{background:true,signal});return {done:true};};
  try{
    const pending=media.prepareNext('ordinary',{signal:controller.signal});await turn();assert.equal(media.scheduler.queue[0]?.kind,'background');assert.equal(media.scheduler.active.size,0);
    controller.abort();await assert.rejects(pending,{name:'AbortError'});assert.equal(media.scheduler.queue.length,0);assert.equal(media.preparationCalls.size,0);
  }finally{media.close();}
});

test('Media shutdown cancels a live encoder probe and awaits child cleanup before hardware detection settles',async()=>{
  const media=new Media({root:'/private/tmp/caibao-live-media-shutdown'});media.isRecording=()=>true;
  media.spawnTracked=()=>spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['pipe','ignore','pipe','pipe']});
  try{
    const pending=media.liveHardwareAvailable();await until(()=>media.children.size===1);assert.equal([...media.scheduler.active][0].kind,'live-background');
    media.close();assert.equal(await pending,false);assert.equal(media.children.size,0);assert.equal(media.backgroundChildren.size,0);assert.equal(media.scheduler.active.size,0);
  }finally{media.close();}
});

test('enabling live preparation with an empty selection stays idle, and selected live work receives only saved ranges',async t=>{
  const {scheduler,state,store}=await fixture(t,{selected:false});
  await scheduler.tick();await scheduler.tick();
  assert.deepEqual(state.calls,[]);assert.deepEqual(state.started,[]);assert.equal(state.contexts,undefined);
  assert.equal(scheduler.status('live').reason,'selection');
  store.saveEdit('live',{revision:0,ranges:[{start:10,end:16},{start:120,end:140,selected:false}]});
  await scheduler.selectionChanged('live');await scheduler.tick();
  assert.deepEqual(state.calls[0].options.ranges,[{start:10,end:16}]);
  await scheduler.setScope('live','full');await scheduler.tick();
  assert.equal(state.calls[1].options.ranges,undefined);
});

test('only an authorized live export can use an empty selection, and stop never queues a full second pass',async t=>{
  const {media,scheduler,state}=await fixture(t,{selected:false});
  let requested=true;
  media.automaticLiveTargets=()=>requested?['live']:[];
  await scheduler.tick();
  assert.equal(scheduler.status('live').scope,'full');
  assert.equal(state.calls.length,1);assert.equal(state.calls[0].options.ranges,undefined);
  assert.equal(scheduler.prioritizeAutomaticExport('live'),false);
  requested=false;await scheduler.tick();
  assert.equal(scheduler.status('live').scope,'selection');
  assert.equal(scheduler.status('live').reason,'selection');
  assert.equal(state.calls.length,1);
});
test('live auto publication respects checked ranges, an explicit scope change and either off switch',async t=>{
  const selected=await fixture(t);selected.media.automaticLiveTargets=()=>['live'];
  await selected.scheduler.tick();
  assert.deepEqual(selected.state.calls[0].options.ranges,[{start:4,end:10}]);
  const f=await fixture(t,{selected:false,enabled:false});f.media.automaticLiveTargets=()=>['live'];
  await f.scheduler.tick();assert.equal(f.state.calls.length,0);
  await f.scheduler.setEnabled(false);await f.scheduler.setLiveEnabled(true);await f.scheduler.tick();
  assert.equal(f.state.calls.length,0);
  await f.scheduler.setEnabled(true);await f.scheduler.tick();assert.equal(f.state.calls.length,1);
  await f.scheduler.setScope('live','selection');await f.scheduler.tick();
  assert.equal(f.state.calls.length,1);assert.equal(f.scheduler.status('live').reason,'selection');
});

test('a resource pause can resume automatic recording scope but a new saved selection takes precedence',async t=>{
  const {scheduler,state,store,media}=await fixture(t,{selected:false});
  media.automaticLiveTargets=()=>['live'];
  await scheduler.tick();assert.equal(scheduler.status('live').scope,'full');
  await scheduler.setLiveEnabled(false);await scheduler.tick();
  assert.equal(scheduler.status('live').scope,'selection');
  await scheduler.setLiveEnabled(true);await scheduler.tick();
  assert.equal(scheduler.status('live').scope,'full');
  store.saveEdit('live',{revision:0,ranges:[{start:22,end:41}]});
  await scheduler.selectionChanged('live');await scheduler.tick();
  assert.deepEqual(state.calls.at(-1).options.ranges,[{start:22,end:41}]);
});

test('temporary full preparation also supports manual exports by explicit opt-in without changing prior choices',async t=>{
  const {scheduler,state,store}=await fixture(t,{selected:false});
  assert.equal(scheduler.snapshot().liveFullWhenEmpty,false);
  await scheduler.tick();assert.equal(state.calls.length,0);
  await scheduler.setLiveFullWhenEmpty(true);
  await scheduler.tick();assert.equal(state.calls.length,1);assert.equal(state.calls[0].options.ranges,undefined);
  assert.equal(store.setting('liveFullWhenEmpty'),true);
  assert.equal(scheduler.row('live').live_auto,1);
  assert.equal(scheduler.row('finished')?.live_auto??0,0);
  await scheduler.setLiveFullWhenEmpty(false);
  assert.equal(scheduler.status('live').reason,'selection');
  await scheduler.setLiveFullWhenEmpty(true);await scheduler.setScope('live','selection');
  await scheduler.tick();assert.equal(state.calls.length,1);
  assert.equal(scheduler.row('live').live_auto,-1);
  await scheduler.setScope('live','full');await scheduler.setLiveFullWhenEmpty(false);
  assert.equal(scheduler.status('live').scope,'full');
  await assert.rejects(scheduler.setLiveFullWhenEmpty('yes'),/布尔值/);
});

test('manual live opt-in honors new ranges, a pause and holds at stop without native resource samples',async t=>{
  const f=await fixture(t,{selected:false});
  await f.scheduler.setLiveFullWhenEmpty(true);await f.scheduler.tick();
  f.store.saveEdit('live',{revision:0,ranges:[{start:65,end:70}]});
  await f.scheduler.selectionChanged('live');await f.scheduler.tick();
  assert.deepEqual(f.state.calls.at(-1).options.ranges,[{start:65,end:70}]);
  const {scheduler,state,store}=await fixture(t,{selected:false});
  await scheduler.pause('live');await scheduler.setLiveFullWhenEmpty(true);await scheduler.tick();
  assert.equal(state.calls.length,0);assert.equal(scheduler.status('live').status,'paused');
  scheduler.resume('live');await scheduler.tick();assert.equal(state.calls.length,1);
  store.run("UPDATE sessions SET status='finished' WHERE id='live'");
  store.run("UPDATE sources SET closed=2 WHERE session='live'");state.busy='';
  await scheduler.tick();assert.equal(state.calls.length,1);
  assert.equal(scheduler.status('live').reason,'resources-unavailable');assert.equal(scheduler.row('live').live_auto,2);
  assert.equal(scheduler.status('live').preparedSeconds,60);
  await scheduler.setLiveFullWhenEmpty(false);
  assert.equal(scheduler.status('live').reason,'selection');assert.equal(scheduler.row('live').live_auto,0);
});

test('a temporary full opt-in yields during disable but authorized automatic publication keeps its own scope',async t=>{
  const {scheduler,state,media}=await fixture(t,{selected:false});
  const gate=deferred();let signal;
  state.prepare=async(_id,options)=>{signal=options.signal;await gate.promise;return complete;};
  await scheduler.setLiveFullWhenEmpty(true);
  const running=scheduler.tick();await until(()=>signal);
  const disabling=scheduler.setLiveFullWhenEmpty(false);
  await until(()=>signal.aborted);gate.resolve();await Promise.all([running,disabling]);
  assert.equal(scheduler.status('live').reason,'selection');assert.equal(scheduler.status('live').preparedSeconds,0);
  media.automaticLiveTargets=()=>['live'];
  await scheduler.setLiveFullWhenEmpty(true);await scheduler.setLiveFullWhenEmpty(false);
  assert.equal(scheduler.status('live').scope,'full');
});

test('the scheduler carries the CPU pace through one admitted block and immediately yields to interactive work',async t=>{
  const {scheduler,state}=await fixture(t);
  const resources=()=>({supported:true,sampledAt:state.now,acPower:true,lowPowerMode:false,source:'windows-native',cores:4,
    totalMemoryBytes:8*1024**3,availableMemoryBytes:4*1024**3,cpuUsage:.14});
  scheduler.livePolicy=new LivePreparationPolicy({resources,now:()=>state.now,healthyMs:0});
  Object.assign(state.context,{hardwareAvailable:false,softwareAvailable:true,recordingWriteHealthy:true,loopDelayMs:20,ingestLagMs:0,writeLatencyMs:5,indexWriteLatencyMs:2});
  const gate=deferred();let signal;
  state.prepare=async(_id,options)=>{signal=options.signal;await gate.promise;return complete;};
  const task=scheduler.tick();await until(()=>signal);
  assert.equal(scheduler.snapshot().live.mode,'software');
  assert.deepEqual(state.calls[0].options.live,{tailSeconds:90,pace:{mode:'software',readRate:1,maxPixels:1280*720}});
  state.foreground=true;const stop=scheduler.tick();await until(()=>signal.aborted);
  gate.resolve();await Promise.all([task,stop]);assert.equal(scheduler.status('live').preparedSeconds,0);
  assert.equal(scheduler.snapshot().live.mode,undefined);
  assert.equal(scheduler.livePolicy.state('run').failures,0);
});

test('a real software probe uses the recording lane and rejects missing or untested encoders',async()=>{
  const media=new Media({root:'/private/tmp/caibao-live-cpu-probe'},{exportAcceleration:'software'});
  media.isRecording=()=>true;
  let trial=0;
  media.processInternal=async args=>{
    trial++;assert.equal([...media.scheduler.active][0].kind,'live-background');
    assert.ok(args.includes('libx264')&&args.includes('-readrate'));
    assert.equal(args[args.indexOf('-threads')+1],'1');
    if(trial>1)throw Error('encoder unavailable');
  };
  try{
    assert.equal(await media.liveHardwareAvailable(),false);assert.equal(trial,0);
    assert.equal(await media.liveEncoderMode(),'software');assert.equal(trial,1);
    assert.equal(await media.liveEncoderMode(),null);assert.equal(trial,2);
    media.exportEncoder=Promise.resolve({id:'unknown',hardware:false});
    assert.equal(await media.liveEncoderMode(),null);assert.equal(trial,2);
    media.exportEncoder=Promise.resolve({id:'h264_qsv',hardware:true,maxSessions:1});
    assert.equal(await media.liveEncoderMode(),'hardware');assert.equal(trial,2);
  }finally{media.close();}
});

test('a single lagging metadata sample does not reset the previously verified duration or byte count',async t=>{
  const {scheduler,state}=await fixture(t);
  await scheduler.tick();
  state.prepare=async()=>({done:false,waiting:'metadata',bytes:0,preparedSeconds:0,totalSeconds:0});
  await scheduler.tick();const waiting=scheduler.status('live');
  assert.equal(waiting.reason,'metadata');assert.equal(waiting.preparedSeconds,60);assert.equal(waiting.bytes,100);
  assert.equal(waiting.totalSeconds,180);
});

test('one recording summary is logged before idle handoff, without chat or paths',async t=>{
  const {scheduler,state,store}=await fixture(t,{selected:false});
  const log=[];store.diagnostics={record:(_event,message)=>log.push(message)};
  state.decisions.pace={mode:'software',readRate:1,maxPixels:1280*720};
  await scheduler.setLiveFullWhenEmpty(true);await scheduler.tick();
  store.run("UPDATE sessions SET status='finishing' WHERE id='live'");state.busy='indexing';
  await scheduler.tick();await scheduler.tick();
  const summaries=log.filter(value=>value.includes('录制时预处理结束'));
  assert.equal(summaries.length,1);
  assert.match(summaries[0],/整场，软件限速，已提前处理 60 秒，录像时长 180 秒/);
  assert.ok(!summaries[0].includes(store.root));
  assert.equal(scheduler.status('live').reason,'indexing');
  assert.equal(scheduler.row('live').live_auto,2);assert.equal(state.calls.length,1);
});

test('an empty recording scope is explicit in diagnostics and never starts a worker',async t=>{
  const {scheduler,store,state}=await fixture(t,{selected:false});const log=[];
  store.diagnostics={record:(_event,message)=>log.push(message)};
  await scheduler.tick();store.run("UPDATE sessions SET status='finished' WHERE id='live'");state.busy='';
  await scheduler.tick();
  assert.equal(state.calls.length,0);assert.equal(log.length,1);
  assert.match(log[0],/未启动，已提前处理 0 秒.*未选择片段/);
});

test('a new preview between the load check and the actual start keeps the grant unused',async t=>{
  const {scheduler,media,state}=await fixture(t);
  let preview=false;
  media.hasForegroundWork=({includeInteractive})=>preview&&includeInteractive;
  scheduler.reconcileExports=async()=>{preview=true;};
  await scheduler.tick();assert.equal(state.calls.length,0);assert.equal(state.started.length,0);
  assert.equal(scheduler.snapshot().live.reason,'foreground');
});

test('a measured hardware grant keeps its half-minute grid even without input pacing',async t=>{
  const {scheduler,state}=await fixture(t);state.decisions.blockSeconds=30;
  await scheduler.tick();assert.deepEqual(state.calls[0].options.live,{tailSeconds:90,blockSeconds:30});
});

async function stoppingUnit(t,frames=94) {
  const f=await fixture(t,{selected:false}),finish=deferred(),started=deferred();
  const {state,store,scheduler}=f;
  await scheduler.setLiveFullWhenEmpty(true);
  state.prepare=async(_id,{signal,onLiveFrames})=>{
    state.now+=8500;onLiveFrames(frames,100);started.resolve(signal);
    await finish.promise;return {...complete,preparedSeconds:30,done:false};
  };
  const running=scheduler.tick(),signal=await started.promise;
  store.run("UPDATE sessions SET status='finishing' WHERE id='live'");state.busy='indexing';
  t.after(()=>finish.resolve());
  return {...f,running,signal,finish};
}

test('a natural stop finishes one nearly complete live block and waits for sealed source before idle completion',async t=>{
  const {scheduler,state,signal,finish,running}=await stoppingUnit(t);
  const stop=scheduler.tick();
  await turn();
  assert.equal(signal.aborted,false);assert.ok(scheduler.active.finishTimer);
  finish.resolve();await Promise.all([stop,running]);
  assert.equal(scheduler.status('live').preparedSeconds,30);assert.equal(state.finishes[0].outcome,'success');
  await scheduler.tick();
  assert.equal(state.calls.length,1);assert.equal(scheduler.status('live').reason,'indexing');
  assert.equal(scheduler.status('live').preparedSeconds,30);assert.equal(scheduler.active,null);
});

test('no grace for an early or stale frame, another recording, interactive work or a lost deadline',async t=>{
  for(const reason of ['early','stale','another','preview','deadline','disable']){
    const f=await stoppingUnit(t,reason==='early'?30:94);
    const {scheduler,state,signal,finish,running}=f;
    if(reason==='stale')state.now+=1500;
    if(reason==='another')f.add('other');
    if(reason==='preview')state.foreground=true;
    const stop=scheduler.tick();await turn();
    let other;
    if(['deadline','disable'].includes(reason)){
      assert.equal(signal.aborted,false);
      state.now+=2100;
      other=reason==='disable'?scheduler.setLiveEnabled(false):scheduler.tick();
    }
    await until(()=>signal.aborted);
    finish.resolve();await Promise.all([stop,running,other]);
    assert.equal(state.calls.length,1);assert.equal(state.finishes[0].outcome,'interrupted');
    assert.equal(scheduler.status('live').preparedSeconds,0);
  }
});

test('only a matching final export may adopt a near-complete live unit',async t=>{
  const {scheduler,media,store,state,signal,finish,running}=await stoppingUnit(t);
  store.run("UPDATE sessions SET status='finished' WHERE id='live'");
  store.run("UPDATE sources SET closed=2 WHERE session='live'");
  media.renderer={matchesPreparation:async jobs=>jobs[0].id==='same'};
  state.busy='export';state.foreground=true;
  const handle=await scheduler.yieldForExport('live',[{id:'same'}]);
  assert.ok(handle);
  const tick=scheduler.tick();await turn();assert.equal(signal.aborted,false);
  finish.resolve();await Promise.all([tick,running,handle.done]);await handle.release('same');
  assert.equal(state.calls.length,1);assert.equal(state.finishes[0].outcome,'success');
});

test('a still-early manually scoped recording also yields if stop goes directly to finished',async t=>{
  const {scheduler,state,store}=await fixture(t);
  const finish=deferred(),started=deferred();
  state.prepare=async(_id,options)=>{
    options.onLiveFrames(4,100);started.resolve(options.signal);
    await finish.promise;return complete;
  };
  const run=scheduler.tick();const signal=await started.promise;
  state.busy='';store.run("UPDATE sessions SET status='finished' WHERE id='live'");
  store.run("UPDATE sources SET closed=2 WHERE session='live'");
  const stop=scheduler.tick();await turn();const cancelled=signal.aborted;
  finish.resolve();await Promise.all([run,stop]);assert.equal(cancelled,true);
  assert.equal(scheduler.status('live').preparedSeconds,0);
});

test('catch-up reports only published encoding work for the current selection, never cache-only hits',async t=>{
  const {scheduler,state,store}=await fixture(t,{selected:false}),log=[],ready=deferred(),end=deferred();
  store.diagnostics={record:(_event,message)=>log.push(message)};
  state.decisions={allowed:true,catchUp:true,blockSeconds:30,budgetMs:22000,
    pace:{mode:'hardware',readRate:6,maxPixels:1920*1080}};
  const checkpoint={...complete,done:false,pendingSeconds:60,completedSeconds:30};
  state.prepare=async()=>{ready.resolve();await end.promise;return {...checkpoint,performance:{stages:{render:{count:1}}}};};
  await scheduler.setLiveFullWhenEmpty(true);
  const work=scheduler.tick();await ready.promise;
  const snapshot=scheduler.snapshot().live;end.resolve();await work;
  assert.equal(snapshot.catchUp,true);
  assert.equal(state.contexts.at(-1).generation,scheduler.row('live').generation);
  assert.equal(state.calls[0].options.live.catchUp,true);
  assert.equal(state.finishes[0].completedSeconds,30);assert.equal(state.finishes[0].pendingSeconds,60);
  state.prepare=async()=>({...checkpoint,performance:{stages:{probe:{count:1}}}});
  await scheduler.tick();assert.equal(state.finishes.at(-1).completedSeconds,undefined);
  store.run("UPDATE sessions SET status='finishing' WHERE id='live'");state.busy='indexing';
  await scheduler.tick();assert.ok(log.some(row=>row.includes('取样时待处理最多 60 秒，加速任务累计处理 30 秒')));
});

test('a new room, reconnect or edit between resource sample and launch voids even a faster grant',async t=>{
  for(const change of ['room','reconnect','edit','error']){
    const {scheduler,state,store,add}=await fixture(t);
    state.context.writerSource=store.sources('live')[0].id;
    state.decisions.catchUp=true;
    scheduler.reconcileExports=async()=>{
      if(change==='room')add('new-room');
      if(change==='reconnect')store.run("UPDATE sources SET closed=1 WHERE session='live'");
      if(change==='edit')store.run("UPDATE preparation_jobs SET generation=generation+1 WHERE session='live'");
      if(change==='error')store.run("UPDATE sources SET error='broken' WHERE session='live'");
    };
    await scheduler.tick();
    assert.equal(state.started.length,0,change);assert.equal(state.calls.length,0);
  }
});

test('a stale writer poll finishing late cannot supersede a newer foreground observation',async t=>{
  const {scheduler,state}=await fixture(t),late=deferred();let polls=0;
  scheduler.liveContext=()=>++polls===1?late.promise:{...state.context,foreground:true};
  scheduler.livePolicy.evaluate=async context=>({allowed:!context.foreground,reason:'foreground'});
  const old=scheduler.tick();await until(()=>polls===1);await scheduler.tick();
  late.resolve(state.context);await old;
  assert.equal(state.started.length,0);assert.equal(scheduler.snapshot().live.reason,'foreground');
});

test('render time overlaps a tail deadline but cannot unlock a block before the media watermark',async t=>{
  const {scheduler,state,store}=await fixture(t);
  state.prepare=async()=>{
    state.now+=8000;
    return {...complete,done:false,waiting:'tail',nextEligibleAt:210,retryAfterMs:30000};
  };
  const start=state.now;await scheduler.tick();
  assert.equal(scheduler.row('live').next_retry,start+30000);
  state.now=start+30000;await scheduler.tick();assert.equal(state.calls.length,1);
  store.run("UPDATE sessions SET duration=210 WHERE id='live'");
  await scheduler.tick();assert.equal(state.calls.length,2);
});

test('live disk pressure keeps earlier progress and never credits an unfinished faster unit',async t=>{
  for(const capacity of [true,false]){
    const {scheduler,state}=await fixture(t);
    await scheduler.tick();assert.equal(scheduler.status('live').preparedSeconds,60);
    state.decisions.catchUp=true;
    state.prepare=async()=>{throw Object.assign(Error('space limited'),{code:'PREP_SPACE',capacity});};
    await scheduler.tick();const status=scheduler.status('live');
    assert.equal(status.preparedSeconds,60);assert.equal(status.bytes,100);
    assert.equal(status.reason,capacity?'capacity':'space');assert.equal(state.finishes.at(-1).outcome,'failure');
    assert.equal(state.finishes.at(-1).completedSeconds,undefined);
    state.now+=29999;await scheduler.tick();assert.equal(state.calls.length,2);
    state.now+=1000;await scheduler.tick();assert.equal(state.calls.length,capacity?2:3);
  }
});

test('a paced software stop counts recent frame speed, excludes decoder startup and keeps the two-second limit',async t=>{
  for(const reason of ['steady','slowing','stale','burst','reset','foreground']){
    const {scheduler,state,store,policy}=await fixture(t,{selected:false});
    state.decisions={allowed:true,tailSeconds:90,blockSeconds:12,catchUp:true,
      pace:{mode:'software',readRate:1.25,maxPixels:1280*720}};
    policy.start=()=>({blockSeconds:12});
    await scheduler.setLiveFullWhenEmpty(true);
    const started=deferred(),finish=deferred();
    state.prepare=async(_id,{signal,onLiveFrames})=>{
      const begin=state.now;
      onLiveFrames(0,720);
      for(let i=0;i<=30;i++){
        state.now=begin+2200+i*250;
        let frames=34+Math.round(i*18.75);
        if(reason==='slowing')frames=i<25?34+i*23:586+(i-24)*6;
        // Buffered frames appear faster than the 75 fps input allowance.
        if(reason==='burst')frames=2+Math.round(i*19.4);
        onLiveFrames(frames,720);
      }
      if(reason==='reset')onLiveFrames(0,720);
      if(reason==='stale')state.now+=1300;
      started.resolve(signal);
      await finish.promise;
      return {...complete,preparedSeconds:12,completedSeconds:12,done:false};
    };
    const running=scheduler.tick(),signal=await started.promise;
    store.run("UPDATE sessions SET status='finishing' WHERE id='live'");
    state.busy='indexing';state.foreground=reason==='foreground';
    const stop=scheduler.tick();
    await turn();
    try{
      assert.equal(signal.aborted,reason!=='steady',reason);
      if(reason==='steady')assert.equal(scheduler.active.finishBy-state.now,2000);
    }finally{
      finish.resolve();await Promise.all([stop,running]);
    }
    assert.equal(state.calls.length,1);
  }
});

test('the recording summary distinguishes observed waits, completed work and a safety stop without counting sleep',async t=>{
  const {scheduler,state,store}=await fixture(t,{selected:false}),log=[];
  store.diagnostics={record:(_event,message)=>log.push(message)};
  await scheduler.setLiveFullWhenEmpty(true);
  const poll=async(reason,elapsed=1000,options={})=>{
    state.now+=elapsed;state.decisions={allowed:false,reason,...options};await scheduler.tick();
  };
  await poll('thermal-warm');await poll('cpu-busy',4500);await poll('already-processing',2600);
  await poll('work-budget');await poll('work-budget');await poll('work-budget',600000);
  await poll('foreground');await poll('foreground',2000);await poll('recovery-cooldown');
  await poll('disabled-for-recording',4000,{disabledBy:'index-pressure'});
  await poll('disabled-for-recording',3000);await poll('disabled-for-recording',1000,{disabledBy:'index-pressure'});
  assert.equal(log.length,0);
  store.run("UPDATE sessions SET status='finishing' WHERE id='live'");state.busy='indexing';
  await scheduler.tick();await scheduler.tick();
  assert.equal(log.length,1);
  for(const item of ['编码间歇约 2 秒','前台占用约 3 秒','异常冷却约 4 秒','保护停用约 4 秒','触发保护 索引写入延迟',
    '等待降温约 5 秒','CPU 忙碌约 3 秒','后台处理约 1 秒'])
    assert.ok(log[0].includes(item),item);
});

test('the stop report counts only verified work with shorter rests, and records the pressure downgrade once',async t=>{
  const {scheduler,state,store,policy}=await fixture(t,{selected:false}),log=[];
  store.diagnostics={record:(_event,message)=>log.push(message)};
  state.decisions={allowed:true,catchUp:true,blockSeconds:30,budgetMs:26000,
    pace:{mode:'software',readRate:3.25,maxPixels:1920*1080}};
  policy.start=()=>({blockSeconds:30,shortened:true});
  await scheduler.setLiveFullWhenEmpty(true);
  const done={...complete,done:false,pendingSeconds:180,completedSeconds:30};
  state.prepare=async()=>({...done,performance:{stages:{render:{count:1}}}});
  await scheduler.tick();
  state.prepare=async()=>({...done,performance:{stages:{probe:{count:1}}}});
  await scheduler.tick();
  const started=deferred();
  state.prepare=async(_id,{signal})=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(Object.assign(Error('interrupt'),{name:'AbortError'})),{once:true});
    started.resolve();
  });
  const active=scheduler.tick();await started.promise;scheduler.active.token.pressure=true;
  state.decisions={allowed:false,urgent:true,reason:'index-pressure'};
  await Promise.all([scheduler.tick(),active]);state.busy='indexing';
  store.run("UPDATE sessions SET status='finishing' WHERE id='live'");await scheduler.tick();
  const report=log.find(x=>x.includes('录制时预处理结束'));
  assert.match(report,/加速任务累计处理 30 秒，其中缩短间歇的任务处理 30 秒/);
  assert.match(report,/因压力让路 1 次，本场已因压力停止缩短间歇/);
});

test('only a published, complete startup trial can restore the same live preparation job',async t=>{
  for(const success of [true,false]){
    const {scheduler,state,store}=await fixture(t,{selected:false});
    const log=[];store.diagnostics={record:(_event,s)=>log.push(s)};
    const livePolicy=new LivePreparationPolicy({now:()=>state.now,resources:async()=>({
      supported:true,source:'windows-native',cores:8,totalMemoryBytes:16*1024**3,
      availableMemoryBytes:6*1024**3,acPower:true,lowPowerMode:false,cpuUsage:.15,sampledAt:state.now})});
    scheduler.livePolicy=livePolicy;
    const source=store.sources('live')[0].id;
    const origin=state.now;
    await scheduler.setLiveFullWhenEmpty(true);
    const set=time=>{
      state.now=origin+time*1000;
      const bad=[16,29,41].includes(time);
      Object.assign(state.context,{writerSource:source,generation:scheduler.row('live').generation,
        hardwareAvailable:false,softwareAvailable:true,recordingState:'healthy',writerAdvancedAt:state.now-20,
        writeLatencyMs:bad?525:1,indexWriteLatencyMs:bad?717:5,recordingWriteHealthy:!bad,
        loopDelayMs:22,ingestLagMs:0,sourceReady:time>=120,sourceSeconds:time});
    };
    set(1);await scheduler.tick();
    for(let n=2;n<641;n++){
      set(n);assert.equal((await livePolicy.evaluate(state.context)).allowed,false);
    }
    assert.equal(livePolicy.state('run').disabled,true);
    state.prepare=async(_id,options)=>{
      assert.ok(!options.live.catchUp);
      assert.equal(options.live.pace.readRate,2);assert.equal(options.live.tailSeconds,90);
      for(let n=642;n<=657;n++){
        set(n);assert.equal((await livePolicy.evaluate(state.context)).reason,'already-processing');
      }
      return {done:false,preparedSeconds:30,totalSeconds:540,completedSeconds:30,pendingSeconds:510,
        performance:{stages:success?{render:{count:1}}:{probe:{count:1}}}};
    };
    set(641);await scheduler.tick();
    assert.equal(state.calls.length,1);assert.equal(livePolicy.state('run').disabled,!success);
    store.run("UPDATE sessions SET status='finishing' WHERE id='live'");state.busy='indexing';
    await scheduler.tick();
    assert.ok(log.some(line=>line.includes(success?'低速试跑通过':'低速试跑未通过')));
  }
});

test('the live scheduler only releases a loop stop after a real low-rate render, never a cache hit',async t=>{
  for(const render of [true,false]){
    const {scheduler,state,store}=await fixture(t,{selected:false});
    const log=[];store.diagnostics={record:(_event,s)=>log.push(s)};
    const now=()=>state.now;
    const policy=scheduler.livePolicy=new LivePreparationPolicy({now,resources:async()=>({
      supported:true,source:'windows-native',cores:8,totalMemoryBytes:16*1024**3,
      availableMemoryBytes:6*1024**3,acPower:true,lowPowerMode:false,cpuUsage:.15,
      sampledAt:Math.floor(now()/10000)*10000})});
    await scheduler.setLiveFullWhenEmpty(true);
    const writerSource=store.sources('live')[0].id;
    const update=(second,delay=21)=>{
      state.now=100000+second*1000;
      Object.assign(state.context,{writerSource,recordingState:'healthy',recordingWriteHealthy:true,
        sourceSeconds:second,sourceReady:second>=120,loopDelayMs:delay,indexPending:false,ingestLagMs:0,
        writeLatencyMs:4,indexWriteLatencyMs:9,writerAdvancedAt:now()-80,writerCheckedAt:now()});
    };
    for(let i=1;i<401;i++){
      update(i,[16,29,41].includes(i)?550:21);
      await scheduler.tick();
    }
    assert.equal(state.calls.length,0);assert.equal(policy.state('run').disabled,true);
    const block=deferred();
    state.prepare=async(_id,{live})=>{
      assert.equal(live.pace.mode,'hardware');assert.equal(live.pace.readRate,2);
      assert.equal(live.catchUp,undefined);assert.equal(live.blockSeconds,30);
      return block.promise;
    };
    update(401);const pending=[scheduler.tick()];
    await until(()=>state.calls.length);
    for(let i=402;i<=417;i++){
      update(i);pending.push(scheduler.tick());await turn();
    }
    block.resolve({done:false,preparedSeconds:30,totalSeconds:300,completedSeconds:30,
      pendingSeconds:270,performance:{stages:render?{render:{count:1}}:{probe:{count:1}}}});
    await Promise.all(pending);
    assert.equal(state.calls.length,1);assert.equal(policy.state('run').disabled,!render);
    store.run("UPDATE sessions SET status='finishing' WHERE id='live'");state.busy='indexing';
    await scheduler.tick();
    assert.equal(log.filter(line=>line.includes(render?'主线程恢复后低速试跑通过':'主线程恢复后试跑未通过')).length,1);
  }
});

test('a parked live writer gets one isolated trial, then reports only published seconds',async t=>{
  for(const render of [true,false]){
    const {scheduler,state,store}=await fixture(t,{selected:false});
    const log=[];store.diagnostics={record:(_event,s)=>log.push(s)};
    const now=()=>state.now;
    const policy=scheduler.livePolicy=new LivePreparationPolicy({now,resources:async()=>({
      supported:true,source:'windows-native',cores:8,totalMemoryBytes:16*1024**3,
      availableMemoryBytes:6*1024**3,acPower:true,lowPowerMode:false,cpuUsage:.15,
      sampledAt:Math.floor(now()/10000)*10000})});
    await scheduler.setLiveFullWhenEmpty(true);
    const writerSource=store.sources('live')[0].id;
    const update=(n,writeLatencyMs=4,indexWriteLatencyMs=8)=>{
      state.now=100000+n*1000;
      Object.assign(state.context,{writerSource,recordingState:'healthy',recordingWriteHealthy:Math.max(writeLatencyMs,indexWriteLatencyMs)<=500,
        sourceSeconds:1200+n,sourceReady:true,loopDelayMs:21,indexPending:false,ingestLagMs:0,
        writeLatencyMs,indexWriteLatencyMs,writerAdvancedAt:now()-80,writerCheckedAt:now()});
    };
    const result=(seconds,published)=>({done:false,preparedSeconds:seconds,totalSeconds:1100,completedSeconds:30,
      pendingSeconds:1100-seconds,performance:{stages:published?{render:{count:1}}:{probe:{count:1}}}});
    state.prepare=async()=>{update(39);return result(30,true);};
    for(let i=1;i<=31;i++){update(i);await scheduler.tick();}
    assert.equal(state.calls.length,1);
    update(40);await scheduler.tick();
    assert.equal(scheduler.canReadFrame('live'),true);
    assert.equal(scheduler.snapshot().live.frameReady,true);
    assert.equal(scheduler.canReadFrame('finished'),false);
    assert.equal(scheduler.snapshot().live.writer,'healthy');
    update(44);assert.equal(scheduler.canReadFrame('live'),false);
    assert.equal(scheduler.snapshot().live.writer,undefined);
    update(45,32,632);await scheduler.tick();
    assert.equal(scheduler.snapshot().live.writer,'index');assert.equal(scheduler.canReadFrame('live'),false);
    for(let i=46;i<416;i++){
      update(i,i===48?552:i===56?787:4);await scheduler.tick();
      if(i===56)assert.equal(scheduler.snapshot().live.writer,'slow');
      if(i>=57)assert.equal(scheduler.snapshot().live.writeRecovery,i<356?'cooldown':'observing');
      assert.equal(scheduler.canReadFrame('live'),false);
    }
    assert.equal(state.calls.length,1);assert.equal(policy.state('run').disabled,true);
    const block=deferred();
    state.prepare=async(_id,{live})=>{
      assert.equal(live.pace.readRate,2);assert.equal(live.tailSeconds,90);
      assert.ok(!live.catchUp);assert.equal(live.blockSeconds,30);
      return block.promise;
    };
    update(416);const pending=[scheduler.tick()];
    await until(()=>state.calls.length===2);
    for(let n=417;n<=432;n++){
      update(n);pending.push(scheduler.tick());await turn();
      assert.equal(scheduler.snapshot().live.writeRecovery,'trial');
      assert.equal(scheduler.canReadFrame('live'),false);
    }
    block.resolve(result(60,render));await Promise.all(pending);
    assert.equal(policy.state('run').disabled,!render);
    assert.equal(scheduler.snapshot().live.writeRecovery,undefined);
    assert.equal(state.calls.length,2);
    store.run("UPDATE sessions SET status='finishing' WHERE id='live'");state.busy='indexing';
    await scheduler.tick();
    const lines=log.filter(line=>line.includes(render?'录中写入恢复后低速试跑通过':'录中写入试跑未通过'));
    assert.equal(lines.length,1);assert.equal(lines[0].includes('写入恢复后新增处理 30 秒'),render);
  }
});

test('a reduced hardware block updates live progress once and never double counts a shared rest or cache hit',async t=>{
  const {scheduler,state,store,policy}=await fixture(t,{selected:false}),log=[];
  store.diagnostics={record:(_event,message)=>log.push(message)};
  await scheduler.setLiveFullWhenEmpty(true);
  state.decisions={allowed:false,reason:'work-budget',overlap:true};
  await scheduler.tick();
  state.now+=2000;
  state.decisions={allowed:false,reason:'cpu-busy'};
  await scheduler.tick();
  state.now+=1000;
  state.decisions={allowed:true,tempered:true,blockSeconds:30,budgetMs:18000,
    pace:{mode:'hardware',readRate:3,maxPixels:1920*1080}};
  policy.start=()=>({blockSeconds:30,tempered:{readRate:3}});
  const block=deferred(),done={...complete,done:false,pendingSeconds:90,completedSeconds:30};
  state.prepare=async()=>{await block.promise;return {...done,performance:{stages:{render:{count:1}}}};};
  const running=scheduler.tick();
  await until(()=>state.calls.length);
  const live=scheduler.snapshot().live;
  block.resolve();await running;
  assert.equal(live.tempered,true);assert.equal(live.readRate,3);assert.equal(live.mode,'hardware');
  assert.ok(!live.catchUp);assert.ok(!scheduler.snapshot().live.tempered);
  state.prepare=async()=>({...done,performance:{stages:{probe:{count:1}}}});
  await scheduler.tick();
  assert.equal(state.finishes.at(-1).completedSeconds,undefined);
  store.run("UPDATE sessions SET status='finishing' WHERE id='live'");state.busy='indexing';
  await scheduler.tick();
  const report=log.find(x=>x.includes('录制时预处理结束'));
  assert.match(report,/降速续做累计处理 30 秒/);
  assert.match(report,/编码间歇约 2 秒/);
  assert.match(report,/编码间歇中约 2 秒与前次编码负载采样重叠/);
  assert.match(report,/CPU 忙碌约 1 秒/);
  assert.doesNotMatch(report,/等待降温|加速任务|因压力停止降速/);
});

test('抖音录制停下时保留空缓存的保护原因和平台，不输出房主资料',async t=>{
  const {store,scheduler}=await fixture(t,{selected:false});
  const log=[];
  store.diagnostics={record:(_component,value)=>log.push(value)};
  store.setting('douyin-session:live',{platform:'douyin',hostName:'private-owner',roomId:'12345678901234567'});
  await scheduler.setLiveFullWhenEmpty(true);
  scheduler.discover();
  const report=scheduler.liveReports.get('live');
  assert.ok(report);
  report.disabledBy='event-loop-pressure';
  store.run("UPDATE sessions SET status='finishing' WHERE id='live'");
  scheduler.reportLiveTargets([]);
  assert.equal(scheduler.emptyLiveReasons.get('live'),'protected');
  const text=log.join('\n');
  assert.match(text,/平台 抖音/);
  assert.match(text,/触发保护 主线程响应延迟/);
  assert.doesNotMatch(text,/private-owner|12345678901234567/);
  scheduler.reportLiveTargets([{id:'live'}]);
  assert.equal(scheduler.emptyLiveReasons.has('live'),false);
});

async function liveTail(t,setup={}){
  const f=await fixture(t,{selected:false});
  const {state,store,policy,scheduler}=f;
  const load={supported:true,source:'windows-native',cores:8,acPower:true,lowPowerMode:false,
    totalMemoryBytes:16*1024**3,availableMemoryBytes:6*1024**3,cpuUsage:.14};
  policy.resources=async()=>({sampledAt:state.now,...load});
  state.prepare=async(_id,{live})=>live?{...complete,done:false,waiting:'tail',nextEligibleAt:275,retryAfterMs:30000}
    :{...complete,preparedSeconds:180};
  await scheduler.setLiveFullWhenEmpty(true);await scheduler.tick();
  assert.equal(scheduler.row('live').live_auto,1);assert.equal(state.calls.length,1);
  const seal=()=>{
    store.run("UPDATE sessions SET status='finished' WHERE id='live'");
    store.run("UPDATE sources SET closed=2 WHERE session='live'");state.busy='';
  };
  if(!setup.recording)seal();
  return {...f,load,seal};
}

test('idle continuation reuses one full target, clears only the tail watermark, never queues an export or touches old recordings',async t=>{
  const {scheduler,state,store}=await liveTail(t);
  const before=scheduler.row('live');
  assert.ok(before.next_retry>state.now);assert.equal(before.live_next_source_seconds,275);
  state.busy='indexing';await scheduler.tick();const tail=scheduler.row('live');
  assert.equal(tail.generation,before.generation);assert.equal(tail.prepared_seconds,60);
  assert.equal(tail.live_auto,2);assert.equal(tail.live_next_source_seconds,null);
  assert.equal(tail.next_retry,0);assert.equal(state.calls.length,1);
  state.busy='';await scheduler.tick();
  assert.equal(state.calls.length,2);
  assert.equal(state.calls[1].id,'live');assert.ok(!state.calls[1].options.live);
  assert.ok(!state.calls[1].options.automatic);assert.equal(state.calls[1].options.ranges,undefined);
  assert.equal(scheduler.status('live').preparedSeconds,180);
  await scheduler.tick();await scheduler.tick();
  assert.equal(state.calls.length,2);assert.equal(scheduler.row('live').live_auto,0);
  assert.equal(scheduler.row('live').reason,'selection');
  assert.equal(store.get('SELECT count(*) AS n FROM jobs').n,0);
});

test('an automatic publication owns the recording across stop, even with manual opt-in. No idle duplicate',async t=>{
  for(const phase of ['before','during']){
    const {media,scheduler,state}=await liveTail(t);
    state.busy='indexing';
    let automatic=phase==='before';
    media.hasPublicationTarget=id=>automatic&&id==='live';
    await scheduler.tick();automatic=true;state.busy='';
    await scheduler.tick();
    assert.equal(state.calls.length,1);assert.equal(scheduler.row('live').reason,'selection');
    assert.equal(scheduler.row('live').live_auto,0);assert.equal(scheduler.prioritizeAutomaticExport('live'),false);
  }
});

test('an authorized handoff survives a restart, while an old temporary scope cannot enroll historical recordings',async t=>{
  for(const handedOff of [true,false]){
    const {scheduler,state,store,media,policy}=await liveTail(t);
    state.busy='indexing';if(handedOff)await scheduler.tick();
    await scheduler.close();
    const next=new BackgroundPreparation(store,media,{now:()=>state.now,busyReason:()=>state.busy,idleGraceMs:0,
      liveOptions:{context:()=>state.context,policy}});
    try{
      state.busy='';await next.tick();await next.tick();
      assert.equal(state.calls.length,handedOff?2:1);assert.equal(next.row('live').live_auto,0);
    }finally{await next.close();}
  }
});

test('disk backoff, saved range, pause, handoff setting, and interactive preview take priority over automatic catch-up',async t=>{
  for(const action of ['disk','range','paused','background','live','opt-out','preview','manual','concurrent','stale','cpu','battery','power','heat','memory']){
    const {scheduler,media,state,store,load}=await liveTail(t);
    const update=sql=>store.run("UPDATE preparation_jobs SET "+sql+" WHERE session='live'");
    if(action==='disk')update("next_retry=777777,reason='disk',live_next_source_seconds=NULL");
    if(action==='range')store.saveEdit('live',{revision:0,ranges:[{start:22,end:43}]});
    if(action==='paused')await scheduler.pause('live');
    if(action==='background')await scheduler.setEnabled(false);
    if(action==='live')await scheduler.setLiveEnabled(false);
    if(action==='opt-out')await scheduler.setLiveFullWhenEmpty(false);
    if(action==='preview')media.hasForegroundWork=({includeInteractive})=>includeInteractive;
    if(action==='manual')await scheduler.setScope('live','selection');
    if(action==='concurrent')media.isRecording=()=>true;
    Object.assign(load,({stale:{sampledAt:1},cpu:{cpuUsage:.71},battery:{acPower:false},power:{lowPowerMode:true},
      heat:{source:'macos-native',thermal:'serious'},memory:{availableMemoryBytes:2.8*1024**3}})[action]);
    await scheduler.tick();await scheduler.tick();
    const row=scheduler.row('live');
    if(action==='disk')assert.equal(row.next_retry,777777);
    if(action==='paused')assert.equal(row.paused,1);
    if(action==='range'){
      assert.equal(row.scope,'selection');assert.deepEqual(state.calls.at(-1).options.ranges,[{start:22,end:43}]);
    }else assert.equal(state.calls.length,1,action);
    if(action==='manual')assert.equal(row.live_auto,-1);
  }
});

test('interrupt a running idle continuation on a user action, new recording, automatic job or resource loss',async t=>{
  for(const reason of ['pause','selection','preview','recording','disable','background','live','automatic','battery','cpu']){
    const {scheduler,media,state,store,load}=await liveTail(t);
    const block=deferred();let signal;
    state.prepare=async(_id,o)=>{signal=o.signal;await block.promise;return complete;};
    const running=scheduler.tick();await until(()=>signal);
    let request;
    if(reason==='pause')request=scheduler.pause('live');
    if(reason==='selection'){
      store.saveEdit('live',{revision:0,ranges:[{start:45,end:105}]});
      request=scheduler.selectionChanged('live');
    }
    if(reason==='preview')media.hasForegroundWork=({includeInteractive})=>includeInteractive;
    if(reason==='recording')state.busy='recording';
    if(reason==='disable')request=scheduler.setLiveFullWhenEmpty(false);
    if(reason==='background')request=scheduler.setEnabled(false);
    if(reason==='live')request=scheduler.setLiveEnabled(false);
    if(reason==='automatic')media.hasPublicationTarget=()=>true;
    if(reason==='battery')load.acPower=false;
    if(reason==='cpu')load.cpuUsage=.98;
    request??=scheduler.tick();
    try{await until(()=>signal.aborted);}finally{block.resolve();await Promise.all([request,running]);}
    assert.equal(state.calls.length,2,reason);assert.notEqual(scheduler.row('live').status,'ready',reason);
  }
});

test('a foreground request during a slow power sample invalidates the proposed idle grant',async t=>{
  const {scheduler,policy,state,media}=await liveTail(t);
  const gate=deferred(),original=policy.resources;
  let requested=false;
  policy.resources=async()=>{requested=true;await gate.promise;return original();};
  const attempting=scheduler.tick();await until(()=>requested);
  media.hasForegroundWork=({includeInteractive})=>includeInteractive;
  gate.resolve();await attempting;
  assert.equal(state.calls.length,1);
});

test('a selection committed just before shutdown supersedes an idle handoff even without an edit notification',async t=>{
  const {scheduler,state,store,media,policy}=await liveTail(t);
  state.busy='indexing';await scheduler.tick();
  assert.equal(scheduler.row('live').live_auto,2);
  store.saveEdit('live',{revision:0,ranges:[{start:30,end:38}]});await scheduler.close();
  const next=new BackgroundPreparation(store,media,{now:()=>state.now,busyReason:()=>state.busy,idleGraceMs:0,
    liveOptions:{context:()=>state.context,policy}});
  try{
    state.busy='';await next.tick();
    assert.equal(state.calls.length,2);
    assert.deepEqual(state.calls[1].options.ranges,[{start:30,end:38}]);
    assert.equal(next.row('live').scope,'selection');assert.equal(next.row('live').live_auto,0);
  }finally{await next.close();}
});

test('deletion concurrent with the idle power check cannot start a renderer for the removed recording',async t=>{
  const {scheduler,policy,state}=await liveTail(t);
  const block=deferred(),resources=policy.resources;
  let entered=false;
  policy.resources=async()=>{entered=true;await block.promise;return resources();};
  const work=scheduler.tick();await until(()=>entered);
  await scheduler.cancelSession('live');block.resolve();await work;
  assert.equal(state.calls.length,1);
});

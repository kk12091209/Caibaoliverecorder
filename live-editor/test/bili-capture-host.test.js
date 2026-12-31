import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CaptureHost } from '../server/bili-capture-host.js';
import { recordingDiskLatch } from '../server/recording-disk-latch.js';
import { defaultCoreConfig, captureRooms, changeCaptureRoom } from '../server/bilibili-config.js';
import { BilibiliRooms } from '../server/bilibili-rooms.js';

const bytes = execFileSync(process.env.FFMPEG_PATH||'ffmpeg',[
  '-loglevel','error','-f','lavfi','-i','testsrc2=size=160x90:rate=20','-f','lavfi','-i','sine=sample_rate=48000',
  '-t','1','-threads','1','-c:v','libx264','-bf','0','-g','10','-c:a','aac','-f','flv','pipe:1'],{windowsHide:true});
const meta = {roomId:1010,shortId:11,uid:'23',name:'测试',title:'test',streaming:true,started:'123'};
async function until(condition) {
  const deadline = performance.now()+5000;
  while (!condition()) {
    if (performance.now()>deadline) assert.fail('Timeout: '+String(condition));
    await delay(10);
  }
}
async function fixture(t,overrides={}) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'capture-host-'));
  const policyFile = path.join(root,'policy.json');
  await fs.writeFile(policyFile,'[]');
  const events=[], notices=[], pending=new Set();
  const api = {info:meta,opens:0,
    async room(){return {...this.info};},
    async routes(){return [{key:'A',quality:10000}];},
    setCookie(){return true;},
    async open() {
      this.opens++;
      let ref;
      return new Response(new ReadableStream({
        start(controller){ref=controller; pending.add(ref); controller.enqueue(bytes);},
        cancel(){pending.delete(ref);},
      }));
    },
  };
  const options={root,policyFile,api,rooms:[meta],chat:null,notify:event=>events.push(event),
    notice:(_,message)=>notices.push(message),...overrides};
  const host = new CaptureHost(options);
  t.after(async()=>{await host.close();await fs.rm(root,{recursive:true,force:true,maxRetries:3});});
  const call = (suffix='',body={},method='POST')=>host.handle({method,route:'room/1010'+suffix,body});
  const raw=()=>host.handle({route:'room',method:'GET'})[0];
  return {root,options,host,events,notices,api,pending,policyFile,call,raw,
    start:async()=>{await call('/config',{autoRecord:true});await call('/start');},
    opened:()=>until(()=>events.some(e=>e.EventType==='FileOpening'))};
}

test('manual stop, recovery fencing, room removal and stale probes never start a second writer', async t=>{
  const {host,api,pending,call,raw,events,start,opened}=await fixture(t);
  await start();
  await opened();
  const taskId=raw().recordingTaskId;
  assert(taskId);
  await call('/start');
  await call('/stop?recover=1&expectedTaskId=some-previous-task');
  await assert.rejects(call('/stop?recover=1'));
  assert.equal(raw().recordingTaskId,taskId);
  assert.equal(api.opens,1);
  await assert.rejects(call('',{},'DELETE'));
  await call('/config',{autoRecord:false});
  assert.equal(raw().recording,true,'turning off auto must not end the current session');
  await call('/stop');
  assert.equal(raw().recording,false);
  assert.equal(pending.size,0);
  assert.deepEqual(events.map(e=>e.EventType),['FileOpening','FileClosed','SessionEnded']);
  assert.equal(events[1].EventData.SessionId,taskId);
  const file=path.join(host.options.root,'originals',events[1].EventData.RelativePath);
  assert.equal((await fs.stat(file)).size,events[1].EventData.FileSize);
  assert.match(await fs.readFile(file.replace(/\.flv$/,'.xml'),'utf8'),/<\/i>\s*$/);
  await call('',{},'DELETE');
  assert.equal(raw(),undefined);
});

test('late metadata, media responses and duplicate short room IDs cannot reopen a stopped room',async t=>{
  const {host,raw,api,call,start,events}=await fixture(t);
  const lookup=Promise.withResolvers();
  api.room=()=>lookup.promise;
  await start();
  await call('/stop');
  lookup.resolve(meta);
  await delay(20);
  assert.equal(api.opens,0);
  await host.handle({method:'POST',route:'room',body:{roomId:11,autoRecord:false}});
  assert.equal(host.rooms.size,1);
  const media=Promise.withResolvers();
  let requested=false, cancelled=false;
  api.open=()=>{requested=true;return media.promise;};
  await start();
  await until(()=>requested);
  const stop=call('/stop');
  await delay(10);
  media.resolve(new Response(new ReadableStream({start(c){c.enqueue(bytes);},cancel(){cancelled=true;}})));
  await stop;
  assert(cancelled);
  assert.equal(raw().recording,false);
  assert.equal(events.filter(e=>e.EventType==='FileOpening').length,0);
});

test('a space failure revokes the persistent permit, only the current explicit token restores it', async t=>{
  let block=true;
  const {host,root,options,call,raw,api,events,start}=await fixture(t,
    {spaceGuard:{due:()=>true,check:async()=>{if (block) throw Object.assign(Error('quota'),{code:'EDQUOT'});}}});
  await start();
  await until(()=>raw().recordingStopReason==='disk_full' && !raw().recording);
  const before=raw().diskFullSessionId;
  assert.equal(recordingDiskLatch(root).isStopped('bilibili',1010),true);
  assert.equal(events.at(-1).EventData.StopReason,'disk_full');
  assert.equal(events.filter(e=>e.EventType==='FileOpening').length,0);
  await host.close();
  const fresh=new CaptureHost(options);
  t.after(()=>fresh.close());
  const action=query=>fresh.handle({method:'POST',route:'room/1010/start'+query,body:{}});
  const blocked=await action('');
  assert.notEqual(blocked.diskFullSessionId,before);
  block=false;
  await action('?resumeDiskFull='+before);
  assert.equal(api.opens,1);
  await action('?resumeDiskFull='+blocked.diskFullSessionId);
  await until(()=>events.some(e=>e.EventType==='FileOpening'));
  assert.equal(recordingDiskLatch(root).isStopped('bilibili',1010),false);
  assert.equal(api.opens,2);
  await fresh.close();
  assert.equal(events.filter(e=>e.EventType==='FileClosed').length,1);
  assert.throws(()=>call('/start'));
});

test('a denied owner never opens new media, a permitted broadcast may finish but not silently change owners', async t=>{
  const {policyFile,events,raw,api,start,opened,call}=await fixture(t);
  await fs.writeFile(policyFile,'["23"]');
  await start();
  await until(()=>raw().error);
  assert.equal(api.opens,0);
  await fs.writeFile(policyFile,'[]');
  await call('/probe-auto-recording');
  await opened();
  await fs.writeFile(policyFile,'["23","42"]');
  await call('/probe-auto-recording');
  assert(raw().recordingPolicyContinuation);
  assert(raw().recording);
  api.info={...meta,uid:'42',started:'124'};
  await call('/probe-auto-recording');
  assert.equal(raw().recording,false);
  assert.equal(raw().recordingPolicyContinuation,false);
  assert.equal(api.opens,1);
  assert.equal(events.filter(e=>e.EventType==='FileClosed').length,1);
});

test('unknown live status leaves the current stream running, an explicit offline confirmation seals once',async t=>{
  const {raw,call,start,opened,events,api}=await fixture(t);
  await start();
  await opened();
  const room = api.room.bind(api);
  api.room=async()=>{throw Error('timeout');};
  assert.equal((await call('/probe-auto-recording')).checked,false);
  assert(raw().recording);
  const current=raw().recordingTaskId;
  api.room=room;
  await call('/probe-auto-recording');
  assert.equal(raw().error,'');
  assert.equal(raw().recordingTaskId,current);
  api.info={...meta,streaming:false};
  await call('/probe-auto-recording');
  await call('/probe-auto-recording');
  assert.equal(raw().recording,false);
  assert.equal(events.filter(e=>e.EventType==='StreamEnded').length,1);
  assert.equal(events.filter(e=>e.EventType==='FileClosed').length,1);
});

test('rollback roster imports V3 intent once, keeps unknown config and removes only explicit IDs', async t=>{
  const {root}=await fixture(t);
  const config=defaultCoreConfig([{roomId:11},{roomId:22}]);
  config.global.Extra={keep:'unchanged'};
  config.rooms[0].AutoRecord.Value=true;
  config.rooms[1].unknown='retained';
  const file=path.join(root,'config.json');
  await fs.writeFile(file,JSON.stringify(config));
  const settings=new Map();
  const state = new BilibiliRooms({root,setting:(k,v)=>v===undefined?settings.get(k):settings.set(k,v)});
  const initial=await captureRooms(state,root);
  assert.deepEqual(initial.map(r=>r.auto),[true,false]);
  state.capture([{...meta,autoRecord:true}]);
  state.set(1010,{enabled:false});
  const restored = await captureRooms(state,root);
  assert.equal(restored.length,2);
  assert(!restored.find(r=>r.roomId===1010).auto);
  await changeCaptureRoom(root,meta,true);
  await changeCaptureRoom(root,{roomId:83},false);
  await changeCaptureRoom(root,{roomId:83},false);
  const next=JSON.parse(await fs.readFile(file,'utf8'));
  assert.deepEqual(next.global,config.global);
  assert.equal(next.rooms[0].unknown,'retained');
  assert.deepEqual(next.rooms.map(r=>r.RoomId.Value),[22,83]);
  assert.equal(next.rooms[1].AutoRecord.Value,false);
});

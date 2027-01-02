import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp, fetch } from './helpers/authenticated-app.js';
import { Store } from '../server/store.js';
import { FLV_HEADER, Ingestor } from '../server/ingest.js';
import { flvTag } from './helpers/source-stream-fixture.js';
import { BilibiliPlatform } from '../server/bilibili-platform.js';
import { DouyinPlatform } from '../server/douyin-platform.js';
import { XiaohongshuPlatform } from '../server/xiaohongshu-platform.js';
import { matchesRecording, segmentClock } from '../server/recording-sessions.js';
import { recordingOrigins } from '../server/recording-origins.js';

const engines = {bilibili:BilibiliPlatform, douyin:DouyinPlatform, xiaohongshu:XiaohongshuPlatform};
const sample = Buffer.concat([FLV_HEADER, flvTag(9,0,24,{header:true}), flvTag(8,0,8,{header:true}),
  flvTag(9,0,24,{key:true}), flvTag(8,10,8), flvTag(9,1000,24,{key:true})]);
const uid = '1234567890abcdef12345678';
const xhsRoom = '570530566834076942';
const temporary = () => fs.mkdtemp(path.join(os.tmpdir(),'recording-engine-test-'));

async function waitFor(check) {
  for (let i=0; i<400; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('recorder did not reach the requested state');
}

// Exercise the actual room controls, SQLite and recording path. Only the
// external producer (HTTP FLV transport / native webhook) is simulated.
async function fixture(t, id) {
  const root = await temporary();
  let store = new Store(root), engine, now = Date.now()+1000, number = 0;
  const b = id === 'bilibili', xhs = id === 'xiaohongshu';
  const webRid = xhs ? xhsRoom : '42';
  const key = b ? '42' : id + ':' + webRid;
  const metadata = {
    webRid, roomId:xhsRoom, name:'本地主播', title:'本地验证', streaming:true,
    ownerId:xhs ? uid : undefined,
    stream:{url:xhs ? 'https://live-source-play-hw.xhscdn.com/live/'+xhsRoom+'.flv' :
      'https://pull-test.douyincdn.com/42.flv'},
  };
  const clocks = [], streams = [], opened = [];
  let full = false;
  if (!b) {
    const openFile = fs.open.bind(fs);
    t.mock.method(fs, 'open', async (file, flags, ...rest) => {
      const handle = await openFile(file, flags, ...rest);
      if (flags === 'wx' && String(file).endsWith('.flv')) {
        const sync = handle.sync.bind(handle);
        handle.sync = () => {
          if (full) throw Object.assign(Error('disk full'), {code:'ENOSPC'});
          return sync();
        };
      }
      return handle;
    });
  }
  const options = { [id]:{
    now:() => now, pollMs:60000, session:{cookie:()=>'',close(){}},
    resolver:{room:async()=>metadata, resolve:async()=>({uid,name:metadata.name,metadata})},
    request:async (_url,{signal})=>new Response(new ReadableStream({start(controller){
      streams.push(controller);
      controller.enqueue(sample);
      signal.addEventListener('abort',()=>{try{controller.close();}catch{}},{once:true});
    }})),
    chat:{start(_key,details,handlers){
      clocks.push(details.sourceStart);
      return handlers.write({messages:[{time:0.25,text:'校时',user:'观众',color:1,id:'1'}],density:[]});
    },stop(){},close(){}},
  }};
  const native = {roomId:42,autoRecord:true,autoRecordForThisSession:true,streaming:true,recording:true};
  const wall = () => new Date(now).toISOString();
  const event = (type, seq, time = now) => ({
    EventId:type+'-'+seq, EventType:type, EventTimestamp:wall(),
    EventData:{RoomId:42,SessionId:'writer-'+seq,FileOpenTime:new Date(time).toISOString(),
      RelativePath:seq+'.flv',Streaming:true},
  });
  function open() {
    engine = new engines[id](store,options);
    engine.observeRecordings((session,owner)=>opened.push([session.id,owner]));
    if (b) {
      engine.online = true;
      engine.api = async (route,body) => {
        if (route==='room') return body ? native : [native];
        if (route==='room/42/config' && body.autoRecord!==undefined) native.autoRecord=body.autoRecord;
        if (route==='room/42/start') native.recording=native.autoRecordForThisSession=true;
        if (route==='room/42/stop') native.recording=native.autoRecordForThisSession=false;
      };
    }
  }
  open();
  t.after(async()=>{ await engine.close();store.close();await fs.rm(root,{recursive:true,force:true}); });
  await fs.mkdir(path.join(root,'originals'),{recursive:true});
  if (!b) engine.start();
  const url=b?'https://live.bilibili.com/42':xhs?'https://www.xiaohongshu.com/livestream/'+webRid:'https://live.douyin.com/'+webRid;
  return {
    get store(){return store;}, get engine(){return engine;}, clocks, opened, key, event,
    async segment(){
      number++;
      if (number===1) await engine.addRoom({url,autoRecord:true});
      if (b) {
        const input=event('FileOpening',number);
        const file=path.join(engine.directory,input.EventData.RelativePath);
        await fs.writeFile(file,sample);
        await fs.writeFile(file.replace('.flv','.xml'),'<i><d p="0.250,1,25,1,0,0,0,0" user="观众">校时</d></i>');
        await Promise.all([engine.event(input),engine.event({...input,EventId:'retry-'+number})]);
      } else {
        if (number>1) await engine.core.poll(true);
        await waitFor(()=>engine.core.room(key).progress?.mediaMs>=1000 && clocks.length===number);
      }
      return store.get('SELECT * FROM sources ORDER BY rowid DESC LIMIT 1');
    },
    async interrupt(){
      if (b) {
        await engine.event(event('FileClosed',number));
        await engine.event(event('SessionEnded',number));
      } else {
        streams.at(-1).close();
        await engine.core.room(key).active;
      }
      now+=6000;
    },
    async outOfSpace(){
      full = true;
      if (b) {
        const disk = engine.roomState.diskLatch;
        disk.prepare('bilibili',42);disk.stop('bilibili',42);
        const end = event('SessionEnded',number);
        end.EventData.StopReason='disk_full';
        await engine.event(end);
      } else {
        streams.at(-1).close();
        await engine.core.room(key).active;
      }
    },
    async lateClose(previous){
      if (b) {
        await engine.event({...event('FileClosed',1,now-6000),EventId:'closed-again'});
        await engine.event({...event('SessionEnded',1),EventId:'old-writer-ended'});
        await engine.event({...event('StreamEnded',1),EventTimestamp:new Date(now-3000).toISOString(),EventData:{RoomId:42}});
      } else {
        const room=engine.core.room(key);
        room.pendingSourceClose={session:previous.session,source:previous.id,closed:1,status:'waiting',error:''};
        engine.core.finishSource(room);
      }
    },
    async stop(){
      await engine.action(key,'stop',{});
      if (b) await engine.event(event('FileClosed',number));
    },
    async reboot(){
      await engine.close();store.close();store=new Store(root);open();
    },
  };
}

for (const id of Object.keys(engines)) {
  test(id+' 空间耗尽单独封口，重启后不能自动恢复或删除已写字节', async t=>{
    const f=await fixture(t,id);
    const source=await f.segment();
    const bytes=await fs.readFile(source.path);
    await f.outOfSpace();
    assert.equal(f.engine.roomSnapshots[0].storageFullStopped,true);
    assert.equal(f.store.session(source.session).status,'finishing');
    assert.equal(f.store.sources(source.session)[0].closed,1);
    await f.reboot();
    assert.equal(f.engine.roomSnapshots[0].storageFullStopped,true);
    assert.equal(f.engine.roomSnapshots[0].recordingEnabled,false);
    assert.deepEqual(await fs.readFile(source.path),bytes);
    assert.ok(bytes.length>FLV_HEADER.length);
  });

  test(id+' 用同一时钟分段，重连后拒绝旧任务的结束信号，手动停止跨重启保留', async t=>{
    const f=await fixture(t,id);
    const first=await f.segment();
    assert.equal(first.start,0);
    await f.interrupt();
    assert.equal(f.store.session(first.session).status,'waiting');
    assert.equal(f.store.sources(first.session)[0].closed,1);
    const second=await f.segment();
    assert.equal(second.session,first.session);
    assert.equal(second.start,6);
    assert.ok(matchesRecording(f.store,f.store.session(first.session),f.engine.roomSnapshots[0]));
    if(id!=='bilibili')assert.deepEqual(f.clocks,[Date.parse(first.wall),Date.parse(second.wall)]);
    assert.equal(f.opened.length,2);
    assert.ok(f.opened.every(([session])=>session===first.session));
    await f.lateClose(first);
    assert.equal(f.store.session(first.session).status,'recording');
    assert.deepEqual(f.store.sources(first.session).map(source=>source.closed),[1,0]);
    await f.stop();
    assert.deepEqual(f.store.sources(first.session).map(source=>source.closed),[1,1]);
    await f.reboot();
    assert.equal(f.engine.anchors[0].enabled,false);
    const ingestor = new Ingestor(f.store);
    await ingestor.tick();await ingestor.tick();
    assert.deepEqual(f.store.all('SELECT time FROM danmaku WHERE session=? ORDER BY time',first.session)
      .map(message=>message.time),[0.25,6.25]);
    assert.deepEqual(f.store.sources(first.session).map(s=>s.closed),[2,2]);
    assert.equal(f.store.sessions().length,1);
  });
}

test('close-only recovery cannot promote a late open to a recording or grant cleanup/posting rights', async t=>{
  const root=await temporary(), store=new Store(root);
  const engine=new BilibiliPlatform(store);
  const opened=[];
  engine.observeRecordings(session=>opened.push(session.id));
  t.after(async()=>{await engine.close();store.close();await fs.rm(root,{recursive:true,force:true});});
  const time=new Date(Date.now()+1000).toISOString();
  const event={EventId:'closed',EventType:'FileClosed',EventTimestamp:time,
    EventData:{RoomId:42,SessionId:'writer',RelativePath:'orphan.flv',FileOpenTime:time}};
  await engine.event(event);
  await engine.event({...event,EventId:'delayed',EventType:'FileOpening'});
  await engine.event({...event,EventId:'duplicate',EventType:'FileOpening'});
  const [source]=store.all('SELECT * FROM sources');
  assert.equal(source.closed,1);
  assert.equal(store.session(source.session).status,'finishing');
  assert.equal(source.live_opened,0);
  assert.equal(store.get('SELECT eligible FROM source_storage WHERE source=?',source.id),undefined);
  assert.deepEqual(opened,[]);
});

test('an unobserved Bilibili file appearing after a manual stop stays readable without reopening or authorizing a post',async t=>{
  const f=await fixture(t,'bilibili');
  await f.segment();
  await f.stop();
  const late=f.event('FileOpening',2);
  const video=path.join(f.engine.directory,late.EventData.RelativePath);
  await fs.writeFile(video,sample);
  await f.engine.event(late);
  await f.engine.event(f.event('FileClosed',2));
  assert.equal(f.opened.length,1);
  const file=f.store.get('SELECT * FROM sources WHERE path=?',video);
  assert.equal(file.closed,1);
  assert.equal(file.live_opened,0);
  assert.equal(f.store.session(file.session).status,'finishing');
  assert.equal(f.store.get('SELECT eligible FROM source_storage WHERE source=?',file.id),undefined);
  assert.deepEqual(await fs.readFile(video),sample);
});

test('a previous writer cannot finish the current recording after a restart even if its event is delivered later', async t=>{
  const f=await fixture(t,'bilibili');
  await f.segment();
  await f.interrupt();
  const current=await f.segment();
  await f.reboot();
  for (const type of ['SessionEnded','FileClosed','StreamEnded']) {
    const stale=f.event(type,1);
    stale.EventId='stale-'+type;
    stale.EventData.RelativePath='2.flv';
    await f.engine.event(stale);
  }
  assert.equal(f.store.session(current.session).status,'recording');
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',current.id).closed,0);
  // Missing FileClosed: the authoritative broadcast end seals the file.
  await f.engine.event(f.event('StreamEnded',2));
  assert.equal(f.store.session(current.session).status,'finished');
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',current.id).closed,1);
});

for (const type of ['FileOpening','FileClosed']) test('unseen old '+type+' after reconnect cannot take over the new segment',async t=>{
  const f=await fixture(t,'bilibili');
  await f.segment();
  await f.interrupt();
  const current=await f.segment();
  const earlier=f.event(type,1,Date.parse(current.wall)-3000);
  earlier.EventData.RelativePath='missed.flv';
  earlier.EventId='missed';
  const file=path.join(f.engine.directory,earlier.EventData.RelativePath);
  await fs.writeFile(file,sample);
  await f.engine.event(earlier);
  await f.engine.event({...earlier,EventId:'second-delivery',EventType:'FileClosed'});
  await f.engine.event({...f.event('SessionEnded',1),EventId:'late-end'});
  const historical=f.store.get('SELECT * FROM sources WHERE path=?',file);
  assert.notEqual(historical.session,current.session);
  assert.equal(historical.closed,1);
  assert.equal(historical.live_opened,0);
  assert.equal(f.store.session(historical.session).status,'finishing');
  assert.equal(f.store.get('SELECT eligible FROM source_storage WHERE source=?',historical.id),undefined);
  assert.deepEqual(await fs.readFile(file),sample);
  assert.equal(f.store.session(current.session).status,'recording');
  assert.deepEqual(f.store.sources(current.session).map(source=>source.closed),[1,0]);
  assert.equal(f.opened.length,2);
  await f.engine.event(f.event('StreamEnded',2));
  assert.equal(f.store.session(current.session).status,'finished');
});

test('reading historical guest recordings does not require or migrate the current follow engine',async t=>{
  const root=await temporary(),store=new Store(root);
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  const session=store.createSession({room:0,status:'finished'});
  store.setting('douyin-session:'+session.id,{platform:'douyin',webRid:'42'});
  store.run('CREATE TABLE douyin_follow_intervals(id TEXT PRIMARY KEY,uid TEXT,name TEXT,host TEXT,web_rid TEXT)');
  store.run('CREATE TABLE douyin_follow_materials(interval TEXT,session TEXT)');
  store.run('INSERT INTO douyin_follow_intervals VALUES(?,?,?,?,?)','a','9007199254740993999','连线主播','房主','42');
  store.run('INSERT INTO douyin_follow_materials VALUES(?,?)','a',session.id);
  const [item]=recordingOrigins(store)([session],new Map());
  assert.equal(item.platform,'douyin');
  assert.equal(item.originRoom,'42');
  assert.deepEqual(item.captureKinds,['guest']);
  assert.equal(item.monitoring[0].uid,'9007199254740993999');
  assert.equal(item.hostName,'房主');
  assert.equal(store.all('PRAGMA table_info(douyin_follow_intervals)').some(c=>c.name==='kind'),false);
});

test('session clock never backs up on a clock correction or invalid historical session date',()=>{
  const time='2026-12-22T00:00:00.000Z';
  for (const created of ['invalid','2026-12-22T00:00:10.000Z'])
    assert.deepEqual(segmentClock({created,duration:22.75},time),{start:22.75,sourceStart:Date.parse(time)});
  assert.throws(()=>segmentClock({created:time},'invalid'),/开始时间/);
});

for (const id of Object.keys(engines)) test(id+' replacement receives commands, leaves historical recordings readable and needs no original writer',async t=>{
  const root=await temporary(), calls=[];
  const replacement={
    id,online:false,roomSnapshots:[],anchors:[],start(){this.online=true;},
    matchesLink:() => false,lookupRoom:()=>null,addRoom(){throw Error('unused');},action:(...args)=>calls.push(args),
    ownsAnchor:()=>false,addAnchor(){throw Error('unused');},anchorAction(){throw Error('unused');},
    observeRecordings(){},recordingForAnchor(){},verifyCookie(){return true;},applySavedCredentials(){},
    pauseIdle(){return true;},resume(){},stopForExit(){calls.push('stop');},close(){calls.push('close');},
  };
  const app=await createApp({data:root,port:0,noRecorder:true,preparation:false,compact:false,updatesAutoCheck:false,
    engineFactories:{[id]:()=>replacement}});
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
  await app.startupRecovery;
  await app.recorder.start();
  assert.ok(app.snapshot().recorder.platforms[id].online);
  if(id==='bilibili'){
    assert.equal(app.store.setting('recorder-secret'),undefined);
    assert.equal(app.store.setting('webhook-secret'),undefined);
  }
  const native=app.store.createSession({room:42,status:'finished'});
  const recorded=app.store.createSession({room:0,status:'finished'});
  app.store.setting('douyin-session:'+recorded.id,{platform:'douyin',webRid:'42',hostName:'保留'});
  const unconfirmed=app.store.createSession({room:0,status:'finished'});
  const rows=new Map(app.snapshot().sessions.map(s=>[s.id,s]));
  assert.equal(rows.get(native.id).platform,'bilibili');
  assert.equal(rows.get(recorded.id).platform,'douyin');
  assert.equal(rows.get(recorded.id).hostName,'保留');
  assert.equal(rows.get(unconfirmed.id).platform,'unknown');
  const key=id==='bilibili'?'42':id+':42';
  const response=await fetch(app.runtime.origin+'/api/rooms/'+key+'/stop',{
    method:'POST',headers:{'Content-Type':'application/json'},body:'{}',
  });
  assert.equal(response.status,200);
  assert.deepEqual(calls,[[key,'stop',{}]]);
  await app.recorder.stopForExit([]);
  await app.close();
  assert.deepEqual(calls.slice(1),['stop','close']);
});

import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {BilibiliPlatform} from '../server/bilibili-platform.js';
import {FLV_HEADER,Ingestor,sourceStream} from '../server/ingest.js';
import {recordingDiskLatch} from '../server/recording-disk-latch.js';
import {Store} from '../server/store.js';
import {collect,flvTag} from './helpers/source-stream-fixture.js';

const sample=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(8,0,8,{header:true}),
  flvTag(9,0,32,{key:true}),flvTag(8,20,16),flvTag(9,1000,32,{key:true})]);

async function fixture(t) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-bili-disk-stop-')));
  const latch=recordingDiskLatch(root), transfers=[], probes=[];
  const rooms=[42,43].map(roomId=>({roomId,name:'测试房间 '+roomId,streaming:true,
    recording:true,autoRecord:true,autoRecordForThisSession:true,
    recordingStats:{totalOutputBytes:1000,sessionMaxTimestamp:1000}}));
  const f={root,latch,rooms,transfers,probes,free:false,spaceByDirectory:new Map(),clock:0};
  for (const room of rooms) latch.prepare('bilibili',room.roomId);
  // Only the local HTTP peer is replaced. The native protocol owns changes to
  // its room marker, including an explicit, incident-matched resume.
  async function core(url,options) {
    const {pathname,searchParams}=new URL(url);
    const body=options.body && JSON.parse(options.body);
    transfers.push({pathname,body,token:searchParams.get('resumeDiskFull')});
    if (pathname==='/api/config/global') return Response.json({});
    if (pathname==='/api/room') {
      if (options.method==='GET') return Response.json(rooms);
      const room=rooms.find(room=>room.roomId===body.roomId);
      if (room) room.autoRecord=body.autoRecord;
      return Response.json(room);
    }
    const match=/^\/api\/room\/(\d+)(?:\/(config|start|stop))?$/.exec(pathname);
    assert.ok(match,'Unexpected native request '+pathname);
    const room=rooms.find(row=>row.roomId===Number(match[1]));
    assert.ok(room);
    if (match[2]==='config' && typeof body?.autoRecord==='boolean') room.autoRecord=body.autoRecord;
    if (match[2]==='stop') {
      room.recording=false;
      room.autoRecordForThisSession=false;
    }
    if (match[2]==='start') {
      f.beforeStart?.(room);
      if (latch.isStopped('bilibili',room.roomId)) {
        if (searchParams.get('resumeDiskFull')!==room.diskFullSessionId)
          return f.resumeConflictStatus===200?Response.json(room):new Response(null,{status:409});
        latch.clear('bilibili',room.roomId);
      }
      delete room.recordingStopReason;
      delete room.diskFullSessionId;
      room.recording=true;
      room.autoRecordForThisSession=true;
    }
    return Response.json(room);
  }
  async function open() {
    f.store=new Store(root);
    f.rec=new BilibiliPlatform(f.store,{executable:path.join(root,'simulated-core'),lifecycle:{
      fetch:core,progressNow:()=>f.clock,healthMs:600000,
      hasRecordingSpace:async dir=>{probes.push(dir);return f.spaceByDirectory.get(dir)??f.free;},
    }});
    assert.equal(await f.rec.start(),true);
  }
  async function close() {
    await f.rec?.close(); f.store?.close();
  }
  f.reopen=async()=>{await close();await open();};
  f.diskFull=()=>{
    const id=randomUUID();
    latch.stop('bilibili',42);
    Object.assign(rooms[0],{recording:false,recordingStopReason:'disk_full',diskFullSessionId:id});
    return id;
  };
  f.ended=sessionId=>f.rec.event({EventId:randomUUID(),EventType:'SessionEnded',EventTimestamp:new Date().toISOString(),
    EventData:{RoomId:42,SessionId:sessionId,Streaming:true,StopReason:'disk_full'}});
  f.openFile=async name=>{
    const file=path.join(f.rec.directory,name), wall=new Date().toISOString();
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file,sample,{flag:'wx'});
    await f.rec.event({EventId:randomUUID(),EventType:'FileOpening',EventTimestamp:wall,
      EventData:{RoomId:42,RelativePath:name,FileOpenTime:wall,DanmakuFileCreated:false}});
    return f.store.get('SELECT * FROM sources WHERE path=?',file);
  };
  f.tick=async elapsed=>{
    f.clock+=elapsed;
    rooms[1].recordingStats.totalOutputBytes+=100;
    rooms[1].recordingStats.sessionMaxTimestamp+=2000;
    await f.rec.poll();
  };
  f.starts=()=>transfers.filter(row=>row.pathname==='/api/room/42/start');
  t.after(async()=>{await close();await fs.rm(root,{recursive:true,force:true});});
  await open();
  return f;
}

test('B站原生核心仅报告房间磁盘停录，丢失 webhook 时同样跨重开生效，重复绑定与自动开关不能恢复',async t=>{
  const f=await fixture(t);
  await f.tick(0);
  // The normal no-progress recovery already requested a stop. The new stop
  // reason must win over its next action when the core reports Recording=false.
  await f.tick(31000);
  assert.ok(f.transfers.some(row=>row.pathname==='/api/room/42/stop'));
  const incident=f.diskFull();
  const atIncident=f.transfers.length;
  await f.tick(1000);
  const stopped=()=>f.rec.roomSnapshots.find(room=>room.roomId===42);
  assert.equal(stopped().storageFullStopped,true);
  assert.equal(stopped().recordingEnabled,false);
  assert.deepEqual(f.starts(),[]);
  f.store.setting('recorder-resume-rooms',[42]);
  await f.reopen();
  await f.tick(120000);
  await f.rec.addAnchor({url:'42'}).catch(error=>assert.match(error.message,/空间|手动/));
  await f.rec.setAuto(42,true).catch(error=>assert.match(error.message,/空间|手动/));
  await f.tick(120000);
  assert.equal(stopped().storageFullStopped,true);
  assert.deepEqual(f.starts(),[]);
  assert.equal(f.transfers.slice(atIncident).some(row=>row.body?.autoRecord===true &&
    (row.pathname==='/api/room/42/config' || row.pathname==='/api/room' && row.body.roomId===42)),false);
  assert.equal(f.rec.roomSnapshots.find(room=>room.roomId===43).recording,true);
  assert.equal(f.transfers.some(row=>row.pathname==='/api/room/43/stop'),false);

  await assert.rejects(f.rec.startRoom(42),/空间|容量/);
  assert.ok(f.probes.length>0);
  assert.deepEqual(f.starts(),[]);
  assert.equal(f.latch.isStopped('bilibili',42),true);
  f.free=true;
  await f.tick(120000);
  assert.equal(f.starts().length,0);
  await f.rec.anchorAction('bilibili:42','start');
  assert.deepEqual(f.starts().map(row=>row.token),[incident]);
  assert.equal(stopped().recording,true);
  assert.equal(!!stopped().storageFullStopped,false);
  const fresh=await f.openFile('resumed.flv');
  await f.ended(incident);
  await f.tick(1000);
  assert.equal(!!stopped().storageFullStopped,false);
  assert.equal(stopped().recordingEnabled,true);
  assert.equal(f.store.session(fresh.session).status,'recording');
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',fresh.id).closed,0);
  assert.equal(f.latch.isStopped('bilibili',42),false);
});

test('B站磁盘停录事件登记时 SQLite 真正返回 FULL，重开后仍只允许显式恢复',async t=>{
  const f=await fixture(t);
  const old=await f.openFile('before-full.flv');
  f.store.run("UPDATE sessions SET status='waiting' WHERE id=?",old.session);
  const incident=f.diskFull();
  f.store.db.exec(`CREATE TABLE fixture_pages(data BLOB);
    CREATE TRIGGER fixture_full BEFORE UPDATE OF status ON sessions BEGIN INSERT INTO fixture_pages VALUES(zeroblob(1048576)); END;`);
  f.store.db.exec('PRAGMA max_page_count='+f.store.get('PRAGMA page_count').page_count);
  await assert.rejects(f.ended(incident),error=>error.errcode===13);
  const immediateRoom=f.rec.roomSnapshots.find(item=>item.roomId===42);
  const immediateAnchor=f.rec.anchors.find(item=>item.key==='bilibili:42');
  for (const snapshot of [immediateRoom,immediateAnchor]) {
    assert.equal(snapshot.storageFullStopped,true);
    assert.equal(snapshot.recordingEnabled,false);
    assert.equal(snapshot.recording,false);
  }
  assert.equal(immediateAnchor.enabled,false);
  assert.equal(f.store.get('SELECT COUNT(*) AS count FROM events').count,1); // Only FileOpening committed.
  assert.equal(f.store.session(old.session).status,'waiting');
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',old.id).closed,0);
  f.store.db.exec('DROP TRIGGER fixture_full');
  await f.reopen();
  await f.tick(60000);
  const room=f.rec.roomSnapshots.find(item=>item.roomId===42);
  assert.equal(room.storageFullStopped,true);
  assert.equal(room.recordingEnabled,false);
  assert.deepEqual(f.starts(),[]);
  assert.equal(f.store.session(old.session).status,'finishing');
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',old.id).closed,1);
  const ingest=new Ingestor(f.store);
  try { await ingest.tick(); } finally { ingest.stop(); }
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',old.id).closed,2);
  assert.deepEqual(await fs.readFile(old.path),sample);
  assert.deepEqual((await collect(sourceStream(f.store,old.id,0,1))).bytes,sample);
  f.free=true;
  await f.rec.startRoom(42);
  await f.tick(1);
  assert.deepEqual(f.starts().map(row=>row.token),[incident]);
  assert.equal(f.rec.roomSnapshots.find(item=>item.roomId===42).recording,true);
});

test('原片子目录、原片根目录与素材数据库分别检查，任一磁盘仍不足都不能解锁',async t=>{
  const f=await fixture(t);
  const old=await f.openFile(path.join('room-42','before-full.flv'));
  const incident=f.diskFull();
  await f.tick(1);
  f.free=true;
  const destinations=[path.dirname(old.path),f.rec.directory,f.root];
  for (const blocked of destinations) {
    f.probes.length=0;
    f.spaceByDirectory.set(blocked,false);
    await assert.rejects(f.rec.startRoom(42),/空间|容量/);
    assert.ok(f.probes.includes(blocked));
    assert.deepEqual(f.starts(),[]);
    assert.equal(f.latch.isStopped('bilibili',42),true);
    f.spaceByDirectory.delete(blocked);
  }
  f.probes.length=0;
  await f.rec.startRoom(42);
  for (const directory of destinations) assert.ok(f.probes.includes(directory));
  assert.deepEqual(f.starts().map(row=>row.token),[incident]);
});

for (const status of [409,200]) test('手动恢复遇到第二次磁盘停录，HTTP '+status+' 的旧许可不能恢复新故障',async t=>{
  const f=await fixture(t);
  f.resumeConflictStatus=status;
  const first=f.diskFull();
  await f.tick(1);
  f.free=true;
  let second;
  f.beforeStart=()=>{
    f.beforeStart=null;
    second=f.diskFull();
  };
  await assert.rejects(f.rec.startRoom(42),status===200?/停录/:error=>error.coreStatus===409);
  assert.deepEqual(f.starts().map(row=>row.token),[first]);
  assert.equal(f.latch.isStopped('bilibili',42),true);
  await f.ended(first);
  await f.tick(60000);
  assert.equal(f.rec.roomSnapshots.find(item=>item.roomId===42).storageFullStopped,true);
  await f.rec.startRoom(42);
  assert.deepEqual(f.starts().map(row=>row.token),[first,second]);
  assert.equal(f.latch.isStopped('bilibili',42),false);
});

test('主播与房间状态快照反复读取时使用缓存，轮询更新停录状态',async t=>{
  const f=await fixture(t);
  const incident=f.diskFull();
  await f.ended(incident);
  const probe=t.mock.method(f.rec.roomState.diskLatch,'isStopped');
  for (let i=0;i<100;i++) {
    assert.equal(f.rec.roomSnapshots.find(room=>room.roomId===42).storageFullStopped,true);
    assert.equal(f.rec.anchors.find(anchor=>anchor.key==='bilibili:42').enabled,false);
    assert.equal(f.rec.anchors.find(anchor=>anchor.key==='bilibili:43').recording,true);
  }
  assert.equal(probe.mock.callCount(),0);
  await f.tick(1000);
  assert.ok(probe.mock.callCount()>0);
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DouyinRecorder} from '../server/douyin-recorder.js';
import {XiaohongshuPlatform} from '../server/xiaohongshu-platform.js';
import {FLV_HEADER,Ingestor} from '../server/ingest.js';
import {Store} from '../server/store.js';
import {hasRecordingSpace} from '../server/recording-disk-space.js';
import {flvTag} from './helpers/source-stream-fixture.js';

const media=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(9,0,24,{key:true}),flvTag(9,1000,24,{key:true})]);
const twoGiB=2n*1024n**3n;

async function fixture(t,platform,{code='ENOSPC',failures=1,at='sync',dbCloseFailures=0}={}) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-recorder-space-')));
  const roomInfo={webRid:'123',roomId:'456',name:'空间测试',streaming:true,stream:{url:'https://fixture.invalid/live.flv'}};
  const f={now:Date.now(),attempts:0,checks:[],available:0n,dbAvailable:twoGiB,failures,roomInfo};
  const open=fs.open.bind(fs);
  t.mock.method(fs,'open',async(file,flags,...args)=>{
    const video=file.startsWith(root+path.sep) && file.endsWith('.flv') && flags==='wx';
    function fail() {--f.failures;throw Object.assign(new Error(code),{code});}
    if (video && at==='open' && f.failures) fail();
    const handle=await open(file,flags,...args);
    if (video && at==='write') {
      const write=handle.write.bind(handle);
      const cutoff=FLV_HEADER.length+flvTag(9,0,24,{header:true}).length+flvTag(9,0,24,{key:true}).length;
      let written=0;
      handle.write=async(bytes,offset,length,position)=>{
        if(f.failures && written>=cutoff) fail();
        const size=f.failures ? Math.min(length,cutoff-written) : length;
        const result=await write(bytes,offset,size,position);
        written+=result.bytesWritten;
        return result;
      };
    }
    if (video && at==='sync') {
      const sync=handle.sync.bind(handle);
      handle.sync=async()=>{if(f.failures>0)fail();await sync();};
    }
    return handle;
  });
  t.mock.method(fs,'statfs',async directory=>{
    assert.ok(directory===root || directory===path.join(root,'originals',platform,'123'));
    f.checks.push(directory);
    await f.onCheck?.();
    return {bavail:directory===root?f.dbAvailable:f.available,bsize:1n};
  });
  function init() {
    f.store=new Store(root);
    const run=f.store.run.bind(f.store);
    t.mock.method(f.store,'run',(sql,...params)=>{
      if(dbCloseFailures && sql.startsWith('UPDATE sources SET closed=MAX(closed,?),error=?')){
        dbCloseFailures--;throw Object.assign(Error('database full'),{errcode:13});
      }
      return run(sql,...params);
    });
    const settings={chat:{start(){},async stop(){},async close(){}},streamUrl:x=>x,
      now:()=>f.now,pollMs:3600000,resolver:{async room(){return roomInfo;}},
      request:async()=>{f.attempts++;return new Response(media);}};
    f.rec=platform==='douyin'?new DouyinRecorder(f.store,settings):new XiaohongshuPlatform(f.store,{xiaohongshu:{...settings,session:{}}}).core;
    f.rec.start();
  }
  t.after(async()=>{await f.rec.close();f.store.close();await fs.rm(root,{recursive:true,force:true});});
  init();
  await f.rec.add({webRid:'123'});f.room=f.rec.room('123');await f.room.active;
  f.first=f.room.session && f.store.sources(f.room.session)[0];
  f.poll=async elapsed=>{f.now+=elapsed;await f.rec.poll(true);await f.room.active;};
  f.restart=async()=>{await f.rec.close();f.store.close();init();f.room=f.rec.entries.get('123');await f.rec.poll();await f.room?.active;};
  return f;
}

for (const at of ['open','write']) {
  test('原片 '+at+' 期间满盘后续录，已收到的原片数据不被重写',async t=>{
    const f=await fixture(t,'douyin',{at});
    const before=f.first && await fs.readFile(f.first.path);
    assert.equal(f.room.diskWait,true);
    if(at==='write'){
      assert.ok(before.length>13 && before.length<media.length);
      assert.deepEqual(before,media.subarray(0,before.length));
    }else assert.equal(f.first,undefined);
    f.available=twoGiB;await f.poll(30000);assert.equal(f.attempts,2);
    const sources=f.store.sources(f.room.session);
    assert.deepEqual(await fs.readFile(sources.at(-1).path),media);
    if(f.first)assert.deepEqual(await fs.readFile(f.first.path),before);
  });
}

for(const [platform,code] of [['douyin','ENOSPC'],['xiaohongshu','EDQUOT']]){
  test(platform+' 满盘后仅在原片卷和素材库恢复余量时续录，保留本场原片及索引',async t=>{
    const f=await fixture(t,platform,{code});
    assert.equal(f.room.diskWait,true);
    assert.match(f.rec.rooms[0].recordingHealth.message,/空间/);
    assert.equal(f.store.session(f.room.session).status,'waiting');
    assert.equal(f.first.closed,1);
    assert.deepEqual(await fs.readFile(f.first.path),media);
    await f.poll(29000);assert.equal(f.attempts,1);assert.equal(f.checks.length,0);
    await f.poll(1000);assert.equal(f.checks.length,1);assert.equal(f.attempts,1);
    f.available=twoGiB;f.dbAvailable=twoGiB-1n;
    await f.poll(59999);assert.equal(f.checks.length,1);
    await f.poll(1);assert.equal(f.attempts,1);
    f.dbAvailable=twoGiB;
    await f.poll(120000);assert.equal(f.attempts,2);assert.equal(f.room.diskWait,false);
    const sources=f.store.sources(f.room.session);
    assert.equal(sources.length,2);assert.notEqual(sources[1].path,sources[0].path);
    for(const source of sources)assert.deepEqual(await fs.readFile(source.path),media);
    const ingest=new Ingestor(f.store);await ingest.tick();
    assert.ok(f.store.sources(f.room.session).every(row=>row.closed===2 && !row.error));
  });
}

test('持续配额限制但文件系统报告空间充足时也会退避，重启仍检查空间',async t=>{
  const f=await fixture(t,'douyin',{code:'EDQUOT',failures:2});
  f.available=twoGiB;await f.poll(30000);assert.equal(f.attempts,2);
  await f.poll(59000);assert.equal(f.attempts,2);
  f.available=0n;await f.restart();
  assert.equal(f.room.diskWait,true);assert.equal(f.attempts,2);
  f.available=twoGiB;await f.poll(30000);assert.equal(f.attempts,3);
});

test('SQLite 同时写满时先补完原分段的封口事务，再启动下一段',async t=>{
  const f=await fixture(t,'douyin',{dbCloseFailures:1});
  assert.equal(f.first.closed,0);
  assert.equal(f.room.diskWait,true);
  f.available=twoGiB;await f.poll(30000);
  assert.equal(f.attempts,2);
  assert.equal(f.room.pendingSourceClose,null);
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',f.first.id).closed,1);
  assert.deepEqual(await fs.readFile(f.first.path),media);
});

test('核对可用空间过程中用户停止，后续轮询和重启都不会恢复该监控',async t=>{
  const f=await fixture(t,'xiaohongshu');f.available=twoGiB;
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  f.onCheck=()=>{started.resolve();return release.promise;};
  const checking=f.poll(30000);await started.promise;
  const stopping=f.rec.stopRoom('123');release.resolve();await Promise.all([checking,stopping]);
  assert.equal(f.attempts,1);assert.equal(f.rec.rooms[0].recordingHealth,null);
  await f.poll(600000);await f.restart();assert.equal(f.attempts,1);
});

test('原片普通 EIO 继续阻断，腾出空间不会触发试录',async t=>{
  const f=await fixture(t,'douyin',{code:'EIO'});f.available=twoGiB;
  assert.equal(f.room.blocked,true);assert.equal(f.room.diskWait,false);
  await f.poll(600000);assert.equal(f.checks.length,0);assert.equal(f.attempts,1);
});

test('房间目录尚未建成时沿父目录核对原片卷，查询被拒绝时继续等候',async t=>{
  const queries=[],room=path.resolve('/fixture/originals/room');
  t.mock.method(fs,'statfs',async file=>{
    queries.push(file);
    if(file===room)throw Object.assign(new Error('missing'),{code:'ENOENT'});
    return {bavail:twoGiB,bsize:1n};
  });
  assert.equal(await hasRecordingSpace(room),true);assert.deepEqual(queries,[room,path.dirname(room)]);
  fs.statfs.mock.mockImplementation(async()=>{throw Object.assign(new Error('denied'),{code:'EACCES'});});
  assert.equal(await hasRecordingSpace(room),false);
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DouyinRecorder} from '../server/douyin-recorder.js';
import {DouyinPlatform} from '../server/douyin-platform.js';
import {XiaohongshuPlatform} from '../server/xiaohongshu-platform.js';
import {FLV_HEADER,Ingestor} from '../server/ingest.js';
import {Store} from '../server/store.js';
import {hasRecordingSpace} from '../server/recording-disk-space.js';
import {flvTag} from './helpers/source-stream-fixture.js';

const media=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(9,0,24,{key:true}),flvTag(9,1000,24,{key:true})]);
const twoGiB=2n*1024n**3n;

async function fixture(t,platform,{code='ENOSPC',failures=1,at='sync',dbCloseFailures=0,denyTrim=false,denyStopSetting=false}={}) {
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
      if(denyTrim)handle.truncate=async()=>{throw Object.assign(Error('readonly'),{code:'EROFS'});};
      const cutoff=FLV_HEADER.length+flvTag(9,0,24,{header:true}).length+flvTag(9,0,24,{key:true}).length+7;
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
    if (video && at==='close') {
      const close=handle.close.bind(handle);handle.close=async()=>{await close();if(f.failures>0)fail();};
    }
    if (file.endsWith('.xml') && flags==='wx+' && at==='xml') {
      handle.sync=async()=>{if(f.failures>0)fail();};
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
    const setting=f.store.setting.bind(f.store);
    t.mock.method(f.store,'setting',(key,...args)=>{
      if(denyStopSetting && key===platform+'-rooms' && args[0]?.some?.(r=>r.storageFullStopped))throw Object.assign(Error('database full'),{errcode:13});
      return setting(key,...args);
    });
    const run=f.store.run.bind(f.store);
    t.mock.method(f.store,'run',(sql,...params)=>{
      if(dbCloseFailures && sql.startsWith('UPDATE sources SET closed=MAX(closed,?),error=?')){
        dbCloseFailures--;throw Object.assign(Error('database full'),{errcode:13});
      }
      return run(sql,...params);
    });
    const settings={chat:{start(){},async stop(){},async close(){}},streamUrl:x=>x,
      now:()=>f.now,pollMs:3600000,resolver:{async room(){if(f.networkLost)throw Error('offline');return roomInfo;}},
      request:async()=>{f.attempts++;return new Response(media);}};
    f.rec=platform==='douyin'?new DouyinRecorder(f.store,settings):new XiaohongshuPlatform(f.store,{xiaohongshu:{...settings,session:{}}}).core;
    f.rec.start();
  }
  t.after(async()=>{await f.rec.close();f.store.close();await fs.rm(root,{recursive:true,force:true});});
  init();
  await f.rec.add({webRid:'123'});f.room=f.rec.room('123');await f.room.active;
  f.first=f.store.get('SELECT * FROM sources ORDER BY rowid LIMIT 1');
  f.poll=async elapsed=>{f.now+=elapsed;await f.rec.poll(true);await f.room.active;};
  f.restart=async()=>{await f.rec.close();f.store.close();init();f.room=f.rec.entries.get('123');await f.rec.poll();await f.room?.active;};
  return f;
}

for(const [platform,code,at] of [
  ['douyin','ENOSPC','open'],['douyin','ENOSPC','write'],
  ['xiaohongshu','EDQUOT','sync'],['xiaohongshu','ENOSPC','close'],
]) {
  test(platform+' 原片 '+at+' 满盘后持久停录，腾出空间、重启、切换自动监控均不会重新开流',async t=>{
    const f=await fixture(t,platform,{code,at});
    const before=f.first && await fs.readFile(f.first.path);
    assert.equal(f.rec.rooms[0].storageFullStopped,true);
    assert.equal(f.rec.rooms[0].recordingEnabled,false);
    assert.equal(f.rec.rooms[0].recordingHealth,null);
    assert.match(f.rec.rooms[0].error,/手动开始/);
    if(f.first) {
      assert.equal(f.store.session(f.first.session).status,'finishing');
      assert.equal(f.first.closed,1);
      assert.ok(before.length>13);
      if(at==='write')assert.equal(before.length,media.length-flvTag(9,1000,24,{key:true}).length);
      assert.deepEqual(before,media.subarray(0,before.length));
      const ingest=new Ingestor(f.store);await ingest.tick();
      assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',f.first.id).closed,2);
    }
    f.available=twoGiB;await f.poll(3600000);assert.equal(f.attempts,1);
    assert.equal(f.checks.length,0);
    await f.restart();
    if(!f.room){await f.rec.add({webRid:'123'});f.room=f.rec.room('123');}
    assert.equal(f.room.storageFullStopped,true);
    await f.rec.setAuto('123',false);await f.rec.setAuto('123',true);await f.poll(3600000);
    assert.equal(f.attempts,1);assert.equal(f.checks.length,0);
    f.available=twoGiB-1n;await assert.rejects(f.rec.startRoom('123'),/2 GiB/);
    f.available=twoGiB;f.dbAvailable=twoGiB-1n;await assert.rejects(f.rec.startRoom('123'),/2 GiB/);
    assert.equal(f.attempts,1);assert.equal(f.room.storageFullStopped,true);
    f.dbAvailable=twoGiB;await f.rec.startRoom('123');await f.room.active;
    assert.equal(f.attempts,2);assert.equal(f.room.storageFullStopped,false);
    const recent=f.store.get('SELECT * FROM sources ORDER BY rowid DESC LIMIT 1');
    assert.deepEqual(await fs.readFile(recent.path),media);
    if (f.first){assert.notEqual(recent.session,f.first.session);assert.deepEqual(await fs.readFile(f.first.path),before);}
  });
}

test('仅有额外确认的部分尾包在截断被拒时留在原片，仍持久停录',async t=>{
  const f=await fixture(t,'douyin',{at:'write',denyTrim:true});
  const expected=media.length-flvTag(9,1000,24,{key:true}).length+7;
  assert.equal(f.room.storageFullStopped,true);
  assert.deepEqual(await fs.readFile(f.first.path),media.subarray(0,expected));
});

test('SQLite 无法登记满盘也可在重启后阻止试录',async t=>{
  const f=await fixture(t,'douyin',{denyStopSetting:true});
  assert.equal(f.store.setting('douyin-rooms')[0].storageFullStopped,undefined);
  f.available=twoGiB;await f.restart();await f.poll(3600000);
  assert.equal(f.attempts,1);assert.equal(f.room.storageFullStopped,true);
});

test('SQLite 同时写满且平台随后断网，恢复空间后仍只补交封口事务',async t=>{
  const f=await fixture(t,'douyin',{dbCloseFailures:1});
  assert.equal(f.first.closed,0);assert.equal(f.room.storageFullStopped,true);
  f.available=twoGiB;f.networkLost=true;await f.poll(3600000);
  assert.equal(f.attempts,1);assert.equal(f.room.pendingSourceClose,null);
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',f.first.id).closed,1);
  assert.deepEqual(await fs.readFile(f.first.path),media);
});

test('核对可用空间过程中用户停止，已发出的手动恢复不能复活房间',async t=>{
  const f=await fixture(t,'douyin');f.available=twoGiB;
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  f.onCheck=()=>{started.resolve();return release.promise;};
  const resume=f.rec.startRoom('123');await started.promise;
  const stop=f.rec.stopRoom('123');release.resolve();await stop;
  await assert.rejects(resume,/操作已变化/);
  await f.poll(3600000);assert.equal(f.attempts,1);assert.equal(f.room.storageFullStopped,true);
});

test('只有弹幕文件写满时正常完结原片，未设置磁盘停录保护',async t=>{
  const f=await fixture(t,'douyin',{at:'xml'});
  assert.equal(f.room.storageFullStopped,false);assert.match(f.room.chatError,/弹幕/);
  assert.equal(f.first.closed,1);assert.deepEqual(await fs.readFile(f.first.path),media);
});

test('原片普通 EIO 保留原有错误处理，不会误报满盘',async t=>{
  const f=await fixture(t,'douyin',{code:'EIO'});f.available=twoGiB;
  assert.equal(f.room.blocked,true);assert.equal(f.room.storageFullStopped,false);
  await f.poll(600000);assert.equal(f.checks.length,0);assert.equal(f.attempts,1);
});

for (const platform of ['douyin','xiaohongshu']) {
  test(platform+' 同一主播更换房间号并重启后仍然停录；只能从主播卡片手动解锁',async t=>{
    const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-anchor-disk-stop-')));
    const uid=platform==='douyin'?'42':'0123456789abcdef01234567';
    let store,adapter,attempts=0,fail=true;
    const metadata={webRid:'123',roomId:'123',ownerId:uid,name:'主播',streaming:true,stream:{url:'https://fixture.invalid/only.flv'}};
    const open=fs.open.bind(fs);
    t.mock.method(fs,'open',async(file,flags,...args)=>{
      const h=await open(file,flags,...args);
      if(fail && file.endsWith('.flv') && flags==='wx')h.sync=async()=>{throw Object.assign(Error('no space'),{code:'ENOSPC'});};
      return h;
    });
    t.mock.method(fs,'statfs',async()=>({bavail:twoGiB,bsize:1n}));
    const resolver={async room(){return metadata;}};
    const settings={resolver,chat:{start(){},async stop(){},async close(){}},pollMs:3600000,streamUrl:x=>x,request:async()=>{attempts++;return new Response(media);}};
    function boot() {
      store=new Store(root);
      adapter=platform==='douyin'?new DouyinPlatform(store,{douyin:settings,douyinFollow:{discovery:{async observe(){return {state:'self-live',metadata};}}}})
        :new XiaohongshuPlatform(store,{xiaohongshu:{...settings,session:{async close(){}}}});
      adapter.core.start();
    }
    async function attach() {
      if(platform==='douyin'){
        const target=adapter.following.register({uid,name:metadata.name,ownWebRid:metadata.webRid},{enabled:true});
        await adapter.following.check(target,{state:'self-live',metadata});
      }else{
        const target=adapter.targets.get(uid)??{uid,name:metadata.name,enabled:true};
        await adapter.attach(target,metadata);
      }
      await adapter.core.poll(true);await adapter.core.entries.get(metadata.webRid)?.active;
    }
    async function close(){await adapter.close();store.close();}
    boot();t.after(async()=>{await close();await fs.rm(root,{recursive:true,force:true});});
    await attach();assert.equal(attempts,1);
    assert.equal(adapter.anchors.find(a=>a.uid===uid).storageFullStopped,true);
    await close();metadata.webRid='789';metadata.roomId='789';fail=false;boot();
    await attach();assert.equal(attempts,1);
    assert.equal(adapter.anchors.find(a=>a.uid===uid).storageFullStopped,true);
    await adapter.anchorAction(platform+'-user:'+uid,'start',{});await attach();
    assert.equal(attempts,2);assert.equal(adapter.anchors.find(a=>a.uid===uid).storageFullStopped,false);
  });
}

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

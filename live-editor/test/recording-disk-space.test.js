import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {readdirSync,renameSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DouyinRecorder} from '../server/douyin-recorder.js';
import {DouyinPlatform} from '../server/douyin-platform.js';
import {XiaohongshuPlatform} from '../server/xiaohongshu-platform.js';
import {FLV_HEADER,Ingestor} from '../server/ingest.js';
import {Store} from '../server/store.js';
import {hasRecordingSpace, OriginalDiskSpaceGuard} from '../server/recording-disk-space.js';
import {flvTag} from './helpers/source-stream-fixture.js';

const media=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(9,0,24,{key:true}),flvTag(9,1000,24,{key:true})]);
const twoGiB=2n*1024n**3n;
const reserve=256n*1024n**2n;

async function fixture(t,platform,{code='ENOSPC',failures=1,at='sync',dbCloseFailures=0,denyTrim=false,denyStopSetting=false,available=twoGiB,onCheck,stream=media,failRegistration,replaceDuringRegistration=false}={}) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-recorder-space-')));
  const roomInfo={webRid:'123',roomId:'456',name:'空间测试',streaming:true,stream:{url:'https://fixture.invalid/live.flv'}};
  const directory=path.join(root,'originals',platform,'123');
  const f={now:Date.now(),attempts:0,checks:[],available,dbAvailable:twoGiB,failures,roomInfo,onCheck,directory,failRegistration};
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
    await f.onCheck?.(f);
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
      if(f.failRegistration && sql.startsWith(f.failRegistration)){
        if(replaceDuringRegistration){
          const name=readdirSync(directory).find(name=>name.endsWith('.flv'));
          const file=path.join(directory,name);
          renameSync(file,file+'.moved');
          writeFileSync(file,'a different file with the same name');
        }
        throw Object.assign(Error('database full'),{errcode:13});
      }
      if(dbCloseFailures && sql.startsWith('UPDATE sources SET closed=MAX(closed,?),error=?')){
        dbCloseFailures--;throw Object.assign(Error('database full'),{errcode:13});
      }
      return run(sql,...params);
    });
    const settings={chat:{start(){},async stop(){},async close(){}},streamUrl:x=>x,
      now:()=>f.now,pollMs:3600000,resolver:{async room(){if(f.networkLost)throw Error('offline');return roomInfo;}},
      request:async()=>{f.attempts++;return new Response(stream);}};
    f.rec=platform==='douyin'?new DouyinRecorder(f.store,settings):new XiaohongshuPlatform(f.store,{xiaohongshu:{...settings,session:{}}}).core;
    f.rec.start();
  }
  t.after(async()=>{await f.rec.close();f.store.close();await fs.rm(root,{recursive:true,force:true});});
  init();
  await f.rec.add({webRid:'123'});f.room=f.rec.room('123');await f.room.active;
  f.first=f.store.get('SELECT * FROM sources ORDER BY rowid LIMIT 1');
  f.captureChecks=f.checks.splice(0);
  f.poll=async elapsed=>{f.now+=elapsed;await f.rec.poll(true);await f.room.active;};
  f.restart=async()=>{await f.rec.close();f.store.close();init();f.room=f.rec.entries.get('123');await f.rec.poll();await f.room?.active;};
  return f;
}

for (const platform of ['douyin','xiaohongshu']) {
  test(platform+' 原片卷剩余 256 MiB 时在建片前停录，重启后只接受显式手动恢复',async t=>{
    const f=await fixture(t,platform,{available:reserve,failures:0});
    assert.equal(f.first,undefined);
    assert.equal(f.room.storageFullStopped,true);
    assert.equal(f.captureChecks.length,1);
    assert.ok(f.captureChecks[0].endsWith(path.join('originals',platform,'123')));
    f.available=twoGiB;await f.restart();
    if(!f.room){await f.rec.add({webRid:'123'});f.room=f.rec.room('123');}
    await f.poll(3600000);
    assert.equal(f.room.storageFullStopped,true);assert.equal(f.attempts,1);
    f.available=twoGiB-1n;await assert.rejects(f.rec.startRoom('123'),/2 GiB/);
    f.available=twoGiB;await f.rec.startRoom('123');await f.room.active;
    assert.equal(f.room.storageFullStopped,false);
    assert.deepEqual(await fs.readFile(f.store.get('SELECT path FROM sources').path),media);
  });
}

test('单次接收超过 8 MiB 时在同批完整标签之间重新核对空间，随后仍可建立索引',async t=>{
  const packets=[FLV_HEADER,flvTag(9,0,24,{header:true})];
  for(let n=0;n<10;n++)packets.push(flvTag(9,n*1000,1024**2,{key:true}));
  const f=await fixture(t,'douyin',{stream:Buffer.concat(packets),failures:0,onCheck(f){
    if(f.checks.length===2)f.available=reserve;
  }});
  assert.equal(f.captureChecks.length,2);
  assert.equal(f.room.storageFullStopped,true);assert.equal(f.first.closed,1);
  assert.deepEqual(await fs.readFile(f.first.path),Buffer.concat(packets.slice(0,10)));
  const ingest=new Ingestor(f.store);await ingest.tick();
  assert.equal(f.store.get('SELECT closed FROM sources WHERE id=?',f.first.id).closed,2);
});

test('已知下一个标签刚好会触及预留线时停在前一个完整标签末尾',async t=>{
  const first=media.subarray(0,media.length-flvTag(9,1000,24,{key:true}).length);
  const f=await fixture(t,'xiaohongshu',{available:reserve+BigInt(media.length),failures:0,onCheck(f){
    if(f.checks.length===2)f.available-=BigInt(first.length);
  }});
  assert.equal(f.captureChecks.length,2);
  assert.equal(f.room.storageFullStopped,true);assert.equal(f.first.closed,1);
  assert.deepEqual(await fs.readFile(f.first.path),first);
});

test('临近预留线时释放了空间，再查实际原片卷后保留全部标签',async t=>{
  const f=await fixture(t,'douyin',{available:reserve+BigInt(media.length),failures:0,onCheck(f){
    if(f.checks.length===2)f.available=twoGiB;
  }});
  assert.equal(f.captureChecks.length,2);
  assert.equal(f.room.storageFullStopped,false);
  assert.deepEqual(await fs.readFile(f.first.path),media);
});

test('写完最后一个完整标签仍比预留线多一字节，整份原片正常收尾',async t=>{
  const f=await fixture(t,'douyin',{available:reserve+BigInt(media.length)+1n,failures:0});
  assert.equal(f.captureChecks.length,1);assert.equal(f.room.storageFullStopped,false);
  assert.deepEqual(await fs.readFile(f.first.path),media);
});

test('空间查询失败不影响原片，失效查询按时间和字节数限频',async t=>{
  const f=await fixture(t,'xiaohongshu',{failures:0,onCheck(){throw Object.assign(Error('denied'),{code:'EACCES'});}});
  assert.equal(f.captureChecks.length,1);assert.equal(f.room.storageFullStopped,false);
  assert.deepEqual(await fs.readFile(f.first.path),media);
  const guard=new OriginalDiskSpaceGuard(f.captureChecks[0],()=>f.now);
  const signal=new AbortController().signal;
  await guard.check(0,13,signal);
  f.now+=1999;assert.equal(guard.due(8*1024**2-1,4096),false);
  f.now++;assert.equal(guard.due(0,4096),true);
  await guard.check(0,4096,signal);
  assert.equal(guard.due(8*1024**2,4096),true);
  f.onCheck=()=>{f.available=reserve;};
  await assert.rejects(guard.check(8*1024**2,4096,signal),{code:'RECORDING_LOW_SPACE'});
});

test('正在录制的目录消失时不使用父目录的空间误判当前打开的原片',async t=>{
  const room=path.resolve('/fixture/originals/room'),queries=[];
  t.mock.method(fs,'statfs',async directory=>{
    queries.push(directory);
    if(directory===room)throw Object.assign(Error('missing'),{code:'ENOENT'});
    return {bavail:0n,bsize:4096n};
  });
  const guard=new OriginalDiskSpaceGuard(room,Date.now);
  await guard.check(0,13,new AbortController().signal);
  assert.deepEqual(queries,[room]);
});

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

for(const point of ['INSERT OR IGNORE INTO sessions','INSERT INTO sources','INSERT INTO source_storage']){
  test('SQLite 写满发生在 '+point+' 时回滚会话及来源，重启后手动恢复录制',async t=>{
    const f=await fixture(t,'douyin',{failures:0,failRegistration:point});
    assert.equal(f.first,undefined);assert.equal(f.store.sessions().length,0);
    assert.deepEqual(await fs.readdir(f.directory),[]);
    assert.equal(f.room.storageFullStopped,true);assert.match(f.room.error,/素材数据库空间不足/);
    f.failRegistration=null;
    await f.restart();await f.poll(3600000);
    assert.equal(f.attempts,1);assert.equal(f.store.sessions().length,0);
    await f.rec.startRoom('123');await f.room.active;
    assert.equal(f.attempts,2);
    const [saved]=f.store.all('SELECT * FROM sources');
    assert.deepEqual(await fs.readFile(saved.path),media);
  });
}

test('开录登记失败时保留既有录像，并在空间恢复后结算会话',async t=>{
  const f=await fixture(t,'douyin',{failures:0});
  f.failRegistration='INSERT INTO sources';
  await f.poll(5000);
  assert.equal(f.attempts,2);assert.equal(f.room.storageFullStopped,true);
  assert.equal(f.store.sessions().length,1);
  assert.equal(f.store.sources(f.first.session).length,1);
  assert.deepEqual(await fs.readFile(f.first.path),media);
  f.failRegistration=null;
  await f.poll(3600000);
  assert.equal(f.attempts,2);assert.equal(f.store.session(f.first.session).status,'finishing');
});

test('回收未开录文件时用打开的句柄核对同名替代文件',async t=>{
  const f=await fixture(t,'douyin',{failures:0,failRegistration:'INSERT INTO sources',replaceDuringRegistration:true});
  const names=await fs.readdir(f.directory);
  assert.equal(names.length,2);
  const replacement=names.find(name=>name.endsWith('.flv'));
  assert.equal(await fs.readFile(path.join(f.directory,replacement),'utf8'),'a different file with the same name');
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

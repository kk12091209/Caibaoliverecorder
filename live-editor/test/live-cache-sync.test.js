import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {RenderCache} from '../server/render-cache.js';
import {syncLiveStaging,liveIndexSyncPath} from '../server/live-index-sync.js';
import {minimalMp4} from './helpers/mp4-fixture.js';

test('missing, unsupported and external staging retain full sync, real failures are never a fallback',async()=>{
  let full=0,ordered=0;
  const file={fd:24,stat:async()=>({dev:10n}),sync:async()=>{full++;}};
  const stage=async()=>{ordered++;return 1;};
  for(const system of [null,{device:'10'},{device:'17',stage},{device:'10',stage}])
    await syncLiveStaging(file,system);
  assert.equal(full,4);assert.equal(ordered,1);
  await assert.rejects(syncLiveStaging(file,{device:'10',stage:async()=>-os.constants.errno.EIO}),{code:'EIO'});
  assert.equal(full,4);
});

const nativeTest=process.platform==='darwin'&&existsSync(liveIndexSyncPath())?test:test.skip;
nativeTest('only unpublished live cache files may share the manifest flush, cancellation and failures never count',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cache-order-'));
  const cache=new RenderCache(dir,{minFreeBytes:0});
  t.after(async()=>{await cache.close();await fs.rm(dir,{recursive:true,force:true});});
  const spec=name=>({sessionId:'recording',sourceId:name,startMs:0,endMs:30000,
    sourceFingerprint:'a'.repeat(64),profileHash:'b'.repeat(64),assHash:'c'.repeat(64),version:1});
  const native=createRequire(import.meta.url)(liveIndexSyncPath()),stage=native.stage;
  const names=new Map(),calls=[],open=fs.open.bind(fs);
  let mode,gate;
  t.mock.method(fs,'open',async(file,...args)=>{
    const handle=await open(file,...args);
    if(args[0]!=='wx'||!String(file).includes('render-cache'))return handle;
    const key=path.basename(file),full=handle.sync.bind(handle);
    names.set(handle.fd,key);
    handle.sync=async()=>{
      calls.push('full '+key);
      if(key==='manifest.json'&&mode==='block'){gate.entered.resolve();await gate.resume.promise;}
      if(key==='manifest.json'&&mode==='manifest')throw Object.assign(Error('failure'),{code:'EIO'});
      return full();
    };
    return handle;
  });
  t.mock.method(native,'stage',async fd=>{
    const key=names.get(fd);
    calls.push('order '+key);
    if(key==='video.mp4'&&mode==='space')return -os.constants.errno.ENOSPC;
    if(key==='owner.json'&&mode==='owner')return -os.constants.errno.EIO;
    if(mode==='cancel')gate.abort();
    return stage(fd);
  });
  const render=file=>fs.writeFile(file,minimalMp4);
  const run=(name,options={})=>cache.build(spec(name),render,{liveStaging:true,...options});
  mode='normal';
  const ordinary=await run('closed',{liveStaging:false});
  ordinary.release();
  assert.deepEqual(calls.splice(0),['full owner.json','full video.mp4','full manifest.json']);
  mode='block';gate={entered:Promise.withResolvers(),resume:Promise.withResolvers()};
  const job=run('live');
  await Promise.race([gate.entered.promise,job.then(()=>assert.fail('published before sync'))]);
  try{
    assert.equal(await cache.acquire(spec('live')),null);
    assert.deepEqual(calls.splice(0),['order owner.json','order video.mp4','full manifest.json']);
  }finally{gate.resume.resolve();}
  (await job).release();
  const ready=await cache.acquire(spec('live'));assert.ok(ready);ready.release();
  for(const [name,code] of [['space','PREP_SPACE'],['owner','EIO'],['manifest','EIO'],['cancel','PREP_CANCELLED']]){
    mode=name;gate=new AbortController();
    await assert.rejects(run(name,{signal:gate.signal}),{code});
    assert.equal(await cache.acquire(spec(name)),null,name);
    assert.equal(cache.reserved,0);
  }
  calls.length=0;mode='pending';
  await assert.rejects(run('pending',{verifySource:async()=>({pending:true})}),{code:'PREP_PENDING'});
  assert.deepEqual(calls,['order owner.json','full pending.json']);
  assert.equal(await cache.acquire(spec('pending')),null);
  await cache.close();
  const reopened=new RenderCache(dir,{minFreeBytes:0});
  try{
    const lease=await reopened.acquire(spec('live'));
    assert.ok(lease);lease.release();
    for(const name of ['space','owner','manifest','cancel','pending'])
      assert.equal(await reopened.acquire(spec(name)),null,name);
  }finally{await reopened.close();}
});

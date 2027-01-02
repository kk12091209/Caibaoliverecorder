import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import sync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { TemporaryWorkspaces } from '../server/temp-workspaces.js';
import { Media } from '../server/media.js';

const name='.bili-temp-owner.json';
const marker=async dir=>JSON.parse(await fs.readFile(path.join(dir,name),'utf8'));
async function fixture(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'caibo-live-owner-'));
  const media=new Media({root},{ffmpeg:process.env.FFMPEG_PATH||'ffmpeg',ffprobe:process.env.FFPROBE_PATH||'ffprobe'});
  media.isRecording=()=>true;
  const manager=media.temporaryWorkspaces;
  const dir=await manager.create('bili-export-','unit');
  const live=run=>media.preparationContext.run({live:true,stages:{}},run);
  const encode=(signal,extra=[])=>live(()=>media.process(['-f','lavfi','-i','color=size=160x90:rate=30',
    ...extra,'-an','-c:v','libx264','-threads','1','-y','final.mp4'],{background:true,cwd:dir,signal}));
  t.after(async()=>{
    media.close();await media.waitForSaves();await media.renderCache.close();
    await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  });
  return {dir,manager,media,live,encode};
}
function holdFlush(t,manager,which){
  const opened=Promise.withResolvers(),resume=Promise.withResolvers();
  const flush=manager.syncLiveMarker.bind(manager);
  let calls=0;
  t.mock.method(manager,'syncLiveMarker',async file=>{
    if(++calls===which){opened.resolve();await resume.promise;}
    return flush(file);
  });
  t.after(()=>resume.resolve());
  return {opened:opened.promise,resume:resume.resolve};
}

test('a live workspace keeps durable pending and PID ownership through close, including fast child exit',async t=>{
  const {dir,manager}=await fixture(t),gate=holdFlush(t,manager,2);
  const other=new TemporaryWorkspaces(manager.root,{processAlive:()=>false});
  const child=new EventEmitter();child.pid=process.pid;
  const running=manager.withLiveSpawn(dir,async register=>{
    assert.equal((await marker(dir)).pendingSpawns,1);
    const published=register(child);
    child.emit('close',0);
    await published;
    const live=await marker(dir);
    assert.deepEqual(live.childPids,[process.pid]);assert.equal(live.pendingSpawns,0);
    return 42;
  });
  await gate.opened;
  assert.equal((await marker(dir)).pendingSpawns,1);
  assert.equal(await other.remove(dir,await marker(dir)),false);
  assert.throws(()=>manager.beforeSpawn(dir),/使用/);
  await assert.rejects(manager.withLiveSpawn(dir,()=>{}),/使用/);
  await assert.rejects(manager.retain(dir,'other'),/使用/);
  gate.resume();assert.equal(await running,42);
  const done=await marker(dir);
  assert.equal(done.pendingSpawns,0);assert.deepEqual(done.childPids,[]);
  assert.equal(await manager.finish(dir),true);
});

test('a delayed initial flush yields the event loop and a cancelled grant cannot start FFmpeg',async t=>{
  const {dir,manager,media,encode}=await fixture(t),gate=holdFlush(t,manager,1);
  const controller=new AbortController(),spawn=t.mock.method(media,'spawnTracked');
  const result=assert.rejects(encode(controller.signal,['-frames:v','2']),{name:'AbortError'});
  await gate.opened;await wait(10);controller.abort();
  assert.equal(spawn.mock.callCount(),0);
  gate.resume();await result;
  assert.equal(spawn.mock.callCount(),0);assert.equal(media.children.size,0);
  assert.equal((await marker(dir)).pendingSpawns,0);assert.equal(await manager.finish(dir),true);
});

test('cleanup requested during reservation cannot remove a workspace or start a child behind it',async t=>{
  const {dir,manager}=await fixture(t),gate=holdFlush(t,manager,1);
  const task=assert.rejects(manager.withLiveSpawn(dir,()=>assert.fail('late spawn')),/已结束/);
  await gate.opened;assert.equal(await manager.finish(dir),false);
  assert.equal((await marker(dir)).pendingSpawns,0);
  gate.resume();await task;
  await assert.rejects(fs.stat(dir),{code:'ENOENT'});
});

test('a replaced owner is never overwritten or removed while the asynchronous flush is in flight',async t=>{
  const {dir,manager}=await fixture(t),gate=holdFlush(t,manager,1);
  const task=assert.rejects(manager.withLiveSpawn(dir,()=>assert.fail('unowned spawn')),/变化/);
  await gate.opened;
  const outsider=JSON.stringify({...await marker(dir),token:'00000000-0000-4000-8000-000000000001'});
  await fs.writeFile(path.join(dir,name),outsider);
  gate.resume();await task;
  assert.equal(await fs.readFile(path.join(dir,name),'utf8'),outsider);
  assert.equal(await manager.finish(dir),false);
  assert.equal(await fs.readFile(path.join(dir,name),'utf8'),outsider);
});

test('a failed live PID flush stops the real child, releases its reservation and preserves the disk error',{timeout:15000},async t=>{
  const {dir,manager,media,encode}=await fixture(t);
  const write=manager.writeLiveMarker.bind(manager);
  manager.writeLiveMarker=async(state,data)=>{
    if(data.childPids.length)throw Object.assign(Error('test disk pressure'),{code:'ENOSPC'});
    await write(state,data);
  };
  await assert.rejects(encode(undefined,['-t','120']),{code:'ENOSPC'});
  assert.equal(media.children.size,0);assert.equal(media.backgroundChildren.size,0);
  const done=await marker(dir);
  assert.equal(done.pendingSpawns,0);assert.deepEqual(done.childPids,[]);
  assert.equal(await manager.finish(dir),true);
});

test('live FFmpeg and FFprobe use asynchronous marker flushes and retained exports keep ordinary tracking',async t=>{
  const {dir,manager,media,encode,live}=await fixture(t);
  const stage=t.mock.method(manager,'syncLiveMarker');
  const write=t.mock.method(manager,'writeLiveMarker'),flush=t.mock.method(sync,'fsyncSync');
  await encode(undefined,['-frames:v','3']);
  const info=await live(()=>media.probe(path.join(dir,'final.mp4'),{background:true}));
  assert.equal(info.frames,3);assert.equal(write.mock.callCount(),6);assert.equal(flush.mock.callCount(),0);
  assert.deepEqual((await marker(dir)).childPids,[]);assert.equal(stage.mock.callCount(),6);
  await manager.retain(dir,'job');
  await live(()=>media.probe(path.join(dir,'final.mp4'),{background:true}));
  assert.equal(write.mock.callCount(),6);assert.ok(flush.mock.callCount()>=4);assert.equal(stage.mock.callCount(),6);
  await manager.release(dir,'job');assert.equal(await manager.finish(dir),true);
});

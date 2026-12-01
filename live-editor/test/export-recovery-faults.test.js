import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../server/store.js';
import {Media} from '../server/media.js';
import {saveRetryFixture,collideSave} from './helpers/save-retry-fixture.js';
import {minimalMp4} from './helpers/mp4-fixture.js';

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bili-fault-recovery-')),store=new Store(path.join(root,'data'));
  const f=await saveRetryFixture(store);
  t.after(async()=>{f.media.close();await f.media.waitForSaves();store.close();await fs.rm(root,{recursive:true,force:true});});
  return {...f,root,row:()=>store.get('SELECT * FROM jobs WHERE id=?',f.job.id),data:()=>JSON.parse(store.get('SELECT data FROM jobs WHERE id=?',f.job.id).data)};
}
test('missing publication manifest after full-disk failure is rebuilt from retained intent without encoding again',async t=>{
  const f=await fixture(t),write=f.media.publication.write.bind(f.media.publication);
  const fault=t.mock.method(f.media.publication,'write',async()=>{throw Object.assign(Error('temp disk full'),{code:'ENOSPC'});});
  await f.run();assert.equal(f.row().status,'save_failed');const job=f.data(),directory=job.pendingPublication.directory,count=f.calls.length;
  assert.equal(job.canRetrySave,true);for(const name of ['final.mp4','final-danmaku.mp4'])assert.deepEqual(await fs.readFile(path.join(directory,name)),minimalMp4);
  await assert.rejects(fs.access(path.join(directory,'.bili-export-publication.json')),{code:'ENOENT'});
  fault.mock.restore();f.media.publication.write=write;
  await f.media.retrySave(f.job.id);await f.media.waitForSaves();assert.equal(f.row().status,'done');assert.equal(f.calls.length,count);
  assert.deepEqual(await fs.readFile(f.data().output.file),minimalMp4);
});
test('torn staging record can recover, but a replaced finished video is never accepted',async t=>{
  const f=await fixture(t),write=f.media.publication.write.bind(f.media.publication);
  const fault=t.mock.method(f.media.publication,'write',async()=>{throw Object.assign(Error('write failed'),{code:'ENOSPC'});});
  await f.run();fault.mock.restore();f.media.publication.write=write;
  const job=f.data(),directory=job.pendingPublication.directory,file=path.join(directory,'final.mp4');
  await fs.writeFile(path.join(directory,'.bili-export-publication.json'),'{torn');
  await f.media.publication.recoverStage(job);await fs.writeFile(file,Buffer.concat([minimalMp4,Buffer.from('replacement')]));
  await f.media.retrySave(f.job.id);await f.media.waitForSaves();assert.match(f.row().error,/更改|变化/);await fs.access(file);assert.equal(f.row().status,'save_failed');
});
test('missing publication record after destination work began is preserved for inspection, without claiming user files',async t=>{
  const f=await fixture(t),occupied=await collideSave(f),job=f.data(),directory=job.pendingPublication.directory,count=f.calls.length;
  await fs.unlink(path.join(directory,'.bili-export-publication.json'));
  await assert.rejects(f.media.retrySave(f.job.id),{code:'RECOVERY_REVIEW'});
  assert.equal(await fs.readFile(occupied,'utf8'),'用户已有的视频，不能覆盖');assert.equal(f.calls.length,count);
  for(const name of ['final.mp4','final-danmaku.mp4'])await fs.access(path.join(directory,name));
});
test('a temporary renderer IO failure retries a fresh render and completes with the same output settings',async t=>{
  const f=await fixture(t),process=f.media.process.bind(f.media);let failures=0;
  f.media.process=(args,options)=>{if(args.includes('-filter_complex')&&!failures++){throw Object.assign(Error('busy input'),{code:'EBUSY'});}return process(args,options);};
  await f.run();assert.equal(f.row().status,'done');assert.equal(f.data().automaticRetries,1);assert.equal(f.data().encoderFallback,undefined);
});
test('an exhausted transient unit stays recoverable and manual retry keeps its original selection',async t=>{
  const f=await fixture(t),process=f.media.process.bind(f.media);let count=0;
  f.media.process=()=>{count++;throw Object.assign(Error('input is busy'),{code:'EBUSY'});};
  await f.run();assert.equal(f.row().status,'failed');assert.equal(count,3);assert.ok(f.data().processingRecovery);
  const before=f.data();f.media.process=process;
  await f.media.retryExport(f.job.id);assert.equal(f.row().status,'queued');await f.run();
  assert.equal(f.row().status,'done');assert.deepEqual(f.data().ranges,before.ranges);assert.equal(f.data().mode,before.mode);
});
test('permanent storage failure does not retry encoders and explicit task deletion releases processing files',async t=>{
  const f=await fixture(t);let count=0;
  f.media.process=()=>{count++;throw Object.assign(Error('full disk'),{code:'ENOSPC'});};
  await f.run();assert.equal(count,1);assert.equal(f.row().status,'failed');const job=f.data(),directory=job.processingRecovery.directory;
  await f.media.checkpoints.discard(job);await assert.rejects(fs.access(directory),{code:'ENOENT'});await fs.access(f.original);
});
for(const code of ['ENOSPC','EBUSY'])test(`${code} from an exhausted original-copy stage never triggers an expensive full encode fallback`,async t=>{
  const f=await fixture(t);let calls=0;
  f.media.encodeJob=async()=>{calls++;throw Object.assign(Error('original copy failed'),{code,originalCopyFailure:true});};
  await f.run();assert.equal(f.row().status,'failed');assert.equal(calls,1);assert.equal(f.data().encoderFallback,undefined);
  const cached=await fixture(t);cached.media.renderCache.hasReady=async()=>true;
  cached.media.renderer.exportJob=async()=>{throw Object.assign(Error('chunk IO failed'),{code});};
  cached.media.encodeJob=()=>assert.fail('chunk IO errors must not restart the whole video');
  await cached.run();assert.equal(cached.row().status,'failed');assert.equal(cached.data().preparationFallback,undefined);
});

for(const missing of ['final.mp4','final-danmaku.mp4']){
  test(`重新导出缺少 ${missing} 的双文件任务，中断恢复只认新工作区，保存完成才释放旧成片`,async t=>{
    const f=await fixture(t), occupied=await collideSave(f), old=f.data().pendingPublication.directory;
    assert.equal((await f.media.retryExport(f.job.id)).status,'save_failed','complete pair is still ready to save');
    const survivor=path.join(old,missing==='final.mp4'?'final-danmaku.mp4':'final.mp4');
    await fs.unlink(path.join(old,missing));
    await assert.rejects(f.media.retrySave(f.job.id),/暂存成片不完整/);
    assert.equal(f.data().canRetrySave,false);
    assert.equal((await f.media.retryExport(f.job.id)).status,'queued');
    assert.equal(await f.media.publication.recoverStage(f.data()),null,'restart before the replacement stage exists');
    assert.deepEqual(await fs.readFile(survivor),minimalMp4);
    const fault=t.mock.method(f.media.publication,'publish',async()=>{throw Object.assign(Error('target temporarily out of space'),{code:'ENOSPC'});});
    await f.run();fault.mock.restore();
    assert.equal(f.row().status,'save_failed');const current=f.data().pendingPublication.directory;
    assert.notEqual(current,old);assert.deepEqual(await fs.readFile(survivor),minimalMp4);
    await f.media.recoverPendingSaves();assert.equal(f.data().pendingPublication.directory,current);
    await f.media.retrySave(f.job.id);await f.media.waitForSaves();
    assert.equal(f.row().status,'done');assert.equal(f.data().replacedStages,undefined);
    assert.equal(f.data().publishedFiles.length,2);await assert.rejects(fs.access(old),{code:'ENOENT'});
    assert.equal(await fs.readFile(occupied,'utf8'),'用户已有的视频，不能覆盖');
  });
}

test('old stage with one published hardlink and a missing companion can be replaced without removing its public file',async t=>{
  const f=await fixture(t),occupied=await collideSave(f),job=f.data(),directory=job.pendingPublication.directory;
  const publication=f.media.publication,manifest=await publication.read(directory,job.id);
  const clean=manifest.files.find(item=>item.kind==='video');
  await fs.link(path.join(directory,clean.temporary),job.output.file);
  await fs.unlink(path.join(directory,'final-danmaku.mp4'));
  await publication.temporary.adoptRetained(directory,job.id);
  const {dev,ino,size,mtimeNs}=clean;
  manifest.publishedFiles.push({path:job.output.file,temporary:clean.temporary,method:'link',dev,ino,size,mtimeNs});
  await publication.write(directory,manifest);
  assert.equal((await f.media.retryExport(job.id)).status,'queued');await f.run();
  assert.equal(f.row().status,'done');assert.notEqual(f.data().output.file,job.output.file);
  assert.deepEqual(await fs.readFile(job.output.file),minimalMp4);assert.equal((await fs.stat(job.output.file)).nlink,1);
  assert.equal(await fs.readFile(occupied,'utf8'),'用户已有的视频，不能覆盖');
  await assert.rejects(fs.access(directory),{code:'ENOENT'});
});

test('full-disk manifest failure then loss of a sealed temporary can still restart the same job',async t=>{
  const f=await fixture(t);
  const fault=t.mock.method(f.media.publication,'write',async()=>{throw Object.assign(Error('full disk'),{code:'ENOSPC'});});
  await f.run();fault.mock.restore();const old=f.data().pendingPublication.directory;
  await fs.unlink(path.join(old,'final-danmaku.mp4'));await f.media.recoverPendingSaves();
  assert.equal(f.row().status,'save_failed');assert.equal(f.data().canRetrySave,false);
  assert.equal((await f.media.retryExport(f.job.id)).status,'queued');
  assert.deepEqual(await fs.readFile(path.join(old,'final.mp4')),minimalMp4);
  await f.run();assert.equal(f.row().status,'done');await assert.rejects(fs.access(old),{code:'ENOENT'});
});

test('saved clip uses the verified seam projection; retries check only the selected source and required chunks',async t=>{
  const f=await fixture(t),first=f.store.sources(f.session.id)[0];
  const secondFile=path.join(f.root,'after-seam.flv');await fs.writeFile(secondFile,'readable original');
  const second=f.store.addSource(f.session.id,secondFile,10,f.session.created,true);
  second.duration=4;second.closed=2;
  first.seamToNext={next:second.id,videoCut:9,audioCut:9,nextVideoStart:10,nextAudioStart:10};
  const job={scope:'clips',ranges:[{start:9,end:9.5}]};await fs.rename(first.path,path.join(f.root,'offline-first.flv'));
  f.store.run('INSERT INTO keyframes VALUES(?,?,?,?)',second.id,10,0,0);
  const chunk=path.join(f.root,'0.flvpart');await fs.writeFile(chunk,'active chunk');
  for(const [seq,start,file] of [[0,10,chunk],[1,12,path.join(f.root,'unrelated-later.flvpart')]]){
    f.store.run('INSERT INTO chunks(source,seq,start,end,path,bytes) VALUES(?,?,?,?,?,?)',second.id,seq,start,start+2,file,12);
  }
  await f.media.assertRetrySources(job,[first,second]);
  await fs.rename(chunk,path.join(f.root,'offline-chunk'));await assert.rejects(f.media.assertRetrySources(job,[first,second]),/原素材不可用/);
  f.store.run("INSERT OR REPLACE INTO source_storage(source,mode) VALUES(?,'direct')",second.id);
  await f.media.assertRetrySources(job,[first,second]);
  await fs.rename(secondFile,path.join(f.root,'offline-second.flv'));await assert.rejects(f.media.assertRetrySources(job,[first,second]),/原素材不可用/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../server/store.js';
import {cancelDeferredCleanup,ensureDeferredCleanupSchema,inspectRelocatedFiles,saveDeferredCleanup,retryDeferredCleanup} from '../server/deferred-cleanup.js';
import {fingerprint} from '../server/storage-files.js';
import {observeCoreRecordingFiles} from '../server/recording-file-receipts.js';
import {sealedInventory} from '../server/material-file-ownership.js';

async function fixture(t) {
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-deferred-')));
  const store=new Store(path.join(base,'library'));
  const row=store.createSession({status:'finished',title:'测试素材'});
  store.confirmDeletion(row.id);
  const session=store.get('SELECT * FROM sessions WHERE id=?',row.id);
  const root=path.join(store.root,'originals');
  await fs.mkdir(root);
  const libraries=[store];
  function openLibrary(name) {
    const library=new Store(path.join(base,name));
    libraries.push(library);
    return library;
  }
  t.after(async()=>{
    for(const library of libraries.reverse())library.close();
    await fs.rm(base,{recursive:true,force:true});
  });
  return {store,session,root,base,openLibrary};
}
async function original(root,name) {
  const file=path.join(root,name), bytes=Buffer.from(name);
  await fs.writeFile(file,bytes);
  const stat=await fs.stat(file,{bigint:true});
  return {file,root,...Object.fromEntries(['dev','ino','size','mtimeNs','birthtimeNs'].map(k=>[k,String(stat[k])]))};
}

function ticketFor(store,session,entry,extras={}) {
  return {session:session.id,confirmed:session.purge_started_at,root:store.root,device:store.cleanupStorage[0],
    inode:store.cleanupStorage[1],local:true,databaseInode:store.cleanupDatabase[1],title:session.title,entry,...extras};
}
const reasons=store=>store.all('SELECT reason FROM deferred_cleanup ORDER BY path').map(row=>row.reason);

test('历史保留记录损坏时不补清、不覆盖，恢复后可按原凭据继续',async t=>{
  const {store,session,root}=await fixture(t);
  const entry=await original(root,'keep.flv');
  saveDeferredCleanup(store,session.id,[ticketFor(store,session,entry)]);
  store.run('DELETE FROM sessions WHERE id=?',session.id);
  store.run('INSERT INTO cleanup_relocated(session) VALUES (?)',session.id);
  store.run('INSERT INTO cleanup_retained VALUES(?,?,?)',session.id,session.title,'{}');
  assert.equal((await retryDeferredCleanup(store)).deletedFiles,0);
  await assert.rejects(store.finishCleanupWithoutFiles(session.id),{code:'INVALID_CLEANUP_RECEIPT'});
  assert.equal(await fs.readFile(entry.file,'utf8'),'keep.flv');
  assert.equal(store.get('SELECT paths FROM cleanup_retained WHERE session=?',session.id).paths,'{}');
  assert.equal(reasons(store).length,1);
  store.run("UPDATE cleanup_retained SET paths='[]' WHERE session=?",session.id);
  assert.equal((await retryDeferredCleanup(store)).deletedFiles,1);
  assert.deepEqual(reasons(store),[]);
});

test('只读、暂时 I/O 和占用可跨重启重试，恢复可写后才移除凭据',async t=>{
  const {store,session,root}=await fixture(t);
  const entry=await original(root,'readonly.flv');
  saveDeferredCleanup(store,session.id,[ticketFor(store,session,entry)]);
  store.run('DELETE FROM sessions WHERE id=?',session.id);
  const reopen=new Store(store.root);
  try {
    for (const [code,expected] of [['EROFS','readonly'],['EIO','unavailable'],['EBUSY','busy']]) {
      const denied=t.mock.method(fs,'unlink',async()=>{throw Object.assign(new Error(code),{code});});
      try {
        assert.equal((await retryDeferredCleanup(reopen)).deletedFiles,0);
        assert.deepEqual(reasons(reopen),[expected]);
        assert.equal(await fs.readFile(entry.file,'utf8'),'readonly.flv');
      } finally {denied.mock.restore();}
    }
    assert.equal((await retryDeferredCleanup(reopen)).deletedFiles,1);
    assert.deepEqual(reasons(reopen),[]);
  } finally {reopen.close();}
});

test('旧表迁移后保留同名笔记，损坏的记录可见且可安全停止',async t=>{
  const {store,session,root}=await fixture(t);
  const entry=await original(root,'recording.txt');
  store.db.exec('DROP TABLE deferred_cleanup; CREATE TABLE deferred_cleanup(session TEXT,path TEXT,receipt TEXT,PRIMARY KEY(session,path))');
  store.run('INSERT INTO deferred_cleanup VALUES(?,?,?)',session.id,entry.file,JSON.stringify(ticketFor(store,session,entry)));
  store.run('INSERT INTO deferred_cleanup VALUES(?,?,?)',session.id,'unknown','not-json');
  ensureDeferredCleanupSchema(store);
  const first=await retryDeferredCleanup(store);
  assert.equal(first.deletedFiles,0);assert.equal(first.retained[0].path,entry.file);
  assert.deepEqual(reasons(store),['invalid']);const version=store.deferredCleanupVersion;
  await retryDeferredCleanup(store);
  assert.equal(store.deferredCleanupVersion,version);
  assert.equal(await cancelDeferredCleanup(store,session.id),1);
  assert.equal(await cancelDeferredCleanup(store,session.id),0);
  assert.equal(await fs.readFile(entry.file,'utf8'),'recording.txt');
});

test('盘符的文件系统根也无法访问时，缺失的根进入后台补清',async t=>{
  const {store,session,base}=await fixture(t);
  const other=path.join(base,'other-drive'),media=path.join(other,'originals');
  await fs.mkdir(media,{recursive:true});const entry=await original(media,'other.flv');
  const dev=String((await fs.stat(other,{bigint:true})).dev), fsRoot=path.parse(other).root;
  const originalLstat=fs.lstat.bind(fs);
  const detached=t.mock.method(fs,'lstat',async (file,...args)=>{
    if (file===fsRoot || other===file || other.startsWith(file+path.sep)) {
      throw Object.assign(new Error('disconnected drive'),{code:'ENOENT'});
    }
    return originalLstat(file,...args);
  });
  try {
    const result=await inspectRelocatedFiles(store,session,{storageRoot:other,storageIdentity:[dev,'111'],files:[entry]});
    assert.equal(result.missingFiles,0);assert.equal(result.deferred.length,1);assert.equal(result.waiting.length,0);
  } finally {detached.mock.restore();}
});

test('原库的封口凭据和实际文件头均匹配才补清诊断日志，老清单附加标志不能授权笔记',async t=>{
  const {store,root,openLibrary}=await fixture(t);
  const current=openLibrary('relocated');
  const session=store.createSession({status:'finished'});
  const flv=await original(root,'stream.flv');
  const source=store.addSource(session.id,flv.file);
  const token='c5cd2a94ea754d53ad206676d64cf6ed';
  const file=path.join(root,'stream.txt');
  await fs.writeFile(file,'Caibo-Recorder-Log: '+token+'\nrecorder diagnostics',{flag:'wx'});
  const stat=await fs.stat(file,{bigint:true});
  const event={SessionId:session.id,FileOpenTime:session.created,FileSize:Number(flv.size),
    FileCreatedUnixMs:Number(BigInt(flv.birthtimeNs)/1000000n),
    DiagnosticLog:{Token:token,FileCreatedUnixMs:Number(stat.birthtimeNs/1000000n),FileSize:Number(stat.size)}};
  await observeCoreRecordingFiles(store,source,'FileOpening',event);
  await observeCoreRecordingFiles(store,source,'FileClosed',event);
  store.run('UPDATE sources SET closed=2 WHERE id=?',source.id);
  store.confirmDeletion(session.id);
  const confirmed=store.get('SELECT * FROM sessions WHERE id=?',session.id);
  const log=sealedInventory(store,confirmed,store.root).find(entry=>entry.file===file);
  assert.equal(log?.recordingLogToken,token);
  // A legacy inventory might include the correct path, identity and even a
  // copied marker, but the old library has no corresponding producer receipt.
  const note=path.join(root,'my-notes.txt');
  await fs.writeFile(note,'Caibo-Recorder-Log: '+token+'\na personal reference copy');
  const other={...log,...JSON.parse(fingerprint(await fs.stat(note,{bigint:true}))),file:note};
  const plan={storageRoot:store.root,storageIdentity:store.cleanupStorage,files:[log,other]};
  store.run('UPDATE sessions SET purge_plan=? WHERE id=?',JSON.stringify(plan),session.id);
  saveDeferredCleanup(current,session.id,plan.files.map(entry=>ticketFor(store,confirmed,entry,{local:false})));
  const done=await retryDeferredCleanup(current);
  assert.equal(done.deletedFiles,1,JSON.stringify({retained:done.retained,waiting:reasons(current)}));
  assert.deepEqual(done.retained.map(r=>r.path),[note]);assert.deepEqual(reasons(current),[]);
  await assert.rejects(fs.stat(file),{code:'ENOENT'});
  assert.match(await fs.readFile(note,'utf8'),/personal reference copy/);
});

test('本库已收起任务后，旧版布尔标记或没有录制器文件头的文本均保留',async t=>{
  const {store,session,root}=await fixture(t);
  const [withoutToken,withoutHeader]=await Promise.all(['old.txt','new.txt'].map(name=>original(root,name)));
  const entries=await Promise.all([withoutToken,withoutHeader].map(async entry=>({...entry,recordingLog:true,
    ctimeNs:String((await fs.stat(entry.file,{bigint:true})).ctimeNs)})));
  entries[1].recordingLogToken='8ae9c60b02e848059721a468723dcd98';
  saveDeferredCleanup(store,session.id,entries.map(entry=>ticketFor(store,session,entry)));
  store.run('DELETE FROM sessions WHERE id=?',session.id);
  const done=await retryDeferredCleanup(store);
  assert.equal(done.deletedFiles,0);assert.equal(done.retained.length,2);assert.deepEqual(reasons(store),[]);
  assert.equal(await fs.readFile(withoutToken.file,'utf8'),'old.txt');
  assert.equal(await fs.readFile(withoutHeader.file,'utf8'),'new.txt');
});

test('旧版本补清记录没有生产者凭据时，保留内部同名文件并结束记录',async t=>{
  const {store,session}=await fixture(t);
  const chunks=path.join(store.root,'chunks','old-source'),archives=path.join(store.root,'archives');
  await fs.mkdir(chunks,{recursive:true});
  await fs.mkdir(archives,{recursive:true});
  const entries=[await original(chunks,'00000001.flvpart'),await original(archives,'full.mp4')];
  saveDeferredCleanup(store,session.id,entries.map(entry=>ticketFor(store,session,entry)));
  store.run('DELETE FROM sessions WHERE id=?',session.id);

  const result=await retryDeferredCleanup(store);
  assert.equal(result.deletedFiles,0);
  assert.deepEqual(new Set(result.retained.map(entry=>entry.path)),new Set(entries.map(entry=>entry.file)));
  assert.deepEqual(reasons(store),[]);
  for (const entry of entries) assert.equal(await fs.readFile(entry.file,'utf8'),path.basename(entry.file));
});

test('核对期间停止补清，之后即使确认原盘也不会开始删除',async t=>{
  const {store,session,root}=await fixture(t);
  const entry=await original(root,'keep.flv');
  const volume='darwin:'+ '9'.repeat(64),start=Promise.withResolvers(),release=Promise.withResolvers();
  saveDeferredCleanup(store,session.id,[ticketFor(store,session,entry,{volume})]);
  const operation=retryDeferredCleanup(store,{readVolume:async()=>{start.resolve();await release.promise;return volume;}});
  await start.promise;
  assert.equal(await cancelDeferredCleanup(store,session.id),1);
  release.resolve();
  assert.equal((await operation).deletedFiles,0);assert.equal(await fs.readFile(entry.file,'utf8'),'keep.flv');
});

test('累计多页的旧凭据逐组处理，坏记录不妨碍下一页可确认的文件',async t=>{
  const {store,session,root}=await fixture(t);
  const entry=await original(root,'last.flv');
  store.transaction(()=>{
    for (let n=0;n<135;n++) store.run('INSERT INTO deferred_cleanup(session,path,receipt) VALUES(?,?,?)',
      '000-old-group',String(n).padStart(3,'0'),'invalid JSON');
    saveDeferredCleanup(store,session.id,[ticketFor(store,session,entry)]);
  });
  assert.equal((await retryDeferredCleanup(store)).deletedFiles,1);
  assert.deepEqual(reasons(store),Array(135).fill('invalid'));
});

test('停止补清等待已提交的文件操作结算，尚未发出的文件保持原样',async t=>{
  const {store,session,root}=await fixture(t);
  const [one,two]=await Promise.all(['a.flv','b.flv'].map(name=>original(root,name)));
  saveDeferredCleanup(store,session.id,[one,two].map(entry=>ticketFor(store,session,entry)));
  const start=Promise.withResolvers(),release=Promise.withResolvers(),unlink=fs.unlink.bind(fs);
  t.mock.method(fs,'unlink',async file=>{if(file===one.file){start.resolve();await release.promise;}return unlink(file);});
  const work=retryDeferredCleanup(store);await start.promise;
  const stop=cancelDeferredCleanup(store,session.id);
  release.resolve();
  assert.equal(await stop,1); assert.equal((await work).deletedFiles,1);
  await assert.rejects(fs.stat(one.file),{code:'ENOENT'});assert.equal(await fs.readFile(two.file,'utf8'),'b.flv');
});

test('确认后首次清点前迁移库，原卷自身的生产者凭据仍须匹配',async t=>{
  const {store,root,openLibrary}=await fixture(t);
  const current=openLibrary('new-library');
  const entry=await original(root,'original.flv');
  const session=store.createSession({status:'finished'});
  const source=store.addSource(session.id,entry.file,0,session.created,true);
  store.run('UPDATE sources SET closed=2 WHERE id=?',source.id);
  const stat=await fs.stat(entry.file,{bigint:true}), sealed=JSON.parse(fingerprint(stat));
  store.run('INSERT INTO source_storage(source,fingerprint) VALUES(?,?)',source.id,JSON.stringify(sealed));
  // The old library's confirmation succeeded but the app exited before it
  // could list files. Keep the origin and confirmation in both libraries.
  store.confirmDeletion(session.id);
  const confirmed=store.get('SELECT * FROM sessions WHERE id=?',session.id);
  current.createSession({id:session.id,status:'finished'});
  current.run('UPDATE sessions SET deleted_at=?, purge_started_at=?, purge_plan=? WHERE id=?',
    confirmed.deleted_at,confirmed.purge_started_at,confirmed.purge_plan,session.id);
  const plan={storageRoot:store.root,storageIdentity:store.cleanupStorage,pending:true,files:[{file:entry.file,root,...sealed}]};
  const outcome=await inspectRelocatedFiles(current,confirmed,plan);
  assert.equal(outcome.deletedFiles,1);await assert.rejects(fs.stat(entry.file),{code:'ENOENT'});
});

test('素材库在线但 originals 子盘离线时保留补清票据，解锁后重试且不动新共享引用',async t=>{
  const {store,session,root}=await fixture(t);
  const entries=await Promise.all(['one.flv','two.flv','three.flv'].map(name=>original(root,name)));
  const subDev=BigInt(store.cleanupStorage[0])+123n;
  const plan={storageRoot:store.root,storageIdentity:store.cleanupStorage,files:entries.map(entry=>({...entry,dev:String(subDev)}))};
  const initial=await inspectRelocatedFiles(store,session,plan);
  assert.equal(initial.missingFiles,0);assert.equal(initial.deferred.length,3);
  store.transaction(()=>saveDeferredCleanup(store,session.id,initial.deferred));
  store.run('DELETE FROM sessions WHERE id=?',session.id);
  const lstat=fs.lstat.bind(fs);
  t.mock.method(fs,'lstat',async(file,options)=>{
    const stat=await lstat(file,options);
    if(file===root || file.startsWith(root+path.sep)) stat.dev=subDev;
    return stat;
  });
  const replacement=store.createSession({status:'finished'});
  store.addSource(replacement.id,entries[1].file);
  await fs.unlink(entries[2].file);
  const unlink=fs.unlink.bind(fs);
  const lock=t.mock.method(fs,'unlink',async file=>{
    if(file===entries[0].file)throw Object.assign(new Error('sharing violation'),{code:'EBUSY'});
    await unlink(file);
  });
  const first=await retryDeferredCleanup(store);
  assert.equal(first.deletedFiles,0);assert.equal(first.missingFiles,1);assert.equal(first.protectedFiles,1);
  assert.deepEqual(store.all('SELECT path FROM deferred_cleanup').map(row=>row.path),[entries[0].file]);
  lock.mock.restore();
  const next=await retryDeferredCleanup(store);
  assert.equal(next.deletedFiles,1);assert.equal(next.freedBytes,entries[0].size*1);
  assert.deepEqual(store.all('SELECT path FROM deferred_cleanup'),[]);
  assert.equal(await fs.readFile(entries[1].file,'utf8'),'two.flv');
});

test('接回原盘后，已撤销的删除确认和独立库同编号的新任务都不能授权补清',async t=>{
  const {store,session,root,openLibrary}=await fixture(t);
  const entry=await original(root,'source.flv'), remnant=await original(root,'other.flv');
  const plan={storageRoot:store.root,storageIdentity:store.cleanupStorage,files:[entry,remnant]};
  store.run('UPDATE sessions SET purge_plan=? WHERE id=?',JSON.stringify(plan),session.id);
  const current=openLibrary('copied');
  current.createSession({id:session.id,status:'finished'});
  store.run("UPDATE sessions SET deleted_at='' WHERE id=?",session.id);
  assert.equal((await inspectRelocatedFiles(current,session,plan)).deletedFiles,0);
  store.run("UPDATE sessions SET deleted_at='yes',purge_started_at='a later confirmation' WHERE id=?",session.id);
  assert.equal((await inspectRelocatedFiles(current,session,plan)).retained.length,2);
  store.run('UPDATE sessions SET purge_started_at=?, purge_plan=? WHERE id=?',session.purge_started_at,JSON.stringify({...plan,files:[entry]}),session.id);
  const lease=new DatabaseSync(path.join(store.root,'desktop-service.lock.sqlite'));
  try {
    lease.exec('CREATE TABLE lease(owner TEXT); BEGIN EXCLUSIVE');
    assert.equal((await inspectRelocatedFiles(current,session,plan)).waiting.length,2);
    assert.equal(await fs.readFile(entry.file,'utf8'),'source.flv');
  } finally { lease.close(); }
  const final=await inspectRelocatedFiles(current,session,plan);
  assert.equal(final.deletedFiles,1);assert.equal(final.retained.length,1);
  await assert.rejects(fs.stat(entry.file),{code:'ENOENT'});
  assert.equal(await fs.readFile(remnant.file,'utf8'),'other.flv');
});

test('有持久卷凭据时，同号错盘和暂时读不到标识均不会删除文件',async t=>{
  const {store,session,root}=await fixture(t);
  const saved='darwin:'+ 'a'.repeat(64), other='darwin:'+ 'b'.repeat(64);
  const entries=await Promise.all(['a.flv','b.flv'].map(name=>original(root,name)));
  const plan={storageRoot:store.root,storageIdentity:store.cleanupStorage,storageVolume:saved,files:entries};
  let probes=0;
  const wrong=await inspectRelocatedFiles(store,session,plan,{readVolume:async()=>{probes++;return other;}});
  assert.equal(probes,1);
  assert.equal(wrong.deferred.length,2);
  const uncertain=await inspectRelocatedFiles(store,session,plan,{readVolume:async()=>null});
  assert.equal(uncertain.waiting.length,2);
  assert.equal(uncertain.deletedFiles,0);
  for(const file of entries)assert.ok(await fs.stat(file.file));
  assert.equal((await inspectRelocatedFiles(store,session,plan,{readVolume:async()=>saved})).deletedFiles,2);
});

test('旧设备号变化而启动库仍是同一默认路径时，不创建无法核实的外盘票据',async t=>{
  const {store,session,root}=await fixture(t);
  const current=await original(root,'movie.flv'),old=String(BigInt(current.dev)+9n);
  const entry={...current,dev:old};
  const missing={...entry,file:path.join(root,'already-removed.flv')};
  const plan={storageRoot:store.root,storageIdentity:[old,store.cleanupStorage[1]],files:[entry,missing]};
  const out=await inspectRelocatedFiles(store,session,plan);
  assert.equal(out.deferred.length,0);assert.equal(out.missingFiles,1);
  assert.deepEqual(out.retained.map(item=>item.path),[entry.file]);
  assert.equal(await fs.readFile(entry.file,'utf8'),'movie.flv');
});

test('原启动卷重新挂载变更 dev 时须同时匹配持久卷、原目录、数据库及文件指纹',async t=>{
  const {store,session,root}=await fixture(t);
  const first=await original(root,'reconnected.flv');
  const previous=String(BigInt(first.dev)+9n), volume='darwin:'+ '7'.repeat(64);
  const plan={storageRoot:store.root,storageIdentity:[previous,store.cleanupStorage[1]],storageVolume:volume,
    storageDatabase:[previous,store.cleanupDatabase[1]],files:[{...first,dev:previous}]};
  const readVolume=async()=>volume;
  const other={...plan,storageDatabase:[previous,String(BigInt(store.cleanupDatabase[1])+1n)]};
  const wrong=await inspectRelocatedFiles(store,session,other,{readVolume});
  assert.equal(wrong.retained.length,1);assert.equal(wrong.deletedFiles,0);
  assert.equal((await inspectRelocatedFiles(store,session,plan,{readVolume})).deletedFiles,1);
});

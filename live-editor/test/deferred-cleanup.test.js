import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../server/store.js';
import {inspectRelocatedFiles,saveDeferredCleanup,retryDeferredCleanup} from '../server/deferred-cleanup.js';

async function fixture(t) {
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-deferred-')));
  const store=new Store(path.join(base,'library'));
  const row=store.createSession({status:'finished',title:'测试素材'});
  store.confirmDeletion(row.id);
  const session=store.get('SELECT * FROM sessions WHERE id=?',row.id);
  const root=path.join(store.root,'originals');
  await fs.mkdir(root);
  t.after(async()=>{store.close();await fs.rm(base,{recursive:true,force:true});});
  return {store,session,root,base};
}
async function original(root,name) {
  const file=path.join(root,name), bytes=Buffer.from(name);
  await fs.writeFile(file,bytes);
  const stat=await fs.stat(file,{bigint:true});
  return {file,root,...Object.fromEntries(['dev','ino','size','mtimeNs','birthtimeNs'].map(k=>[k,String(stat[k])]))};
}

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
  const {store,session,root,base}=await fixture(t);
  const entry=await original(root,'source.flv'), remnant=await original(root,'other.flv');
  const plan={storageRoot:store.root,storageIdentity:store.cleanupStorage,files:[entry,remnant]};
  store.run('UPDATE sessions SET purge_plan=? WHERE id=?',JSON.stringify(plan),session.id);
  const current=new Store(path.join(base,'copied'));
  t.after(()=>current.close());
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

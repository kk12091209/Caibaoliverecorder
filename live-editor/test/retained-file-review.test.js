import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {Store} from '../server/store.js';
import {TemporaryWorkspaces} from '../server/temp-workspaces.js';
import {recordRetainedLocations, reconcileTemporaryReceipts} from '../server/storage-cleanup.js';
import {retainedFileIsGone} from '../server/retained-files.js';
import {openRecoveredStore} from '../server/data-recovery.js';
import {workbenchLibrary} from '../server/workbench-snapshot.js';
import {DeletionMaintenance} from '../server/deletion-maintenance.js';
import {SessionDeletion} from '../server/session-deletion.js';
import {cleanPendingMaterials} from '../server/material-cleanup-batch.js';
import {writeRecordedSource} from './helpers/recorded-source.js';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-retained-files-')));
  const store = new Store(root);
  t.after(async () => {store.close(); await fs.rm(root, {recursive:true, force:true});});
  const temp = new TemporaryWorkspaces(path.join(root, 'temp'));
  const dir = path.join(root, 'originals', 'room');
  await fs.mkdir(dir, {recursive:true});
  const file = path.join(dir, 'session.flv');
  await fs.writeFile(file, 'different recording');
  return {root, store, temp, dir, file};
}

test('异常清理记录按整行保留，重启、工作台刷新和磁盘复查不影响正常素材',async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-cleanup-recovery-')));
  let store=new Store(root);
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  const normal=store.createSession({status:'finished'});
  const temp=new TemporaryWorkspaces(path.join(root,'temp'));
  const gone={path:path.join(temp.root,'no-longer-here.mp4'),reason:'待核实'};
  const bad=['[','{}','null','[null]','[{"path":1}]','[{"path":" "}]','[{"path":"private","reason":[]}]',
    JSON.stringify([gone,{path:'private',reviewLocation:{}}]),JSON.stringify([gone,'private'])];
  for (const [index,raw] of bad.entries()) {
    const id='bad-'+index;
    store.run('INSERT INTO cleanup_retained VALUES(?,?,?)',id,'记录',raw);
    store.createSession({id:'pending-'+index,status:'finished'});
    store.confirmDeletion('pending-'+index);
    store.run('UPDATE sessions SET purge_retained=? WHERE id=?',raw,'pending-'+index);
  }
  store.run('INSERT INTO cleanup_retained VALUES(?,?,?)','good','正常记录',JSON.stringify([gone]));
  store.close();
  const logs=[];
  store=await openRecoveredStore(root,{record:(...args)=>logs.push(args)});
  assert.equal(store.recovery.safeMode,false);
  const library=workbenchLibrary(store,{bilibili:{rooms:[]},materialOrigins:rows=>rows});
  assert.equal(library().retainedCleanup.length,bad.length+1);
  await reconcileTemporaryReceipts(store,temp);
  const snapshot=library();
  assert.deepEqual(snapshot.sessions.map(row=>row.id),[normal.id]);
  assert.equal(snapshot.pendingCleanup.length,bad.length);
  assert.equal(snapshot.retainedCleanup.length,bad.length);
  for (const row of [...snapshot.retainedCleanup,...snapshot.pendingCleanup]) {
    assert.equal(row.invalidReceipt,true);
    assert.match(row.purge_error,/记录异常/);
    assert.deepEqual(row.retained,[]);
  }
  assert.doesNotMatch(JSON.stringify([logs,snapshot]),/"private"/);
  assert.deepEqual(store.all('SELECT paths FROM cleanup_retained ORDER BY rowid').map(row=>row.paths),bad);
  assert.deepEqual(store.all("SELECT purge_retained FROM sessions WHERE purge_started_at<>'' ORDER BY rowid").map(row=>row.purge_retained),bad);
});

test('损坏的待清理回执阻止自动清理、手动重试、仅结束和批处理，其他任务可继续',async t=>{
  const {store,dir}=await fixture(t);
  const file=path.join(dir,'preserve.flv'), raw='[{"path":"private"},null]';
  const session=store.createSession({status:'finished'});
  await writeRecordedSource(store,session,file);
  store.confirmDeletion(session.id);
  store.run('UPDATE sessions SET purge_retained=?,purge_error=? WHERE id=?',raw,'无法核实原存储位置，等待原磁盘连接',session.id);
  const deletion=new SessionDeletion({store,density:{drop(){}}});
  const maintenance=new DeletionMaintenance(store,{remove:()=>assert.fail('不可提交损坏的任务')});
  t.after(async()=>{await maintenance.close();await deletion.close();});
  await maintenance.tick();
  assert.equal(maintenance.lastError,'');
  const [pending]=store.pendingCleanup();
  assert.equal(pending.canFinishWithoutFiles,false);
  assert.equal(pending.canKeep,false);
  const blocked={code:'INVALID_CLEANUP_RECEIPT',status:409};
  await assert.rejects(store.deleteSession(session.id,true,{keepRetained:true}),blocked);
  await assert.rejects(store.finishCleanupWithoutFiles(session.id),blocked);
  assert.throws(()=>deletion.start(session.id,{retry:true,keepRetained:true}),blocked);
  const other=store.createSession({status:'finished'});
  store.confirmDeletion(other.id);
  const batch=await cleanPendingMaterials(store,deletion,{confirmed:true,ids:[session.id,other.id]});
  assert.equal(batch.completed,1);
  assert.equal(batch.failed,1);
  assert.equal(batch.results[0].pending,true);
  assert.equal(batch.results[0].freedBytes,0);
  assert.equal(store.get('SELECT session FROM cleanup_batch_requests WHERE session=?',session.id),undefined);
  assert.equal(store.get('SELECT purge_retained FROM sessions WHERE id=?',session.id).purge_retained,raw);
  assert.equal(await fs.readFile(file,'utf8'),'fixture');
});

test('settings retires a missing retained file only under the observed media directory', async t => {
  const {root, store, temp, dir, file} = await fixture(t);
  const legacy = {path:path.join(dir, 'old.flv'), reason:'旧版仅记录保留位置'};
  const [retained] = await recordRetainedLocations(root, [{path:file, reason:'文件已替换'}]);
  assert.ok(retained.reviewLocation);
  store.run('INSERT INTO cleanup_retained VALUES(?,?,?)', 'past', '上次清理', JSON.stringify([retained,legacy]));
  const displayed = () => store.retainedCleanup()[0].retained.map(entry => entry.path);
  await reconcileTemporaryReceipts(store, temp);
  assert.deepEqual(displayed(), [file,legacy.path]);
  await fs.rename(dir, dir + '-offline');
  await fs.mkdir(dir);
  await reconcileTemporaryReceipts(store, temp);
  assert.deepEqual(displayed(), [file,legacy.path]);
  await fs.rmdir(dir);
  await fs.rename(dir + '-offline', dir);
  assert.equal(await fs.readFile(file, 'utf8'), 'different recording');
  await fs.unlink(file);
  await reconcileTemporaryReceipts(store, temp);
  assert.deepEqual(displayed(), [legacy.path]);
});

test('a wrong or unreadable volume and a replaced path retain the historical row', async t => {
  const {root, dir, file} = await fixture(t);
  const [retained] = await recordRetainedLocations(root, [{path:file,reason:'旧文件保留'}], {readVolume:async ()=>'old-volume'});
  assert.equal(retained.reviewLocation.volume, 'old-volume');
  await fs.unlink(file);
  for (const readVolume of [async () => 'other-volume', async () => null, async () => {throw new Error('denied');}]) {
    assert.equal(await retainedFileIsGone(retained,new Map(),readVolume),false);
  }
  assert.equal(await retainedFileIsGone(retained, new Map(),async ()=>'old-volume'),true);
  await fs.mkdir(file);
  assert.equal(await retainedFileIsGone(retained, new Map(),async ()=>'old-volume'),false);
  await fs.rmdir(file);
  const lstat = fs.lstat.bind(fs);
  const blocked = t.mock.method(fs,'lstat',async (target,options) => {
    if (target===dir) throw Object.assign(new Error('permission denied'), {code:'EACCES'});
    return lstat(target,options);
  });
  try {assert.equal(await retainedFileIsGone(retained, new Map(),async ()=>'old-volume'),false);}
  finally {blocked.mock.restore();}
});

test('a retained replacement from material cleanup disappears from settings after the user removes it', async t => {
  const {store,temp,file} = await fixture(t);
  const session = store.createSession({status:'finished', title:'以前的录制'});
  const source = store.addSource(session.id, file, 0, undefined, true);
  store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
  store.confirmDeletion(session.id);
  await fs.rename(file, file+'.previous');
  await fs.writeFile(file, 'replacement that belongs to someone else');
  const result = await store.deleteSession(session.id,true,{batch:true});
  assert.equal(result.pending,false);
  const retained = () => store.retainedCleanup().flatMap(group=>group.retained).find(entry=>entry.path===file);
  assert.ok(retained());
  assert.equal('reviewLocation' in retained(),false);
  assert.equal(await fs.readFile(file,'utf8'),'replacement that belongs to someone else');
  await fs.unlink(file);
  await reconcileTemporaryReceipts(store,temp);
  assert.equal(retained(),undefined);
  assert.equal(await fs.readFile(file+'.previous','utf8'),'different recording');
});

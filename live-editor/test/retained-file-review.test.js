import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {Store} from '../server/store.js';
import {TemporaryWorkspaces} from '../server/temp-workspaces.js';
import {recordRetainedLocations, reconcileTemporaryReceipts} from '../server/storage-cleanup.js';
import {retainedFileIsGone} from '../server/retained-files.js';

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

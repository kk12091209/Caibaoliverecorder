import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../server/store.js';
import { SessionDeletion } from '../server/session-deletion.js';
import { RenderCache } from '../server/render-cache.js';
import { TemporaryWorkspaces } from '../server/temp-workspaces.js';
import { temporaryCleanupOptions, reviewStorageCleanup } from '../server/storage-cleanup.js';
import { minimalMp4 } from './helpers/mp4-fixture.js';
import { writeRecordedSource, writeRecordedChunk } from './helpers/recorded-source.js';

async function write(file, contents) {
  await fs.mkdir(path.dirname(file), {recursive:true});
  await fs.writeFile(file, contents);
}

async function pendingMaterial(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-relocated-'));
  const root = path.join(base, 'data');
  const f = { base, root,
    open(directory = root) {
      this.store = new Store(directory);
      this.deletion = new SessionDeletion({store:this.store, density:{drop(){}}});
      this.temp = new TemporaryWorkspaces(path.join(directory, 'temp'), {
        ...temporaryCleanupOptions(this.store), processAlive:() => false,
      });
      this.store.temporaryWorkspaces = this.temp;
    },
    async close() {
      if (!this.store) return;
      await this.deletion.close();
      this.store.close();
      this.store = null;
    },
    retry() { return this.deletion.start(this.id, {retry:true}).done; },
    plan() { return this.store.get('SELECT purge_plan FROM sessions WHERE id=?', this.id)?.purge_plan; },
  };
  t.after(async () => { await f.close(); await fs.rm(base, {recursive:true, force:true}); });
  f.open();
  const session = f.store.createSession({status:'finished', title:'旧清理任务'});
  f.id = session.id;
  f.original = path.join(root, 'originals', 'old.flv');
  const source = await writeRecordedSource(f.store,session,f.original,{video:'old recording'});
  f.chunk = path.join(root, 'chunks', source.id, '00000000.flvpart');
  await writeRecordedChunk(f.store,source,0,f.chunk,'old chunk');
  f.exported = path.join(base, 'exports', 'finished.mp4');
  await write(f.exported, 'finished export');
  f.store.run("INSERT INTO jobs(id,session,status,file,data) VALUES('done',?,'done',?,'{}')", f.id, f.exported);

  // Interrupt a genuine deletion after the manifest is persisted, before the first unlink.
  const unlink = fs.unlink.bind(fs);
  const locked = t.mock.method(fs, 'unlink', async file => {
    if (file === f.original) throw Object.assign(new Error('locked'), {code:'EBUSY'});
    return unlink(file);
  });
  try { await assert.rejects(f.deletion.start(f.id).done, {code:'EBUSY'}); }
  finally { locked.mock.restore(); }
  return f;
}

function asR3(f) {
  const plan = JSON.parse(f.plan());
  delete plan.storageRoot;
  f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?', JSON.stringify(plan), f.id);
}

test('r3 同路径换库后，后台保留任务，手动一次重试只结束旧记录', async t => {
  const f = await pendingMaterial(t);
  asR3(f);
  const oldRoot = path.join(f.base, 'old-directory');
  await f.close();
  await fs.rename(f.root, oldRoot);
  await fs.cp(oldRoot, f.root, {recursive:true});
  f.open();
  await write(f.original, 'replacement recording');
  await write(f.chunk, 'replacement chunk');
  const cached = path.join(f.root, 'render-cache', 'v1', f.id, 'clip.mp4');
  await write(cached, 'new cache');
  const work = await f.temp.create('bili-export-', f.id);
  const staged = path.join(work, 'video.mp4');
  await write(staged, 'new staged video');
  f.temp.active.clear();
  const keep = new Map([[f.original,'replacement recording'], [f.chunk,'replacement chunk'],
    [cached,'new cache'], [staged,'new staged video'], [f.exported,'finished export'],
    [path.join(oldRoot, 'originals', 'old.flv'),'old recording']]);
  const unchanged = async () => {
    for (const [file, contents] of keep) assert.equal(await fs.readFile(file,'utf8'), contents);
  };

  await assert.rejects(f.deletion.delete(f.id), {code:'CLEANUP_RELOCATED'}); // background maintenance
  await f.temp.cleanupStale();
  await unchanged();
  assert.equal(f.store.pendingCleanup().length, 1);
  const automatic = f.deletion.start(f.id);
  const click = f.deletion.start(f.id, {retry:true});
  assert.equal(click, automatic);
  const result = await click.done;
  assert.equal(result.storageChanged, true);
  assert.equal(result.freedBytes, 0);
  assert.equal(result.deletedFiles, 0);
  assert.deepEqual(f.store.pendingCleanup(), []);
  assert.equal(f.store.get("SELECT session FROM jobs WHERE id='done'").session, null);
  assert.equal(f.store.wasSourceDeleted(f.original), false);
  await unchanged();
  await f.close();
  f.open();
  assert.ok(f.store.get('SELECT 1 FROM cleanup_relocated WHERE session=?', f.id));
  assert.equal((await f.retry()).pending, false);
  await f.temp.cleanupStale();
  assert.deepEqual((await reviewStorageCleanup(f.store,f.temp)).workspaces, []);
  await unchanged();
});

test('旧库移动到新路径但保留目录编号，不会沿旧任务路径删除任何文件', async t => {
  const f = await pendingMaterial(t);
  asR3(f);
  const movedRoot = path.join(f.base, 'renamed');
  const before = f.store.cleanupStorage;
  await f.close();
  await fs.rename(f.root, movedRoot);
  await write(f.original, 'same name in former location');
  f.open(movedRoot);
  assert.deepEqual(f.store.cleanupStorage, before);
  assert.equal((await f.retry()).storageChanged, true);
  assert.equal(await fs.readFile(f.original, 'utf8'), 'same name in former location');
  assert.equal(await fs.readFile(path.join(movedRoot, 'originals', 'old.flv'),'utf8'), 'old recording');
});

test('只存有逐项磁盘编号的旧计划在同卷迁移后，一次手动重试仅结束旧记录', async t => {
  const f = await pendingMaterial(t);
  const plan = JSON.parse(f.plan());
  delete plan.storageRoot;
  delete plan.storageIdentity;
  f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?', JSON.stringify(plan), f.id);
  const moved = path.join(f.base, 'new-data');
  await f.close();
  await fs.rename(f.root, moved);
  await write(f.original, 'replacement in previous directory');
  await write(path.join(moved, 'originals', 'old.flv'), 'new library recording');
  f.open(moved);

  await assert.rejects(f.deletion.delete(f.id), {code:'CLEANUP_RELOCATED'});
  assert.equal(f.store.pendingCleanup().length, 1);
  const result = await f.retry();
  assert.equal(result.storageChanged, true);
  assert.equal(result.deletedFiles, 0);
  assert.equal(result.freedBytes, 0);
  assert.equal(f.store.pendingCleanup().length, 0);
  assert.equal(await fs.readFile(f.original, 'utf8'), 'replacement in previous directory');
  assert.equal(await fs.readFile(path.join(moved, 'originals', 'old.flv'), 'utf8'), 'new library recording');
  assert.equal(await fs.readFile(f.exported, 'utf8'), 'finished export');
});

test('刚确认删除、还没扫描文件就退出，重启到另一目录后也只结束记录', async t => {
  const f = await pendingMaterial(t);
  const next = f.store.createSession({status:'finished'});
  const file = path.join(f.root, 'originals', 'not-scanned.flv');
  await write(file, 'old');
  const src = f.store.addSource(next.id, file, 0, next.created, true);
  f.store.run('UPDATE sources SET closed=2 WHERE id=?', src.id);
  f.store.confirmDeletion(next.id);
  await f.close();
  await fs.rename(f.root, f.root+'-old');
  await fs.cp(f.root+'-old', f.root, {recursive:true});
  await write(file, 'new');
  f.open();
  const result = await f.deletion.start(next.id, {retry:true}).done;
  assert.equal(result.storageChanged, true);
  assert.equal(await fs.readFile(file,'utf8'), 'new');
  assert.deepEqual(f.store.pendingCleanup().map(item => item.id), [f.id]);
});

test('r3 只写入 new 确认标记时，重试会保留无法核对的同名原片', async t => {
  const f = await pendingMaterial(t);
  f.store.run("UPDATE sessions SET purge_plan='new' WHERE id=?", f.id);
  f.store.run('DELETE FROM source_file_receipts WHERE source IN (SELECT id FROM sources WHERE session=?)',f.id);
  await write(f.original, 'keep');
  const result = await f.retry();
  assert.equal(result.pending, false);
  assert.ok(f.store.retainedCleanup().some(row => row.session === f.id &&
    row.retained.some(entry => entry.path === f.original && entry.reason)));
  assert.equal(await fs.readFile(f.original, 'utf8'), 'keep');
});

for (const legacyMarker of ['new','']) test(`旧计划只有 ${legacyMarker || '空'} 标记，启动回收和素材重试都保留替换库的工作区与缓存`, async t => {
  const f = await pendingMaterial(t);
  f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?',legacyMarker,f.id);
  const oldRoot = path.join(f.base,'before-move');
  await f.close();
  await fs.rename(f.root,oldRoot);
  await fs.cp(oldRoot,f.root,{recursive:true});
  f.open();
  await write(f.original,'replacement recording');
  const work = await f.temp.create('bili-export-',f.id);
  const staged = path.join(work,'final.mp4');
  await write(staged,'new staged video');
  f.temp.active.clear();
  const cache = new RenderCache(f.root,{statfs:async()=>({bavail:100*2**30,bsize:1})});
  try {
    f.store.renderCache=cache;
    const lease = await cache.build({version:1,sessionId:f.id,sourceId:path.basename(path.dirname(f.chunk)),
      startMs:0,endMs:1000,sourceFingerprint:'current',profileHash:'60fps',assHash:'chat'},file=>fs.writeFile(file,minimalMp4));
    lease.release();
    await f.temp.cleanupStale();
    assert.equal(await fs.readFile(staged,'utf8'),'new staged video');
    const result = await f.retry();
    assert.equal(result.pending,false);
    assert.ok(f.store.retainedCleanup().some(row => row.session === f.id &&
      row.retained.some(entry => entry.path === f.original && entry.reason)));
    await f.close();
    f.open();
    await f.temp.cleanupStale();
    assert.deepEqual(f.store.pendingCleanup(),[]);
    assert.equal(await fs.readFile(staged,'utf8'),'new staged video');
    assert.deepEqual(await fs.readFile(lease.file),minimalMp4);
    assert.equal(await fs.readFile(f.original,'utf8'),'replacement recording');
    assert.equal(await fs.readFile(f.exported,'utf8'),'finished export');
  } finally { await cache.close(); }
});

test('原盘离线、权限不足或使用中换盘时手动重试保留计划，接回原盘后正常清理', async t => {
  const f = await pendingMaterial(t);
  const saved = f.plan();
  for (const failure of ['ENOENT', 'EACCES', 'replaced']) {
    const lstat = fs.lstat.bind(fs);
    const disk = t.mock.method(fs, 'lstat', async (file, options) => {
      if (file !== f.root) return lstat(file,options);
      if (failure !== 'replaced') throw Object.assign(new Error(failure), {code:failure});
      const stat = await lstat(file,options);
      stat.ino += 1n;
      return stat;
    });
    try {
      await assert.rejects(f.retry(), {code:failure === 'EACCES' ? failure : 'CLEANUP_STORAGE'});
      assert.equal(f.plan(), saved);
      assert.equal(f.store.pendingCleanup().length, 1);
      assert.equal(f.store.get('SELECT 1 FROM cleanup_relocated WHERE session=?', f.id), undefined);
      assert.equal(await fs.readFile(f.original,'utf8'), 'old recording');
    } finally { disk.mock.restore(); }
  }
  const result = await f.retry();
  assert.equal(result.ok, true);
  assert.ok(result.freedBytes > 0);
  await assert.rejects(fs.stat(f.original), {code:'ENOENT'});
  assert.deepEqual(f.store.pendingCleanup(), []);
  assert.equal(await fs.readFile(f.exported,'utf8'), 'finished export');
});

test('同一挂载路径只看到不同设备时，手动重试仍等待原盘', async t => {
  const f = await pendingMaterial(t);
  const plan = JSON.parse(f.plan());
  plan.storageIdentity[0] = String(BigInt(plan.storageIdentity[0]) + 1n);
  const saved = JSON.stringify(plan);
  f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?', saved, f.id);
  await assert.rejects(f.retry(), {code:'CLEANUP_STORAGE'});
  assert.equal(f.plan(), saved);
  assert.equal(await fs.readFile(f.original,'utf8'), 'old recording');
});

test('没有根目录编号的旧计划遇到同一挂载路径上的另一块盘，后台和手动都保留任务', async t => {
  const f = await pendingMaterial(t);
  const plan = JSON.parse(f.plan());
  delete plan.storageIdentity;
  delete plan.storageRoot;
  const unpluggedDevice = String(BigInt(f.store.cleanupStorage[0]) + 1n);
  for (const entry of [...plan.files, ...plan.directories]) entry.dev = unpluggedDevice;
  const saved = JSON.stringify(plan);
  f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?', saved, f.id);
  await f.close();
  f.open();
  const work = await f.temp.create('bili-export-', f.id);
  const staged = path.join(work, 'final.mp4');
  await write(staged, 'same-name workspace from new volume');
  f.temp.active.clear();
  await f.temp.cleanupStale();
  assert.equal(await fs.readFile(staged, 'utf8'), 'same-name workspace from new volume');
  await assert.rejects(f.deletion.delete(f.id), {code:'CLEANUP_STORAGE'});
  await assert.rejects(f.retry(), {code:'CLEANUP_STORAGE'});
  assert.equal(f.plan(), saved);
  assert.equal(f.store.pendingCleanup().length, 1);
  assert.equal(await fs.readFile(f.original, 'utf8'), 'old recording');
  assert.equal(await fs.readFile(staged, 'utf8'), 'same-name workspace from new volume');
});

test('运行中数据目录整体消失后保留清理计划，原目录恢复后可以继续清理', {
  skip:process.platform === 'win32' && 'Windows 持有 SQLite 文件句柄，离线路径由上方 ENOENT 用例覆盖',
}, async t => {
  const f = await pendingMaterial(t);
  const saved = f.plan();
  const offline = path.join(f.base, 'disconnected');
  await fs.rename(f.root, offline);
  try {
    await assert.rejects(f.retry(), {code:'CLEANUP_STORAGE'});
    assert.equal(f.plan(), saved);
    assert.equal(f.store.pendingCleanup().length, 1);
    assert.equal(!!f.store.pendingCleanup()[0].canFinishWithoutFiles, false);
    assert.equal(await fs.readFile(path.join(offline,'originals','old.flv'),'utf8'), 'old recording');
  } finally { await fs.rename(offline, f.root); }
  assert.equal((await f.retry()).ok, true);
  await assert.rejects(fs.stat(f.original), {code:'ENOENT'});
  assert.equal(await fs.readFile(f.exported, 'utf8'), 'finished export');
});

test('显式结束仅适用于原位置无法核实的任务；原卷恢复后确认也保留所有文件，重启不复活', async t => {
  const f = await pendingMaterial(t);
  const eligibility = () => !!f.store.pendingCleanup().find(row => row.id === f.id)?.canFinishWithoutFiles;
  assert.equal(eligibility(), false);
  await assert.rejects(f.store.finishCleanupWithoutFiles(f.id));

  const originalMount = path.join(f.base,'old-volume');
  const plan = JSON.parse(f.plan());
  plan.storageRoot = path.join(originalMount, 'previous-data');
  plan.storageIdentity[0] = String(BigInt(f.store.cleanupStorage[0]) + 1n);
  for (const entry of [...plan.files, ...plan.directories]) {
    entry.root = path.join(plan.storageRoot,path.relative(f.root,entry.root));
    entry.file = path.join(plan.storageRoot,path.relative(f.root,entry.file));
    entry.dev = plan.storageIdentity[0];
  }
  f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?', JSON.stringify(plan), f.id);
  await assert.rejects(f.retry(), {code:'CLEANUP_STORAGE'});
  assert.equal(eligibility(), true);
  await f.close();
  f.open();
  assert.equal(eligibility(), true);
  const oldFile = path.join(plan.storageRoot, 'originals', 'old.flv');
  await write(oldFile,'reconnected original');
  const staged = path.join(await f.temp.create('bili-export-', f.id),'final.mp4');
  await write(staged,'work in new directory');
  const expected = [[f.original,'old recording'], [f.chunk,'old chunk'], [staged,'work in new directory'],
    [oldFile,'reconnected original'], [f.exported,'finished export']];
  const lstat = fs.lstat.bind(fs);
  const reconnected = t.mock.method(fs, 'lstat', async (file, options) => {
    const stat = await lstat(file,options);
    if (file === originalMount || file.startsWith(originalMount + path.sep)) stat.dev = BigInt(plan.storageIdentity[0]);
    return stat;
  });
  try {
    f.store.storage = {currentSession:f.id};
    try {
      await assert.rejects(f.store.finishCleanupWithoutFiles(f.id));
      assert.equal(f.store.pendingCleanup().length,1);
      assert.equal(await fs.readFile(f.original,'utf8'),'old recording');
    } finally { delete f.store.storage; }
    const wrongDatabase = t.mock.method(fs, 'lstat', async (file,options) => {
      const stat = await lstat(file,options);
      if (file === path.join(f.root,'editor.sqlite')) stat.ino += 1n;
      return stat;
    });
    try {
      await assert.rejects(f.store.finishCleanupWithoutFiles(f.id));
      assert.equal(f.store.pendingCleanup().length, 1);
    } finally { wrongDatabase.mock.restore(); }
    const saved = f.plan();
    const changed = JSON.stringify({...JSON.parse(saved),storageRoot:path.join(originalMount,'other')});
    await assert.rejects(f.store.finishCleanupWithoutFiles(f.id,{control:{
      check(){},
      stage(phase){if(phase==='records') f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?',changed,f.id);},
    }}));
    assert.equal(f.plan(),changed);
    f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?',saved,f.id);
    const result = await f.store.finishCleanupWithoutFiles(f.id);
    assert.equal(result.freedBytes, 0);
    assert.equal(result.deletedFiles, 0);
    assert.equal(result.filesPreserved, true);
    assert.ok(result.retained.some(item=>item.path===plan.storageRoot));
    assert.deepEqual(f.store.pendingCleanup(), []);
    await f.close();
    f.open();
    await f.temp.cleanupStale();
    assert.deepEqual(f.store.pendingCleanup(), []);
    const repeated = await f.store.finishCleanupWithoutFiles(f.id);
    assert.equal(repeated.freedBytes, 0);
    assert.equal(repeated.deletedFiles, 0);
    assert.equal(f.store.wasSourceDeleted(f.original), false);
    for (const [file,data] of expected) assert.equal(await fs.readFile(file,'utf8'), data);
  } finally { reconnected.mock.restore(); }
});

test('跨卷换库时仅有备用数据库不足以结束任务，原卷可核对后才收尾', async t => {
  const f = await pendingMaterial(t);
  const mount = path.join(f.base, 'old-mount');
  await fs.mkdir(mount);
  const plan = JSON.parse(f.plan());
  plan.storageRoot = path.join(mount, 'previous-data');
  plan.storageIdentity[0] = String(BigInt(f.store.cleanupStorage[0]) + 1n);
  f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?', JSON.stringify(plan), f.id);
  await assert.rejects(f.retry(), {code:'CLEANUP_STORAGE'});
  assert.equal(f.store.pendingCleanup().length, 1);

  const lstat = fs.lstat.bind(fs);
  const reconnected = t.mock.method(fs, 'lstat', async (file, options) => {
    const stat = await lstat(file,options);
    if (file === mount) stat.dev = BigInt(plan.storageIdentity[0]);
    return stat;
  });
  try {
    assert.equal((await f.retry()).storageChanged, true);
    assert.equal(await fs.readFile(f.original,'utf8'), 'old recording');
  } finally { reconnected.mock.restore(); }
});

test('逐项旧清单跨卷换库后先等原卷，原卷恢复才结清并保留两边文件', async t => {
  const f = await pendingMaterial(t);
  const plan = JSON.parse(f.plan());
  delete plan.storageRoot;
  delete plan.storageIdentity;
  const oldMount = path.join(f.base, 'old-drive'), oldRoot = path.join(oldMount, 'data');
  const oldDev = BigInt(f.store.cleanupStorage[0]) + 1n;
  const movedPath = file => path.join(oldRoot, path.relative(f.root, file));
  for (const entry of [...plan.files, ...plan.directories]) {
    entry.dev = String(oldDev);
    entry.file = movedPath(entry.file);
    entry.root = movedPath(entry.root);
  }
  const saved = JSON.stringify(plan);
  f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?', saved, f.id);
  await fs.mkdir(oldMount);
  await assert.rejects(f.retry(), {code:'CLEANUP_STORAGE'});
  assert.equal(f.plan(), saved);
  const oldOriginal = movedPath(f.original);
  await write(oldOriginal, 'original volume file');
  const lstat = fs.lstat.bind(fs);
  const attached = t.mock.method(fs, 'lstat', async (file, options) => {
    const stat = await lstat(file, options);
    if (file === oldMount || file.startsWith(oldMount + path.sep)) stat.dev = oldDev;
    return stat;
  });
  try {
    const result = await f.retry();
    assert.equal(result.storageChanged, true);
    assert.equal(result.deletedFiles, 0);
    assert.equal(f.store.pendingCleanup().length, 0);
    assert.equal(await fs.readFile(oldOriginal,'utf8'), 'original volume file');
    assert.equal(await fs.readFile(f.original,'utf8'), 'old recording');
    assert.equal(await fs.readFile(f.exported,'utf8'), 'finished export');
  } finally { attached.mock.restore(); }
});

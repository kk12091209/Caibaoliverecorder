import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../server/store.js';
import { SessionDeletion } from '../server/session-deletion.js';
import { TemporaryWorkspaces } from '../server/temp-workspaces.js';
import { temporaryCleanupOptions, reviewStorageCleanup } from '../server/storage-cleanup.js';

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
  await write(f.original, 'old recording');
  const source = f.store.addSource(f.id, f.original, 0, session.created, true);
  f.store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
  f.chunk = path.join(root, 'chunks', source.id, '00000000.flvpart');
  await write(f.chunk, 'old chunk');
  f.store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)', source.id, 0, 0, 1, f.chunk, 9);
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
  await write(f.original, 'keep');
  const result = await f.retry();
  assert.equal(result.pending, true);
  assert.ok(result.retained.some(entry => entry.path === f.original));
  assert.equal(await fs.readFile(f.original, 'utf8'), 'keep');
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

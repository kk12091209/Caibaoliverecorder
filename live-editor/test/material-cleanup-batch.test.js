import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {Store} from '../server/store.js';
import {fingerprint} from '../server/storage-files.js';
import {writeRecordedSource} from './helpers/recorded-source.js';
import {createApp, fetch} from './helpers/authenticated-app.js';

async function write(file, contents) {
  await fs.mkdir(path.dirname(file), {recursive:true});
  await fs.writeFile(file, contents);
  return file;
}

async function recording(store, name, {xml, session=store.createSession({status:'finished', title:name}), seal=false}={}) {
  const file = path.join(store.root, 'originals', name+'.flv');
  const source=await writeRecordedSource(store,session,file,{video:name,xml,seal});
  return {id:session.id, file, source};
}

// Both variants operate only inside the test's temporary directory. The opt-in
// macOS run uses a disposable disk image. CI simulates just its device number
// and mount point, keeping actual inode, timestamps, contents and SQLite files.
async function volume(t, base) {
  const mount = path.join(base, 'original-disk');
  if (process.env.CAIBO_TEST_CLEANUP_DISK_IMAGE === '1') {
    assert.equal(process.platform, 'darwin');
    const hdiutil = (...args) => promisify(execFile)('/usr/bin/hdiutil', args);
    const image = path.join(base, 'fixture.dmg');
    await hdiutil('create', '-size', '16m', '-fs', 'HFS+', '-volname', 'CaiboTest', image);
    let mounted = false;
    const connect = async () => {
      await fs.mkdir(mount, {recursive:true});
      await hdiutil('attach', '-nobrowse', '-mountpoint', mount, image);
      mounted = true;
    };
    const disconnect = async () => {
      if (mounted) await hdiutil('detach', mount);
      mounted = false;
    };
    await connect();
    return {mount, connect, disconnect, close:disconnect};
  }
  await fs.mkdir(mount);
  const parked = path.join(base, 'detached');
  const device = (await fs.stat(base, {bigint:true})).dev + 1n;
  const readVolume = async file => file===mount||file.startsWith(mount+path.sep) ? 'test:recording-volume' : 'test:library-volume';
  function onVolume(file, stat) {
    if (typeof file === 'string' && (file === mount || file.startsWith(mount+path.sep))) {
      stat.dev = typeof stat.dev === 'bigint' ? device : Number(device);
    }
    return stat;
  }
  const statSync = nativeFs.statSync.bind(nativeFs), lstat = fs.lstat.bind(fs), open=fs.open.bind(fs);
  const sync = t.mock.method(nativeFs, 'statSync', (file, options) => onVolume(file, statSync(file, options)));
  const asyncStat = t.mock.method(fs, 'lstat', async (file, options) => onVolume(file, await lstat(file, options)));
  const handles=t.mock.method(fs,'open',async(file,...args)=>{
    const handle=await open(file,...args);
    if(typeof file==='string' && file.startsWith(mount+path.sep)) {
      const stat=handle.stat.bind(handle);
      handle.stat=async options=>onVolume(file,await stat(options));
    }
    return handle;
  });
  return {mount, readVolume, connect:() => fs.rename(parked, mount), disconnect:() => fs.rename(mount, parked),
    close() {sync.mock.restore();asyncStat.mock.restore();handles.mock.restore();}};
}

async function openApp(data, projectRoot, readCleanupVolume) {
  const app = await createApp({data, projectRoot, readCleanupVolume, port:0, noRecorder:true, automaticClean:false,
    preparation:false, compact:false, updatesAutoCheck:false, ffmpeg:process.execPath, ffprobe:process.execPath});
  // Release maintenance at a known transition (restart or reconnection).
  app.deletionMaintenance.next = Infinity;
  await app.startupRecovery;
  await app.deletionMaintenance.running;
  app.ingestor.stop();
  return app;
}

async function request(app, ids, confirmed = true) {
  const response = await fetch(app.runtime.origin+'/api/sessions/cleanup-batch', {method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify({ids,confirmed})});
  return {status:response.status, result:await response.json()};
}

const missing = file => assert.rejects(fs.stat(file), {code:'ENOENT'});

test('仅有旧确认标记时，用原片与分片封口指纹辨认本机文件',async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-batch-sealed-')));
  const store=new Store(root);
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  const material=await recording(store,'sealed');
  store.run('INSERT INTO source_storage(source,fingerprint) VALUES(?,?)',material.source.id,
    fingerprint(await fs.stat(material.file,{bigint:true})));
  const chunk=await write(path.join(root,'chunks',material.source.id,'00000000.flvpart'),'sealed chunk');
  store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)',material.source.id,0,0,1,chunk,12);
  store.run('INSERT INTO chunk_identities VALUES(?,?,?,?,?,?)',material.source.id,0,'digest',
    fingerprint(await fs.stat(chunk,{bigint:true})),'{}','keys');
  const xml=await write(material.source.xml,'no ownership receipt');
  store.confirmDeletion(material.id);
  // Model a confirmation clock tick that lags behind NTFS's timestamp.
  const confirmed=new Date(Number((await fs.stat(chunk,{bigint:true})).ctimeNs/1_000_000n)-20).toISOString();
  store.run("UPDATE sessions SET deleted_at=?,purge_started_at=?,purge_plan='new' WHERE id=?",confirmed,confirmed,material.id);
  const result=await store.deleteSession(material.id,true,{batch:true});
  assert.equal(result.pending,false);
  assert.equal(result.deletedFiles,2);
  assert.equal(result.freedBytes,Buffer.byteLength('sealed')+Buffer.byteLength('sealed chunk'));
  await missing(material.file);await missing(chunk);
  assert.equal(await fs.readFile(xml,'utf8'),'no ownership receipt');
});

test('同库仅确认过但未盘点的任务批量处理时保留后来放入的同名原片',async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-batch-replaced-')));
  const store=new Store(root);
  t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
  const material=await recording(store,'replaced');
  store.confirmDeletion(material.id);
  await new Promise(resolve=>setTimeout(resolve,10));
  await fs.rename(material.file,material.file+'.old');
  await write(material.file,'another recording');
  const result=await store.deleteSession(material.id,true,{batch:true});
  assert.equal(result.pending,false);assert.equal(result.deletedFiles,0);
  assert.equal(await fs.readFile(material.file,'utf8'),'another recording');
  assert.equal(await fs.readFile(material.file+'.old','utf8'),'replaced');
});

test('一批清理三条真实任务，原盘重连后只补清仍匹配且独占的文件', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-cleanup-batch-')));
  let disk, app;
  t.after(async () => {
    await app?.close();
    await disk?.close();
    await fs.rm(base, {recursive:true, force:true});
  });
  disk = await volume(t, base);
  const oldRoot = path.join(disk.mount, 'data'), current = path.join(base, 'current');
  let offline, replaced, shared, archive, notes;
  const old = new Store(oldRoot);
  if(disk.readVolume)old.readCleanupVolume=disk.readVolume;
  try {
    offline = await recording(old, 'offline',{xml:'<chat/>',seal:true});
    replaced = (await recording(old,'offline-part2',{session:{id:offline.id},seal:true})).file;
    notes = await write(offline.file.replace(/\.flv$/, '.txt'), 'user timecodes');
    shared = offline.source.xml;
    archive = await write(path.join(oldRoot, 'archives', 'movie.mp4'), 'archived video');
    old.run('UPDATE sessions SET archive=? WHERE id=?', archive, offline.id);
    const unlink = fs.unlink.bind(fs);
    const lock = t.mock.method(fs, 'unlink', async file => {
      if (file.startsWith(oldRoot+path.sep)) throw Object.assign(new Error('locked fixture'), {code:'EBUSY'});
      return unlink(file);
    });
    try { await assert.rejects(old.deleteSession(offline.id, true), {code:'EBUSY'}); }
    finally { lock.mock.restore(); }
    const plan = JSON.parse(old.get('SELECT purge_plan FROM sessions WHERE id=?', offline.id).purge_plan);
    assert.deepEqual(plan.files.map(entry => entry.file).sort(), [offline.file,replaced,shared].sort());
    assert.ok(plan.fileWarnings.some(entry=>entry.path===archive));
  } finally { old.close(); }

  await fs.mkdir(current);
  await fs.copyFile(path.join(oldRoot,'editor.sqlite'), path.join(current,'editor.sqlite'));
  await disk.disconnect();
  await missing(offline.file);
  async function pendingIds() {
    const state = await (await fetch(app.runtime.origin+'/api/state')).json();
    return state.pendingCleanup.map(row => row.id);
  }
  app = await openApp(current, base, disk.readVolume);
  const local = await recording(app.store, 'local',{seal:true});
  const manual = await recording(app.store, 'already removed');
  const untouched = await recording(app.store, 'untouched');
  const currentTwin = await write(path.join(current,'originals','offline.flv'), 'new library file');
  const unrelated = await write(path.join(current,'originals','notes.txt'), 'notes');
  const output = await write(path.join(base,'exports','done.mp4'), 'export');
  app.store.run("INSERT INTO jobs(id,session,status,file,data) VALUES('export',?,'done',?,'{}')", local.id, output);
  app.store.confirmDeletion(local.id);
  app.store.confirmDeletion(manual.id);
  await fs.unlink(manual.file);
  const selected = await pendingIds();
  assert.deepEqual([...selected].sort(), [local.id,manual.id,offline.id].sort());
  const late = await recording(app.store, 'another pending task');
  app.store.confirmDeletion(late.id);

  assert.equal((await request(app, selected, false)).status, 400);
  assert.equal((await request(app, [...selected, untouched.id])).status, 409);
  assert.equal(await fs.readFile(local.file,'utf8'), 'local');
  assert.equal(app.store.get('SELECT COUNT(*) AS n FROM cleanup_batch_requests').n, 0);

  const {status,result} = await request(app, selected);
  assert.equal(status, 200);
  assert.equal(result.completed, 3, JSON.stringify(result));
  assert.equal(result.pending, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.freedBytes, Buffer.byteLength('local'));
  assert.equal(result.deletedFiles, 1);
  const byId = new Map(result.results.map(row => [row.id,row]));
  assert.equal(byId.get(local.id).deletedFiles, 1);
  assert.equal(byId.get(manual.id).freedBytes, 0);
  assert.equal(byId.get(offline.id).freedBytes, 0);
  assert.equal(byId.get(offline.id).deferredFiles, 3);
  assert.equal(result.deferredFiles, 3);
  assert.deepEqual(await pendingIds(), [late.id]);
  await missing(local.file);
  assert.equal(await fs.readFile(late.file,'utf8'), 'another pending task');
  assert.equal(app.store.get("SELECT session FROM jobs WHERE id='export'").session, null);
  const keep = new Map([[output,'export'],[unrelated,'notes'],[currentTwin,'new library file'],[untouched.file,'untouched']]);
  async function preserved() {
    for (const [file,contents] of keep) assert.equal(await fs.readFile(file,'utf8'), contents, file);
  }
  await preserved();
  await app.close();
  app = await openApp(current, base, disk.readVolume);
  const replay = await request(app, selected);
  assert.equal(replay.status, 200);
  assert.ok(replay.result.results.every(row => row.alreadyFinished));
  assert.equal(replay.result.freedBytes, 0);
  assert.equal(replay.result.deferredFiles, 0);
  const receipts = () => app.store.all('SELECT path FROM deferred_cleanup WHERE session=?', offline.id);
  const tick = async () => { app.deletionMaintenance.next = 0; await app.deletionMaintenance.tick(); };
  await tick();
  assert.equal(receipts().length, 3);
  await disk.connect();
  await fs.rename(replaced, path.join(oldRoot,'previous-recording.flv'));
  await write(replaced, 'replacement recording');
  const reconnected = new Store(oldRoot);
  try {
    const other = await recording(reconnected, 'old-disk-neighbor');
    reconnected.run('UPDATE sources SET xml=? WHERE id=?', shared, other.source.id);
    reconnected.run("INSERT INTO jobs(id,session,status,file,data) VALUES('old-export',?,'done',?,'{}')", offline.id, archive);
    keep.set(other.file,'old-disk-neighbor');
  } finally { reconnected.close(); }
  keep.set(replaced,'replacement recording');
  keep.set(notes,'user timecodes');
  keep.set(shared,'<chat/>');
  keep.set(archive,'archived video');
  await tick();
  await missing(offline.file);
  assert.deepEqual(receipts(), []);
  await preserved();

  await write(offline.file, 'replacement after cleanup');
  await tick();
  assert.equal(await fs.readFile(offline.file, 'utf8'), 'replacement after cleanup');
  await preserved();
});

test('一条任务部分释放后遇到占用，其余任务继续，重启后仅处理尚未完成的文件', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-cleanup-interrupted-')));
  const data = path.join(base, 'data');
  let app;
  t.after(async () => { await app?.close(); await fs.rm(base, {recursive:true, force:true}); });
  app = await openApp(data, base);
  const partial = await recording(app.store, 'first',{xml:'companion',seal:true});
  const locked = partial.source.xml;
  const other = await recording(app.store, 'second',{seal:true});
  const metadata=async()=>Object.fromEntries(Object.entries(await fs.stat(locked,{bigint:true}))
    .filter(([name])=>['dev','ino','size','atimeNs','mtimeNs','ctimeNs','birthtimeNs','nlink'].includes(name)).map(([name,value])=>[name,String(value)]));
  let beforeRead,afterRead,saved;
  for (const row of [partial,other]) app.store.confirmDeletion(row.id);
  const unlink = fs.unlink.bind(fs);
  const lock = t.mock.method(fs, 'unlink', async file => {
    if (file === locked) throw Object.assign(new Error('locked fixture'), {code:'EBUSY'});
    return unlink(file);
  });
  try {
    const {status,result} = await request(app, [partial.id,other.id]);
    assert.equal(status, 200);
    assert.equal(result.completed, 1, JSON.stringify(result));
    assert.equal(result.pending, 1);
    assert.equal(result.deletedFiles, 2);
    assert.equal(result.freedBytes, Buffer.byteLength('firstsecond'));
    assert.equal(result.results.find(row => row.id === partial.id).freedBytes, Buffer.byteLength('first'));
    await missing(partial.file);
    await missing(other.file);
    saved=JSON.parse(app.store.get('SELECT purge_plan FROM sessions WHERE id=?',partial.id).purge_plan).files.find(entry=>entry.file===locked);
    beforeRead=await metadata();
    assert.equal(await fs.readFile(locked,'utf8'), 'companion');
    afterRead=await metadata();
  } finally { lock.mock.restore(); }
  await write(partial.file, 'replacement first');
  await app.close();
  app = await openApp(data, base);
  app.deletionMaintenance.next = 0;
  await app.deletionMaintenance.tick();
  assert.deepEqual(app.store.pendingCleanup(), []);
  if (await fs.stat(locked).catch(error=>{if(error.code!=='ENOENT')throw error;})) {
    const retained=app.store.retainedCleanup().find(row=>row.session===partial.id);
    const deferred=app.store.all('SELECT path,reason FROM deferred_cleanup WHERE session=?',partial.id);
    assert.fail(JSON.stringify({retained,deferred,saved,beforeRead,afterRead,afterRetry:await metadata()}));
  }
  assert.equal(await fs.readFile(partial.file,'utf8'), 'replacement first');
  const replay = await request(app, [partial.id,other.id]);
  assert.equal(replay.result.freedBytes, 0);
  assert.equal(replay.result.deletedFiles, 0);
});

for(const edited of [false,true]) {
  test(`重试清理时弹幕文件的 ctime 变化，${edited?'已改写的文件保留':'内容相同的已登记文件删除'}`,async t=>{
    const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-xml-retry-')));
    const store=new Store(base);
    store.readCleanupVolume=async()=>null;
    t.after(async()=>{store.close();await fs.rm(base,{recursive:true,force:true});});
    const material=await recording(store,'recording',{xml:'<i>recorded chat</i>',seal:true});
    const sidecar=material.source.xml,unlink=fs.unlink.bind(fs);
    store.confirmDeletion(material.id);
    const held=t.mock.method(fs,'unlink',async file=>{
      if(file===sidecar)throw Object.assign(new Error('occupied fixture'),{code:'EBUSY'});
      return unlink(file);
    });
    try {await assert.rejects(store.deleteSession(material.id,true,{batch:true}),{code:'EBUSY'});}
    finally {held.mock.restore();}
    const saved=await fs.stat(sidecar,{bigint:true});
    if(edited)await fs.writeFile(sidecar,'<i>modified chat</i>');
    // Force the same timestamp observation on path and handle queries to
    // exercise the identity decision independently of the host filesystem.
    function stamp(file,stat) {
      if(file===sidecar){stat.mtimeNs=saved.mtimeNs;stat.ctimeNs=saved.ctimeNs+50_000_000n;}
      return stat;
    }
    const lstat=fs.lstat.bind(fs),open=fs.open.bind(fs);
    t.mock.method(fs,'lstat',async(file,options)=>stamp(file,await lstat(file,options)));
    t.mock.method(fs,'open',async(file,...args)=>{
      const handle=await open(file,...args);
      if(file===sidecar){const stat=handle.stat.bind(handle);handle.stat=async options=>stamp(file,await stat(options));}
      return handle;
    });
    const result=await store.deleteSession(material.id,true,{batch:true});
    assert.equal(result.ok,true);
    if (edited) {
      assert.equal(await fs.readFile(sidecar,'utf8'),'<i>modified chat</i>');
      assert.ok(result.retained.some(entry=>entry.path===sidecar));
    } else await missing(sidecar);
  });
}

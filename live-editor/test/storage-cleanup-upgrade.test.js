import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Store } from '../server/store.js';
import { TemporaryWorkspaces } from '../server/temp-workspaces.js';
import { RenderCache } from '../server/render-cache.js';
import { minimalMp4 } from './helpers/mp4-fixture.js';
import { temporaryCleanupOptions, reviewStorageCleanup, reconcileTemporaryReceipts } from '../server/storage-cleanup.js';

const markerName = '.bili-temp-owner.json';
const missing = file => assert.rejects(fs.access(file), { code: 'ENOENT' });

test('旧素材保留记录损坏时，启动扫描和设置页都不移除该素材的暂存文件',async t=>{
  const f=await fixture(t), previous=f.manager(), id='invalid-receipt';
  const directory=await previous.create('bili-export-',id), file=path.join(directory,'final.mp4');
  await fs.writeFile(file,'unfinished');
  f.store.run('INSERT INTO cleanup_retained VALUES(?,?,?)',id,'旧素材','[');
  const current=f.restart();
  await current.cleanupStale();
  await reconcileTemporaryReceipts(f.store,current);
  const snapshot=await reviewStorageCleanup(f.store,current);
  const reviewed=snapshot.workspaces.find(row=>row.path===directory);
  assert.ok(reviewed);
  assert.equal(reviewed.files[0].confirmation,undefined);
  assert.equal(await fs.readFile(file,'utf8'),'unfinished');
  assert.equal(f.store.get('SELECT paths FROM cleanup_retained WHERE session=?',id).paths,'[');
});

test('启动扫描不抢先清理持有卷或数据库凭据的未决素材，交给核对后的删除流程',async t=>{
  const f=await fixture(t), previous=f.manager(), expected=[];
  for(const proof of [{storageDatabase:['9','7']},{storageVolume:'darwin:'+'e'.repeat(64)}]){
    const session=f.store.createSession({status:'finished'}), id=session.id;
    const directory=await previous.create('bili-export-',id), file=path.join(directory,'final.mp4');
    await fs.writeFile(file,'workspace on current disk');
    f.store.confirmDeletion(id);
    const plan={storageRoot:f.store.root,storageIdentity:f.store.cleanupStorage,pending:true,files:[],directories:[],...proof};
    f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?',JSON.stringify(plan),id);
    expected.push({id,directory,file});
  }
  const unrelated=await previous.create('bili-export-','finished-orphan');
  await fs.writeFile(path.join(unrelated,'final.mp4'),'finished workspace');
  const current=f.restart();
  await current.cleanupStale();
  await missing(unrelated);
  for(const {file} of expected)assert.equal(await fs.readFile(file,'utf8'),'workspace on current disk');

  const {id,directory}=expected[0];
  const plan={storageRoot:f.store.root,storageIdentity:f.store.cleanupStorage,storageDatabase:f.store.cleanupDatabase,pending:true,files:[],directories:[]};
  f.store.run('UPDATE sessions SET purge_plan=? WHERE id=?',JSON.stringify(plan),id);
  f.store.temporaryWorkspaces=current;
  assert.equal((await f.store.deleteSession(id,true,{batch:true})).pending,false);
  await missing(directory);
  assert.equal(await fs.readFile(expected[1].file,'utf8'),'workspace on current disk');
});

test('位置存疑的批量任务只回收旧登记精确匹配的暂存，同名替换与新缓存均保留', async t => {
  const f = await fixture(t), manager = f.manager(), id = 'prior-session';
  const work = await manager.create('bili-export-',id);
  const old = path.join(work,'video.mp4'), replaced = path.join(work,'final.mp4');
  await fs.writeFile(old,'registered scratch');
  await fs.writeFile(replaced,'old scratch');
  const unlink = fs.unlink.bind(fs);
  const lock = t.mock.method(fs,'unlink',async file=>{
    if (file === old || file === replaced) throw Object.assign(new Error('locked'),{code:'EBUSY'});
    return unlink(file);
  });
  try { assert.equal(await manager.finish(work), false); } finally { lock.mock.restore(); }
  // Simulate deletion confirmation after the two files were registered.
  const startedAt = new Date(Number((await fs.stat(old,{bigint:true})).ctimeNs / 1000000n) + 2).toISOString();
  await new Promise(resolve=>setTimeout(resolve,Math.max(1,Date.parse(startedAt)-Date.now()+5)));
  await fs.rename(replaced,replaced+'.prior');
  await fs.writeFile(replaced,'different scratch');
  const fresh = await manager.create('bili-export-',id);
  const noProof = path.join(fresh,'video.mp4');
  await fs.writeFile(noProof,'new workspace with same session');
  const recentLock=t.mock.method(fs,'unlink',async file=>{
    if(file===noProof)throw Object.assign(new Error('locked'),{code:'EBUSY'});
    return unlink(file);
  });
  try { assert.equal(await manager.finish(fresh),false); } finally { recentLock.mock.restore(); }
  const current = f.restart();
  const result = await current.removeJournaledSession(id,{startedAt});
  assert.equal(result.deletedFiles,1);
  assert.equal(result.freedBytes,Buffer.byteLength('registered scratch'));
  await missing(old);
  assert.equal(await fs.readFile(replaced,'utf8'),'different scratch');
  assert.equal(await fs.readFile(noProof,'utf8'),'new workspace with same session');
  assert.ok(result.retained.some(item=>item.path===replaced));
  assert.ok(result.retained.some(item=>item.path===fresh));

  const cache = new RenderCache(f.data,{statfs:async()=>({bavail:100*2**30,bsize:1})});
  try {
    assert.equal(await cache.retainedSessionLocation(id),null);
    const emptyKey=path.join(cache.root,id,'0'.repeat(64));
    await fs.mkdir(emptyKey,{recursive:true});
    const meta=path.join(emptyKey,'desktop.ini');
    await fs.writeFile(meta,'desktop metadata');
    assert.equal(await cache.retainedSessionLocation(id),null);
    assert.equal(await fs.readFile(meta,'utf8'),'desktop metadata');
    const lease = await cache.build({version:1,sessionId:id,sourceId:'source',startMs:0,endMs:1000,
      sourceFingerprint:'same source',profileHash:'60fps',assHash:'chat'},file=>fs.writeFile(file,minimalMp4));
    lease.release();
    assert.equal((await cache.retainedSessionLocation(id)).path,path.join(cache.root,id));
    assert.deepEqual(await fs.readFile(lease.file),minimalMp4);
  } finally { await cache.close(); }
});

async function fixture(t, dataName = 'data') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-upgrade-cleanup-'));
  const data = path.join(root, dataName), temp = path.join(data, 'temp');
  let store = new Store(data);
  t.after(async () => { store.close(); await fs.rm(root, { recursive: true, force: true }); });
  const manager = () => new TemporaryWorkspaces(temp, { ...temporaryCleanupOptions(store), processAlive: () => false });
  return {
    root, data, temp, manager, get store() { return store; },
    restart() { store.close(); store = new Store(data); return manager(); },
  };
}

test('r6 工作区跨更新恢复，已删除素材的已知文件可释放，未知文件可复核和单项确认', async t => {
  const f = await fixture(t);
  let previous = process.env.CAIBO_R6_EDITOR;
  if (!previous && process.env.CAIBO_PREVIOUS_DESKTOP) {
    const editor = path.join(path.dirname(process.env.CAIBO_PREVIOUS_DESKTOP), '程序组件', 'live-editor');
    const info = JSON.parse((await fs.readFile(path.join(editor, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
    // Installer QA uses the latest stable package, which may already recover these files.
    if (info.version === '0.4.8' && info.buildRevision === 6) previous = editor;
  }
  const R6 = previous ? (await import(pathToFileURL(path.join(previous, 'server', 'temp-workspaces.js')).href)).TemporaryWorkspaces : TemporaryWorkspaces;
  const old = new R6(f.temp, { processAlive: () => false });
  const directory = await old.create('bili-export-', 'deleted-yesterday');
  assert.equal(f.store.session('deleted-yesterday'), undefined);
  const large = path.join(directory, 'video.mp4'), split = path.join(directory, 'part-0-block-0.mp4');
  const gift = path.join(directory, 'gift-default-gift.png'), review = path.join(directory, 'check-me.txt');
  for (const file of [large, split, gift, review]) await fs.writeFile(file, Buffer.alloc(8192));
  old.active.clear(); // The previous service exited before it could remove this work.
  if (previous) {
    await old.cleanupStale();
    await fs.access(large); // Release r6 rejects the entire set.
  }
  const unverified = path.join(f.temp, 'bili-export-unverified');
  await fs.mkdir(unverified);
  await fs.writeFile(path.join(unverified, 'final.mp4'), 'no ownership evidence');
  const pending = await old.create('bili-export-', 'deleted-yesterday');
  const final = path.join(pending, 'final.mp4');
  await fs.writeFile(final, 'only encoded copy');
  // An old record may still point to a workspace even if its retained marker
  // was lost. The upgrade must preserve its staged video.
  f.store.run("INSERT INTO jobs(id,status,file,data) VALUES('waiting','save_failed','',?)", JSON.stringify({pendingPublication:{directory:pending}}));
  const original = path.join(f.data, 'originals', 'neighbor.flv'), exported = path.join(f.root, 'exported.mp4');
  await fs.mkdir(path.dirname(original));
  await fs.writeFile(original, 'another recording');
  await fs.writeFile(exported, 'already saved');
  f.store.run('INSERT INTO cleanup_retained VALUES(?,?,?)', 'deleted-yesterday', '昨日素材', JSON.stringify([{path:review,reason:'待核实'}]));

  const current = f.restart();
  assert.ok(current.isReferenced(pending), JSON.stringify(f.store.all("SELECT id, data FROM jobs")));
  await current.cleanupStale();
  for (const file of [large, split, gift]) await missing(file);
  const snapshot = await reviewStorageCleanup(f.store, current);
  assert.equal(snapshot.removedBytes, 8192 * 3);
  assert.ok(snapshot.usage.temporary.bytes >= 8192);
  assert.equal(snapshot.workspaces.find(item => item.path === pending).status, 'retained');
  assert.ok(!snapshot.workspaces.some(item => item.path === unverified));
  const noProof = (await current.review()).find(item => item.path === unverified);
  assert.equal(noProof.status, 'unverified');
  assert.equal(noProof.files[0].confirmation, undefined);
  const entry = snapshot.workspaces.find(item => item.path === directory).files[0];
  assert.equal(entry.name, 'check-me.txt');
  const selection = { directory: path.basename(directory), file: entry.name, confirmation: entry.confirmation };
  await assert.rejects(current.removeReviewed(selection), /确认/);
  await current.removeReviewed({ ...selection, confirmed:true });
  await reconcileTemporaryReceipts(f.store, current);
  assert.deepEqual(f.store.retainedCleanup(), []);
  await missing(directory);
  assert.equal(await fs.readFile(final,'utf8'), 'only encoded copy');
  assert.equal(await fs.readFile(original,'utf8'), 'another recording');
  assert.equal(await fs.readFile(exported,'utf8'), 'already saved');
  await fs.access(path.join(unverified,'final.mp4'));
});

test('录制核心命令补全标记计入目录用量，陌生运行文件不会触发素材清理面板', async t => {
  const f = await fixture(t), temporary = f.manager();
  const directory = path.join(f.temp, 'system-commandline-sentinel-files');
  const marker = path.join(directory, 'dotnet-suggest-registration-BililiveRecorder.Cli, Version=0.4.9.0, Culture=neutral, PublicKeyToken=null');
  const contents = 'dotnet-suggest output';
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(marker, contents);
  await temporary.cleanupStale();
  const snapshot = await reviewStorageCleanup(f.store, temporary);
  assert.equal(snapshot.usage.temporary.bytes, Buffer.byteLength(contents));
  assert.deepEqual(snapshot.workspaces, []);
  assert.equal(snapshot.removedBytes, 0);

  const other = path.join(directory, 'unknown.mp4');
  await fs.writeFile(other, 'preserve this');
  await temporary.cleanupStale();
  const withUnknown = await reviewStorageCleanup(f.store, temporary);
  assert.deepEqual(withUnknown.workspaces, []);
  assert.equal((await temporary.review()).find(item => item.path === directory)?.status, 'unverified');
  assert.equal(await fs.readFile(marker, 'utf8'), contents);
  assert.equal(await fs.readFile(other, 'utf8'), 'preserve this');
});

test('小红书浏览器运行目录计入暂存用量，但不会触发素材待核对', async t => {
  const f = await fixture(t), temporary = f.manager();
  const browser = path.join(f.temp, 'xhs-browser-VCb1mP');
  const browserFile = path.join(browser, 'Default', 'Preferences');
  const browserContents = '{"profile":{}}';
  await fs.mkdir(path.dirname(browserFile), { recursive: true });
  await fs.writeFile(browserFile, browserContents);

  await temporary.cleanupStale();
  const known = await reviewStorageCleanup(f.store, temporary);
  assert.equal(known.usage.temporary.bytes, Buffer.byteLength(browserContents));
  assert.deepEqual(known.workspaces, []);
  assert.equal(known.removedBytes, 0);

  const unknownFile = path.join(f.temp, '5da64631-0e55-4184-ab0f-871292931750.tmp');
  const similarFile = path.join(f.temp, 'xhs-browser-A1b2C3');
  const otherDirectory = path.join(f.temp, 'xhs-browser-manual-backup');
  await fs.writeFile(unknownFile, 'unknown');
  await fs.writeFile(similarFile, 'a file');
  await fs.mkdir(otherDirectory);

  await temporary.cleanupStale();
  const mixed = await reviewStorageCleanup(f.store, temporary);
  assert.deepEqual(mixed.workspaces, []);
  assert.equal(mixed.usage.temporary.bytes, Buffer.byteLength(browserContents + 'unknowna file'));
  assert.deepEqual(new Map((await temporary.review()).map(entry => [entry.path, entry.status])), new Map([
    [unknownFile, 'unverified'], [similarFile, 'unverified'], [otherDirectory, 'unverified'],
  ]));
  assert.equal(await fs.readFile(browserFile, 'utf8'), browserContents);
  assert.equal(await fs.readFile(unknownFile, 'utf8'), 'unknown');
});

test('旧版样式预览不是素材残留，程序退出后仍可回收其工作文件', async t => {
  const f = await fixture(t), running = f.manager();
  const directory = await running.create('bili-export-', 'style-preview');
  await fs.writeFile(path.join(directory, 'part-0.ass'), 'preview subtitles');
  async function verifyHidden(manager) {
    const snapshot = await reviewStorageCleanup(f.store, manager, { usageIfRetained:true });
    assert.deepEqual(snapshot.workspaces, []);
    assert.equal(snapshot.usage, null);
  }
  await verifyHidden(running);
  const restarted = f.restart();
  await verifyHidden(restarted);
  await restarted.cleanupStale();
  await missing(directory);
});

test('旧版登记的普通桌面文件可结束核对，同名目录和陌生文件仍保留记录', async t => {
  const f = await fixture(t), manager = f.manager();
  const directory = await manager.create('bili-export-', 'deleted-session');
  const metadata = path.join(directory, 'Desktop.ini');
  const unknown = path.join(directory, 'notes.tmp');
  const folder = path.join(directory, 'Thumbs.db');
  await fs.writeFile(metadata, 'folder settings');
  await fs.writeFile(unknown, 'keep');
  await fs.mkdir(folder);
  const entries = [metadata, unknown, folder].map(file => ({path:file, reason:'待核实'}));
  f.store.run('INSERT INTO cleanup_retained VALUES(?,?,?)', 'deleted-session', '旧素材', JSON.stringify(entries));
  const restarted = f.restart();
  await reconcileTemporaryReceipts(f.store, restarted);
  assert.deepEqual(f.store.retainedCleanup()[0].retained, entries.slice(1));
  const snapshot = await reviewStorageCleanup(f.store, restarted, { usageIfRetained:true });
  assert.deepEqual(snapshot.workspaces[0].files.map(file => file.name).sort(), ['Thumbs.db', 'notes.tmp']);
  assert.equal(await fs.readFile(metadata, 'utf8'), 'folder settings');
});

test('数据路径含 emoji 时，其他素材引用的工作文件仍受保护', async t => {
  const f = await fixture(t, '录像 🎥'), original = f.manager();
  const directory = await original.create('bili-export-', 'deleted-session');
  const file = path.join(directory, 'part-0.mp4');
  await fs.writeFile(file, 'used in another recording');
  const other = f.store.createSession({status:'finished'});
  f.store.addSource(other.id, file);
  const current = f.restart();
  await current.cleanupStale();
  assert.equal(await fs.readFile(file, 'utf8'), 'used in another recording');
});

test('设置页先查素材残留，空时跳过目录用量，有残留时返回完整统计', async t => {
  const f = await fixture(t), temporary = f.manager();
  const material = f.store.createSession({ status: 'finished' });
  const current = await temporary.create('bili-export-', material.id);
  await fs.writeFile(path.join(current, 'part-0.mp4'), 'live job');
  for (const directory of ['originals', 'chunks', 'render-cache/v1']) {
    const target = path.join(f.data, directory);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'sample'), 'data');
  }
  const directories = [];
  const list = fs.readdir.bind(fs);
  const mock = t.mock.method(fs, 'readdir', (directory, ...options) => {
    directories.push(directory);
    return list(directory, ...options);
  });
  const inspect = () => reviewStorageCleanup(f.store, temporary, { usageIfRetained: true });
  const empty = await inspect();
  assert.deepEqual(empty.workspaces, []);
  assert.equal(empty.usage, null);
  assert.deepEqual(directories, [f.temp]);

  const old = await temporary.create('bili-export-', 'deleted-session');
  await fs.writeFile(path.join(old, 'retained.txt'), 'review this');
  const snapshot = await inspect();
  mock.mock.restore();
  assert.deepEqual(snapshot.workspaces.map(item => item.path), [old]);
  assert.deepEqual(snapshot.usage, (await reviewStorageCleanup(f.store, temporary)).usage);
  for (const kind of ['originals', 'chunks', 'cache']) assert.equal(snapshot.usage[kind].bytes, 4);
});

test('完成素材删除后仅显示仍存在的已关联暂存，通用临时文件保持原样', async t => {
  const f = await fixture(t), original = f.manager();
  const material = f.store.createSession({ status: 'finished' });
  const directory = await original.create('bili-export-', material.id);
  const leftover = path.join(directory, 'keep-me.txt');
  const generic = path.join(f.temp, '3db91fff-81ae-4a75-b237-de1efc6e0067.tmp');
  await fs.writeFile(leftover, 'retained for review');
  await fs.writeFile(generic, 'runtime temporary data');
  await original.create('bili-probe-', 'old-empty-workspace');

  const temporary = f.restart();
  f.store.temporaryWorkspaces = temporary;
  const review = () => reviewStorageCleanup(f.store, temporary);
  assert.deepEqual((await review()).workspaces, []);

  assert.equal((await f.store.deleteSession(material.id, true)).pending, true);
  assert.equal(f.store.pendingCleanup().length, 1);
  assert.deepEqual((await review()).workspaces, []);

  assert.equal((await f.store.deleteSession(material.id, true, { keepRetained: true })).ok, true);
  const { workspaces } = await review();
  assert.deepEqual(workspaces.map(item => item.path), [directory]);
  assert.equal(workspaces[0].sessionId, material.id);
  assert.equal(workspaces[0].files[0].name, 'keep-me.txt');
  assert.ok(workspaces[0].files[0].confirmation);

  // A surviving receipt still identifies the file if the ownership marker is lost.
  await fs.unlink(path.join(directory, markerName));
  await fs.writeFile(path.join(directory, 'neighbor.tmp'), 'unrelated');
  const withoutMarker = (await review()).workspaces;
  assert.deepEqual(withoutMarker.map(item => item.path), [directory]);
  assert.deepEqual(withoutMarker[0].files.map(file => file.name), ['keep-me.txt']);
  assert.equal(withoutMarker[0].bytes, Buffer.byteLength('retained for review'));
  assert.equal(withoutMarker[0].files[0].confirmation, undefined);

  await fs.unlink(leftover);
  await fs.writeFile(path.join(directory, 'unrelated.txt'), 'not in the cleanup receipt');
  assert.deepEqual((await review()).workspaces, []);
  assert.equal(await fs.readFile(generic, 'utf8'), 'runtime temporary data');
});

test('临时文件按项重试，重启后保留同路径的替换文件和新增文件', async t => {
  const f = await fixture(t), before = f.manager();
  const directory = await before.create('bili-export-', 'old-cut');
  const locked = path.join(directory,'part-0.mp4'), free = path.join(directory,'part-1.mp4');
  await fs.writeFile(locked,'old locked');
  await fs.writeFile(free,'free');
  before.active.clear();
  const unlink = fs.unlink.bind(fs);
  const mock = t.mock.method(fs,'unlink',file => file===locked ?
    Promise.reject(Object.assign(new Error('locked'),{code:'EBUSY'})) : unlink(file));
  try { await before.cleanupStale(); } finally { mock.mock.restore(); }
  await missing(free);
  assert.equal((await before.review())[0].files.find(file=>file.name==='part-0.mp4').status,'waiting');
  const newer = path.join(directory,'part-2.mp4');
  await fs.writeFile(locked,'same name, different file');
  await fs.writeFile(newer,'new file');
  const after = f.restart();
  await after.cleanupStale();
  assert.equal(await fs.readFile(locked,'utf8'),'same name, different file');
  assert.equal(await fs.readFile(newer,'utf8'),'new file');
  const entry = (await after.review())[0].files.find(file=>file.name==='part-0.mp4');
  await fs.appendFile(locked,' changed after review');
  await assert.rejects(after.removeReviewed({directory:path.basename(directory),file:entry.name,confirmation:entry.confirmation,confirmed:true}), /已变化/);
  await fs.access(path.join(directory,markerName));
});

test('Mac 单个临时文件禁止删除时仍清理下一项，恢复后重启可重试', {skip:process.platform!=='darwin'},async t=>{
  const f=await fixture(t),before=f.manager();
  const directory=await before.create('bili-export-','mac-retry');
  const locked=path.join(directory,'part-0.mp4'),free=path.join(directory,'part-1.mp4');
  await fs.writeFile(locked,'held');await fs.writeFile(free,'free');before.active.clear();
  // An open handle doesn't block unlink on macOS. Restrict the parent
  // for one real unlink only. Changing the file would invalidate its receipt.
  const mode=(await fs.stat(directory)).mode&0o777, unlink=fs.unlink.bind(fs);
  let denied;
  const attempt=t.mock.method(fs,'unlink',async file=>{
    if(file!==locked)return unlink(file);
    await fs.chmod(directory,0o500);
    try { return await unlink(file); }
    catch(error){denied=error.code;throw error;}
    finally {await fs.chmod(directory,mode);}
  });
  try {
    await before.cleanupStale();
    assert.ok(['EACCES','EPERM'].includes(denied));
    await missing(free);
    assert.equal(await fs.readFile(locked,'utf8'),'held');
    const review=await before.review();
    assert.equal(review[0].files.find(file=>file.name==='part-0.mp4').status,'waiting');
  } finally {
    attempt.mock.restore();
  }
  await f.restart().cleanupStale();
  await missing(directory);
});

test('在 Windows 上确实持有 NTFS 删除共享锁时，下一文件仍可释放且解锁后可重试', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), before = f.manager();
  const directory = await before.create('bili-export-','ntfs-fixture');
  const locked = path.join(directory,'part-0.mp4'), free = path.join(directory,'part-1.mp4');
  await fs.writeFile(locked,'held'); await fs.writeFile(free,'free'); before.active.clear();
  const script = path.join(f.root,'hold-lock.ps1');
  await fs.writeFile(script, 'param($File)\n$ErrorActionPreference = "Stop"\n$hold = [IO.File]::Open($File, "Open", "Read", "Read")\ntry { [Console]::WriteLine("held"); [void][Console]::ReadLine() } finally { $hold.Dispose() }');
  const holder = spawn('powershell.exe',['-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-File',script,locked],{windowsHide:true});
  const closed = once(holder,'close');
  let ready;
  try {
    ready = await Promise.race([once(holder.stdout,'data').then(([text])=>String(text)), closed.then(()=>'' )]);
    assert.match(ready,/held/);
    await before.cleanupStale();
    await missing(free);
    await fs.access(locked);
  } finally { holder.stdin.end('\n'); await closed; }
  await f.restart().cleanupStale();
  await missing(directory);
});

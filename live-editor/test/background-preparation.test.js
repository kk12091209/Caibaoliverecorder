import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { Store } from '../server/store.js';
import { BackgroundPreparation } from '../server/background-preparation.js';
import { DEFAULT_DANMAKU_STYLE, DANMAKU_STYLE_SETTING } from '../shared/danmaku-style.js';
import { DEFAULT_HIGHLIGHT_STYLE, HIGHLIGHT_SETTING } from '../shared/highlight-style.js';
import { DEFAULT_RECORDING_STYLE, RECORDING_STYLE_SETTING, originalRecordingStyle } from '../shared/recording-style.js';
import { LinkmicIndex } from '../server/linkmic.js';

const turn = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function until(check) { const deadline = Date.now() + 2000; while (!check()) { if (Date.now() > deadline) throw new Error('condition not reached'); await new Promise(resolve => setTimeout(resolve, 5)); } }
const done = { done: true, preparedSeconds: 120, totalSeconds: 120, bytes: 1024 };
async function fixture(t, { existing = [], schedulerOptions = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-background-scheduler-')), store = new Store(root);
  const state = { now: 100000, busy: '', foreground: false, calls: [], invalidated: [] };
  const add = (id, status = 'finished') => {
    const session = store.createSession({ id, title: id, status });
    const source = store.addSource(id, path.join(root, id + '.flv'), 0, session.created, status === 'finished');
    store.run('UPDATE sources SET duration=120,closed=? WHERE id=?', status === 'finished' ? 2 : 0, source.id);
    store.run('UPDATE sessions SET duration=120 WHERE id=?', id);
    return { session, source };
  };
  for (const [id, status] of existing) add(id, status);
  const media = {
    hasForegroundWork: () => state.foreground,
    async prepareNext(id, options) { state.calls.push(id); return state.prepare ? state.prepare(id, options) : done; },
    async invalidatePreparation(id) { state.invalidated.push(id); },
  };
  const options = { now: () => state.now, busyReason: () => state.busy, idleGraceMs: 0, pollMs: 10, ...schedulerOptions };
  const scheduler = new BackgroundPreparation(store, media, options), schedulers = [scheduler];
  const restart = async () => { await schedulers.at(-1).close(); const replacement = new BackgroundPreparation(store, media, options); schedulers.push(replacement); return replacement; };
  t.after(async () => {
    for (const item of schedulers) await item.close(); store.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('bili-background-scheduler-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, store, state, media, scheduler, add, restart };
}

test('关闭预处理时仍有同连接读游标，清空临时状态且可安全重启',async t=>{
  const f=await fixture(t,{existing:[['one','finished'],['two','finished']]});
  f.scheduler.enqueue('one');
  f.scheduler.reconciliation.mark('one');
  const reader=f.store.db.prepare('SELECT id FROM sessions ORDER BY id').iterate();
  assert.equal(reader.next().value.id,'one');
  try {
    await f.scheduler.close();
    assert.equal(f.store.get("SELECT COUNT(*) AS n FROM sqlite_temp_master WHERE type='trigger' AND name GLOB 'prep_reconcile_*'").n,0);
    assert.equal(reader.next().value.id,'two');
  } finally { reader.return(); }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM temp.preparation_export_dirty').n,0);
  const next=await f.restart();
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM temp.preparation_export_dirty WHERE session=?','one').n,1);
  assert.equal(next.status('one').status,'queued');
});

test('首次已完成历史不自动压制，已见活跃、新出现会话和显式历史请求可登记', async t => {
  const { scheduler, store, state, add } = await fixture(t, { existing: [['history', 'finished'], ['active', 'recording']] });
  assert.equal(scheduler.status('history'), null); assert.equal(scheduler.status('active').reason, 'selection');
  await scheduler.tick(); assert.deepEqual(state.calls, []);
  store.run("UPDATE sessions SET status='finished' WHERE id='active'"); store.run("UPDATE sources SET closed=2 WHERE session='active'");
  await scheduler.tick(); assert.equal(scheduler.status('active').reason, 'selection');
  add('new-import'); await scheduler.tick(); assert.equal(scheduler.status('new-import').reason, 'selection'); assert.deepEqual(state.calls, []);
  scheduler.enqueue('history'); await scheduler.tick(); assert.equal(scheduler.status('history').status, 'ready');
  assert.equal(scheduler.snapshot().items.length, 3);
});

test('seen 基线跨重启保留；离线期间新增的完成素材可发现，旧历史仍不自动开始', async t => {
  const { scheduler, state, add, restart } = await fixture(t, { existing: [['history', 'finished']] });
  await scheduler.close(); add('offline-new'); const next = await restart();
  await next.tick(); assert.deepEqual(state.calls, []); assert.equal(next.status('offline-new').reason,'selection'); assert.equal(next.status('history'), null);
});

test('重复 tick/wake 单 worker，prepareNext 每次只推进一块，准备进度持久', async t => {
  const { scheduler, state } = await fixture(t, { existing: [['a', 'finished']] });
  const block = deferred(); let concurrent = 0, maxConcurrent = 0;
  state.prepare = async (id, { onProgress }) => { concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent); onProgress({ preparedSeconds: 60, totalSeconds: 120, bytes: 512 }); await block.promise; concurrent--; return { ...done, done: false, preparedSeconds: 60, bytes: 512 }; };
  scheduler.enqueue('a'); const work = scheduler.tick(); await until(() => state.calls.length === 1);
  const peers = Array.from({ length: 10 }, () => scheduler.tick());
  assert.equal(scheduler.status('a').preparedSeconds, 60); assert.equal(scheduler.status('a').status, 'preparing');
  block.resolve(); await Promise.all([work, ...peers]); assert.equal(maxConcurrent, 1); assert.equal(state.calls.length, 1);
  state.prepare = null; await scheduler.tick(); assert.equal(scheduler.status('a').status, 'ready'); assert.equal(state.calls.length, 2);
});

test('前台请求等待后台取消完全结束，并在前台忙/quiet grace时禁止新块', async t => {
  const { scheduler, state } = await fixture(t, { existing: [['a', 'finished']], schedulerOptions: { idleGraceMs: 100 } });
  const settled = deferred(); let signal;
  state.prepare = async (id, options) => { signal = options.signal; await settled.promise; return done; };
  scheduler.enqueue('a'); await scheduler.tick(); state.now += 100; const work = scheduler.tick(); await until(() => !!signal);
  let yielded = false; const yielding = scheduler.yieldForForeground().then(() => { yielded = true; });
  await turn(); assert.ok(signal.aborted); assert.equal(yielded, false);
  state.foreground = true; settled.resolve(); await Promise.all([work, yielding]); assert.equal(scheduler.status('a').status, 'waiting');
  await scheduler.tick(); assert.equal(state.calls.length, 1);
  state.foreground = false; state.prepare = null; await scheduler.tick(); state.now += 99; await scheduler.tick(); assert.equal(state.calls.length, 1);
  state.now++; await scheduler.tick(); assert.equal(scheduler.status('a').status, 'ready');
});

test('多素材优先连续完成已有进度的一份，重启后仍保持顺序而不逐块轮转', async t => {
  const { scheduler, state, restart } = await fixture(t, { existing: [['a', 'finished'], ['b', 'finished']] });
  const blocks = new Map();
  state.prepare = async id => {
    const count = (blocks.get(id) || 0) + 1; blocks.set(id, count); state.now += 1000;
    return { done: count === 3, preparedSeconds: count * 40, totalSeconds: 120, bytes: count * 512 };
  };
  scheduler.enqueue('a'); scheduler.enqueue('b'); await scheduler.tick();
  assert.deepEqual(state.calls, ['a']); assert.equal(scheduler.status('a').preparedSeconds, 40);
  const next = await restart();
  await next.tick(); await next.tick();
  assert.deepEqual(state.calls, ['a', 'a', 'a']); assert.equal(next.status('a').status, 'ready');
  assert.equal(next.status('b').preparedSeconds, 0);
  await next.tick(); await next.tick(); await next.tick();
  assert.deepEqual(state.calls, ['a', 'a', 'a', 'b', 'b', 'b']); assert.equal(next.status('b').status, 'ready');
});

test('已有进度素材暂停或等待空间时让其他素材继续', async t => {
  for (const reason of ['paused', 'space']) {
    const { scheduler, state } = await fixture(t, { existing: [['a', 'finished'], ['b', 'finished']] });
    let aCalls = 0;
    state.prepare = async id => {
      state.now += 1000;
      if (id === 'b') return done;
      aCalls++;
      if (aCalls === 1) return { ...done, done: false, preparedSeconds: 60, bytes: 512 };
      if (reason === 'space') throw Object.assign(new Error('缓存容量不足'), { code: 'PREP_SPACE' });
      return done;
    };
    scheduler.enqueue('a'); scheduler.enqueue('b'); await scheduler.tick();
    if (reason === 'paused') await scheduler.pause('a'); else await scheduler.tick();
    await scheduler.tick();
    assert.equal(scheduler.status('b').status, 'ready');
    assert.equal(scheduler.status('a').preparedSeconds, 60);
    assert.equal(scheduler.status('a').status, reason === 'paused' ? 'paused' : 'waiting');
    assert.equal(state.calls.at(-1), 'b');
  }
});

test('录制/连接未知/真正波形解码均抢占；普通状态轮询不取消后台', async t => {
  for (const reason of ['recording', 'connection', 'waveform']) {
    const { scheduler, state } = await fixture(t, { existing: [[reason, 'finished']] });
    let signal; const settled = deferred();
    state.prepare = async (id, options) => { signal = options.signal; await settled.promise; return done; };
    scheduler.enqueue(reason); const work = scheduler.tick(); await until(() => !!signal);
    for (let n = 0; n < 30; n++) scheduler.snapshot(); assert.equal(signal.aborted, false);
    state.busy = reason; const busyTick = scheduler.tick(); assert.equal(signal.aborted, true);
    settled.resolve(); await Promise.all([work, busyTick]); assert.equal(scheduler.status(reason).reason, reason);
  }
});

test('全局关闭等待取消并持久，手动start只排队，显式单项暂停不被重新开启覆盖', async t => {
  const { scheduler, state, restart } = await fixture(t, { existing: [['a', 'finished'], ['b', 'finished']] });
  scheduler.enqueue('a'); scheduler.enqueue('b'); await scheduler.pause('b');
  const settled = deferred(); let signal;
  state.prepare = async (id, options) => { signal = options.signal; await settled.promise; return done; };
  const work = scheduler.tick(); await until(() => !!signal);
  let disabled = false; const disabling = scheduler.setEnabled(false).then(() => { disabled = true; });
  await turn(); assert.equal(disabled, false); assert.equal(signal.aborted, true); settled.resolve(); await Promise.all([work, disabling]);
  const next = await restart(); state.prepare = null;
  assert.equal(next.snapshot().enabled, false); next.enqueue('a'); await next.tick(); assert.equal(state.calls.length, 1);
  assert.equal(next.status('a').reason, 'disabled'); assert.equal(next.status('b').status, 'paused');
  await next.setEnabled(true); await next.tick(); assert.equal(next.status('a').status, 'ready'); assert.equal(next.status('b').status, 'paused');
});

test('空间不足30秒后才重试，其他错误停止自动重试，显式resume可以恢复', async t => {
  const { scheduler, state } = await fixture(t, { existing: [['a', 'finished']] });
  state.prepare = async () => { throw Object.assign(new Error('磁盘空间不足'), { code: 'PREP_SPACE' }); };
  scheduler.enqueue('a'); await scheduler.tick(); assert.equal(scheduler.status('a').reason, 'space');
  state.now += 29999; for (let n = 0; n < 10; n++) await scheduler.tick(); assert.equal(state.calls.length, 1);
  state.now++; state.prepare = async () => { throw new Error('损坏的素材'); }; await scheduler.tick(); assert.equal(scheduler.status('a').status, 'error');
  state.now += 1000000; await scheduler.tick(); assert.equal(state.calls.length, 2);
  scheduler.resume('a'); state.prepare = null; await scheduler.tick(); assert.equal(scheduler.status('a').status, 'ready');
});

test('缓存容量上限等待手动重试，不因其他素材完成或重启而反复重建', async t => {
  const { scheduler, store, state, restart } = await fixture(t, { existing: [['a', 'finished'], ['b', 'finished']] });
  let attempts = 0;
  state.prepare = async id => {
    state.now += 1000;
    if (id === 'b') return done;
    attempts++;
    if (attempts === 1) return { ...done, done: false, preparedSeconds: 60, bytes: 512 };
    if (attempts === 2) throw Object.assign(new Error('预处理缓存已达到容量限制，请释放空间后继续。'), { code: 'PREP_SPACE', capacity: true });
    return done;
  };
  scheduler.enqueue('a'); scheduler.enqueue('b'); await scheduler.tick(); await scheduler.tick();
  assert.equal(scheduler.status('a').reason, 'capacity');
  assert.equal(store.get('SELECT next_retry FROM preparation_jobs WHERE session=?', 'a').next_retry, Number.MAX_SAFE_INTEGER);
  await scheduler.tick(); assert.equal(scheduler.status('b').status, 'ready');
  state.now += 86400000; await scheduler.tick(); assert.deepEqual(state.calls, ['a', 'a', 'b']);
  const next = await restart(); await next.setEnabled(false); await next.setEnabled(true); await next.tick();
  assert.deepEqual(state.calls, ['a', 'a', 'b']);
  await next.invalidate('a'); await next.tick();
  assert.equal(next.status('a').reason, 'capacity'); assert.deepEqual(state.calls, ['a', 'a', 'b']);
  next.resume('a'); await next.tick(); assert.equal(next.status('a').status, 'ready');
  assert.deepEqual(state.calls, ['a', 'a', 'b', 'a']);
});

test('编辑失效隔离旧回包/进度并清计划，ready重排而用户暂停保留', async t => {
  const { scheduler, state } = await fixture(t, { existing: [['a', 'finished']] });
  const settled = deferred(); let options;
  state.prepare = async (id, input) => { options = input; await settled.promise; input.onProgress(done); return done; };
  scheduler.enqueue('a'); const work = scheduler.tick(); await until(() => !!options);
  const invalidating = scheduler.invalidate('a'); assert.equal(options.signal.aborted, true);
  settled.resolve(); await Promise.all([work, invalidating]);
  assert.equal(scheduler.status('a').preparedSeconds, 0); assert.equal(scheduler.status('a').status, 'queued'); assert.deepEqual(state.invalidated, ['a']);
  state.prepare = null; await scheduler.tick(); assert.equal(scheduler.status('a').status, 'ready');
  await scheduler.invalidate('a'); assert.equal(scheduler.status('a').status, 'queued');
  await scheduler.pause('a'); await scheduler.invalidate('a'); assert.equal(scheduler.status('a').status, 'paused');
});

test('cancelSession等待renderer后阻止回写和重排，forgetSession清理记录而不碰导出任务', async t => {
  const { scheduler, store, state } = await fixture(t, { existing: [['a', 'finished']] });
  for (const status of ['failed', 'cancelled', 'queued']) store.run('INSERT INTO jobs(id,session,status,data) VALUES(?,?,?,?)', status, 'a', status, '{}');
  const initialJobs = store.all('SELECT * FROM jobs ORDER BY id');
  const settled = deferred(); let options;
  state.prepare = async (id, input) => { options = input; await settled.promise; input.onProgress(done); return done; };
  scheduler.enqueue('a'); const work = scheduler.tick(); await until(() => !!options);
  let cancelled = false; const cancelling = scheduler.cancelSession('a').then(() => { cancelled = true; });
  await turn(); assert.equal(cancelled, false); settled.resolve(); await Promise.all([work, cancelling]);
  await scheduler.tick(); assert.equal(state.calls.length, 1); assert.equal(scheduler.status('a').preparedSeconds, 0);
  store.run("UPDATE sessions SET deleted_at='deleted' WHERE id='a'"); await scheduler.forgetSession('a'); scheduler.allowSession('a'); await scheduler.tick();
  assert.equal(store.get('SELECT COUNT(*) AS n FROM preparation_jobs').n, 0); assert.equal(scheduler.status('a'), null);
  assert.deepEqual(store.all('SELECT * FROM jobs ORDER BY id'), initialJobs);
});

test('close等待真实独立子进程退出；重启恢复preparing，不恢复显式paused/用户导出', async t => {
  const { scheduler, state, restart, store } = await fixture(t, { existing: [['a', 'finished'], ['b', 'finished']] });
  store.run("INSERT INTO jobs(id,session,status,data) VALUES('old-export','a','failed','{}')");
  let child, exited = false;
  state.prepare = async (id, { signal }) => {
    child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' });
    const stopped = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', () => { exited = true; resolve(); }); });
    const abort = () => child.kill(); signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    try { await stopped; return done; } finally { signal.removeEventListener('abort', abort); }
  };
  scheduler.enqueue('a'); scheduler.enqueue('b'); await scheduler.pause('b');
  const work = scheduler.tick(); await until(() => !!child?.pid); await scheduler.close(); await work;
  assert.equal(exited, true); assert.equal(scheduler.active, null); assert.equal(scheduler.timer, null);
  const next = await restart(); state.prepare = null; await next.tick();
  assert.equal(next.status('a').status, 'ready'); assert.equal(next.status('b').status, 'paused');
  assert.equal(store.get("SELECT status FROM jobs WHERE id='old-export'").status, 'failed');
});


test('successful full baked export settles failed or paused preparation across restart, without rebuilding cache',async t=>{
  const f=await fixture(t);f.add('exported');f.scheduler.enqueue('exported');
  const file=path.join(f.root,'【弹幕版】full.mp4');await fs.writeFile(file,'finished video');
  const data={scope:'full',mode:'danmaku',ranges:[{start:0,end:120}],excluded:[],filterLottery:true,output:{file:path.join(f.root,'full.mp4'),danmakuFile:file}};
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)','done','exported','done',file,'danmaku',JSON.stringify(data));
  f.store.run("UPDATE preparation_jobs SET status='error',error='选段不足一帧。',prepared_seconds=60,bytes=123 WHERE session='exported'");
  await f.scheduler.tick();assert.equal(f.scheduler.status('exported').status,'exported');assert.equal(f.scheduler.status('exported').error,'');assert.equal(f.scheduler.status('exported').bytes,123);assert.deepEqual(f.state.calls,[]);
  const next=await f.restart();await next.tick();assert.equal(next.status('exported').status,'exported');assert.deepEqual(f.state.calls,[]);
  const edit=f.store.edit('exported');f.store.saveEdit('exported',{...edit,excluded:['different-comment']});
  await next.invalidate('exported');await next.tick();assert.equal(next.status('exported').status,'ready');assert.deepEqual(f.state.calls,['exported']);
});

test('editing a comment invalidates a completed full export even when timing and exclusions are unchanged',async t=>{
  const f=await fixture(t);f.add('edited');f.scheduler.enqueue('edited');
  f.store.run('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)','one','edited','source',1,'原昵称','原内容','d','16777215');
  const file=path.join(f.root,'edited.mp4');await fs.writeFile(file,'finished video');
  const data={scope:'full',mode:'danmaku',ranges:[{start:0,end:120}],excluded:[],filterLottery:true,output:{file:path.join(f.root,'full.mp4'),danmakuFile:file}};
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)','done','edited','done',file,'danmaku',JSON.stringify(data));
  await f.scheduler.tick();assert.equal(f.scheduler.status('edited').status,'exported');assert.deepEqual(f.state.calls,[]);
  f.store.saveEdit('edited',{...f.store.edit('edited'),messageEdits:{one:{user:'安全昵称',text:'更正内容'}}});
  await f.scheduler.invalidate('edited');await f.scheduler.tick();assert.equal(f.scheduler.status('edited').status,'ready');assert.deepEqual(f.state.calls,['edited']);
});

test('a previous full export cannot satisfy preparation after motion or display area changes',async t=>{
  const f=await fixture(t);f.add('motion');f.scheduler.enqueue('motion');
  const file=path.join(f.root,'motion.mp4');await fs.writeFile(file,'finished video');
  const data={scope:'full',ranges:[{start:0,end:120}],excluded:[],danmakuStyle:DEFAULT_DANMAKU_STYLE,output:{file,danmakuFile:file}};
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)','motion','motion','done',file,'danmaku',JSON.stringify(data));
  await f.scheduler.tick();assert.equal(f.scheduler.status('motion').status,'exported');
  for(const change of [{speed:.5},{fps:30},{areaTop:0,areaHeight:.5},{areaTop:.5,areaHeight:.5}]){
    f.store.setting(DANMAKU_STYLE_SETTING,{...DEFAULT_DANMAKU_STYLE,...change});
    await f.scheduler.invalidate('motion');await f.scheduler.tick();
    assert.equal(f.scheduler.status('motion').status,'ready');
  }
  assert.deepEqual(f.state.calls,['motion','motion','motion','motion']);
});

async function saveFullExport(f, id, snapshot) {
  const file = path.join(f.root, id + '.mp4');
  await fs.writeFile(file, 'finished video');
  const data = { scope: 'full', mode: 'danmaku', ranges: [{ start: 0, end: 120 }], output: { file, danmakuFile: file }, ...snapshot };
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)', id, id, 'done', file, 'danmaku', JSON.stringify(data));
  f.scheduler.enqueue(id);
}

test('historical exports compare the effective highlight style across settings changes and restart', async t => {
  const f = await fixture(t);
  const marked = 'marked', plain = 'plain';
  const { source } = f.add(marked);
  f.add(plain);
  f.store.run('INSERT INTO danmaku VALUES(?,?,?,?,?,?,?,?)', 'one', marked, source.id, 1, 'sender', 'hello', 'd', '16777215');
  f.store.saveEdit(marked, { ...f.store.edit(marked), highlighted: ['one'] });
  await saveFullExport(f, marked, { highlighted: ['one'] }); // Old snapshots used the default presentation.
  await saveFullExport(f, plain, {});
  await f.scheduler.tick();
  assert.equal(f.scheduler.status(marked).status, 'exported');
  assert.equal(f.scheduler.status(plain).status, 'exported');
  for (const change of [{ scale: 2 }, { showSender: true }, { color: '#AABBCC' }]) {
    f.store.setting(HIGHLIGHT_SETTING, { ...DEFAULT_HIGHLIGHT_STYLE, ...change });
    for (const id of [marked, plain]) await f.scheduler.invalidate(id);
    await f.scheduler.tick();
    assert.equal(f.scheduler.status(marked).status, 'ready');
    assert.equal(f.scheduler.status(plain).status, 'exported');
  }
  assert.deepEqual(f.state.calls, [marked, marked, marked]);
  const snapshot = JSON.parse(f.store.get('SELECT data FROM jobs WHERE id=?', marked).data);
  f.store.run('UPDATE jobs SET data=? WHERE id=?', JSON.stringify({ ...snapshot, highlightStyle: { ...DEFAULT_HIGHLIGHT_STYLE, color: '#aabbcc' } }), marked);
  const next = await f.restart();
  await next.tick();
  assert.equal(next.status(marked).status, 'exported');
  assert.equal(next.status(plain).status, 'exported');
  assert.deepEqual(f.state.calls, [marked, marked, marked]);
  f.store.setting(HIGHLIGHT_SETTING, DEFAULT_HIGHLIGHT_STYLE);
  await next.tick();
  assert.equal(next.status(marked).status, 'ready');
  assert.equal(next.status(plain).status, 'exported');
  assert.deepEqual(f.state.calls, [marked, marked, marked, marked]);
});

test('historical exports compare camera layout, placement and size only for footage with movable cameras', async t => {
  const f = await fixture(t);
  f.store.linkmic = new LinkmicIndex(f.store);
  const camera = 'with-camera', plain = 'no-camera';
  const { source } = f.add(camera);
  f.add(plain);
  const layout = { main: { x: 0, y: 0, w: .75, h: 1 }, camera: { x: .75, y: 0, w: .25, h: 1 } };
  f.store.setting('recording-camera:' + source.id, layout);
  const events = f.store.linkmic.cameraEvents(camera);
  assert.equal(events.length, 1);
  await saveFullExport(f, camera, { cameraEvents: events }); // Missing style retained the original composition.
  await saveFullExport(f, plain, {});
  f.store.setting(RECORDING_STYLE_SETTING, originalRecordingStyle());
  await f.scheduler.tick();
  assert.equal(f.scheduler.status(camera).status, 'exported');
  assert.equal(f.scheduler.status(plain).status, 'exported');
  const refresh = async style => {
    f.store.setting(RECORDING_STYLE_SETTING, style);
    for (const id of [camera, plain]) await f.scheduler.invalidate(id);
    await f.scheduler.tick();
    assert.equal(f.scheduler.status(plain).status, 'exported');
  };
  await refresh({ ...originalRecordingStyle(), cameraSize: 40 });
  assert.deepEqual(f.state.calls, []);
  await refresh(DEFAULT_RECORDING_STYLE);
  assert.equal(f.scheduler.status(camera).status, 'ready');
  const snapshot = JSON.parse(f.store.get('SELECT data FROM jobs WHERE id=?', camera).data);
  f.store.run('UPDATE jobs SET data=? WHERE id=?', JSON.stringify({ ...snapshot, recordingStyle: DEFAULT_RECORDING_STYLE }), camera);
  await f.scheduler.tick();
  assert.equal(f.scheduler.status(camera).status, 'exported');
  for (const change of [{ cameraSize: 36 }, { cameraPosition: 'top-right' }]) {
    await refresh({ ...DEFAULT_RECORDING_STYLE, ...change });
    assert.equal(f.scheduler.status(camera).status, 'ready');
  }
  await refresh(DEFAULT_RECORDING_STYLE);
  assert.equal(f.scheduler.status(camera).status, 'exported');
  f.store.setting('recording-camera:' + source.id, { main: layout.camera, camera: layout.main });
  f.state.now += 30000;
  await f.scheduler.tick();
  assert.equal(f.scheduler.status(camera).status, 'ready');
  assert.deepEqual(f.state.calls, [camera, camera, camera, camera]);
});

test('clean, clips, failed saves and missing baked files do not satisfy full baked preparation',async t=>{
  const f=await fixture(t);
  for(const [id,scope,mode,status,present] of [['clean','full','clean','done',true],['clip','clips','danmaku','done',true],['unsaved','full','dual','save_failed',true],['missing','full','danmaku','done',false]]){
    f.add(id);f.scheduler.enqueue(id);const file=path.join(f.root,id+'.mp4');if(present)await fs.writeFile(file,'video');
    const data={scope,mode,ranges:[{start:0,end:120}],excluded:[],output:{file,danmakuFile:file}};
    f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)',id,id,status,file,mode,JSON.stringify(data));
    await f.scheduler.tick();assert.equal(f.scheduler.status(id).status,'ready');assert.ok(f.state.calls.includes(id));
  }
});

test('full dual export reconciles while foreground is busy; deleting its output makes preparation eligible again',async t=>{
  const f=await fixture(t);f.add('dual');f.scheduler.enqueue('dual');
  const file=path.join(f.root,'【弹幕版】dual.mp4');await fs.writeFile(file,'baked video');
  const data={scope:'full',ranges:[{start:0,end:120}],excluded:[],output:{file:path.join(f.root,'dual.mp4'),danmakuFile:file}};
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)','dual','dual','done',data.output.file,'dual',JSON.stringify(data));
  f.state.foreground=true;await f.scheduler.tick();
  assert.equal(f.scheduler.status('dual').status,'exported');assert.deepEqual(f.state.calls,[]);
  await fs.unlink(file);f.state.now+=30000;await f.scheduler.tick();assert.equal(f.scheduler.status('dual').status,'queued');assert.deepEqual(f.state.calls,[]);
  f.state.foreground=false;await f.scheduler.tick();assert.equal(f.scheduler.status('dual').status,'ready');
});

test('historical reconciliation is bounded and unchanged paused history has no per-session polling',async t=>{
  const f=await fixture(t,{schedulerOptions:{enabled:false,reconciliationOptions:{batchSize:10}}});
  for(let i=0;i<45;i++){const id='history-'+i;f.add(id);f.scheduler.enqueue(id);await f.scheduler.pause(id);}
  await f.scheduler.tick();
  assert.ok(f.store.get('SELECT COUNT(*) AS n FROM preparation_export_dirty').n>=35);
  for(let i=0;i<8;i++)await f.scheduler.tick();
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM preparation_export_dirty').n,0);
  const queries=[],get=f.store.get.bind(f.store),all=f.store.all.bind(f.store);
  f.store.get=(sql,...args)=>{queries.push(sql);return get(sql,...args);};
  f.store.all=(sql,...args)=>{queries.push(sql);return all(sql,...args);};
  await f.scheduler.tick();assert.ok(queries.length<10,queries.join('\n'));
  assert.ok(!queries.some(sql=>sql.includes('FROM jobs WHERE session=')));
  const id='history-20',file=path.join(f.root,'changed.mp4');await fs.writeFile(file,'saved');
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)','changed',id,'done',file,'danmaku',JSON.stringify({scope:'full',ranges:[{start:0,end:120}],excluded:[],output:{file,danmakuFile:file}}));
  await f.scheduler.tick();assert.equal(f.scheduler.status(id).status,'exported');
  assert.equal(f.scheduler.row(id).paused,1);
  f.store.run("DELETE FROM jobs WHERE id='changed'");await f.scheduler.tick();assert.equal(f.scheduler.status(id).status,'paused');
  await f.scheduler.setEnabled(true);await f.scheduler.tick();assert.deepEqual(f.state.calls,[]);
});

test('pending history cannot cause a queued full export to be redundantly rendered',async t=>{
  const f=await fixture(t,{schedulerOptions:{reconciliationOptions:{batchSize:1}}});
  for(let i=0;i<4;i++){f.add('old-'+i);f.scheduler.enqueue('old-'+i);await f.scheduler.pause('old-'+i);}
  f.add('new');f.scheduler.enqueue('new');const file=path.join(f.root,'full.mp4');await fs.writeFile(file,'saved');
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)','full','new','done',file,'danmaku',JSON.stringify({scope:'full',ranges:[{start:0,end:120}],excluded:[],output:{file,danmakuFile:file}}));
  await f.scheduler.tick();assert.equal(f.scheduler.status('new').status,'exported');assert.deepEqual(f.state.calls,[]);
});

test('reconciliation changes follow transaction rollback and tracking is connection-local',async t=>{
  const f=await fixture(t);f.add('a');f.scheduler.enqueue('a');await f.scheduler.tick();await f.scheduler.tick();
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM preparation_export_dirty').n,0);
  assert.throws(()=>f.store.transaction(()=>{f.store.run("UPDATE sessions SET duration=121 WHERE id='a'");throw new Error('rollback');}),/rollback/);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM preparation_export_dirty').n,0);
  assert.equal(f.store.get("SELECT name FROM sqlite_master WHERE name='preparation_export_dirty'"),undefined);
  assert.match(f.store.all("EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE session=? AND status='done' ORDER BY created DESC",'a').map(row=>row.detail).join(' '),/jobs_session_status_created/);
});

test('a newly saved export takes priority over the startup history backlog',async t=>{
  const f=await fixture(t,{schedulerOptions:{enabled:false,reconciliationOptions:{batchSize:1}}});
  for(let i=0;i<10;i++){f.add('history-'+i);f.scheduler.enqueue('history-'+i);await f.scheduler.pause('history-'+i);}
  const next=await f.restart(),id='history-9',file=path.join(f.root,'priority.mp4');await fs.writeFile(file,'saved');
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)','priority',id,'done',file,'danmaku',JSON.stringify({scope:'full',ranges:[{start:0,end:120}],excluded:[],output:{file,danmakuFile:file}}));
  await next.tick();assert.equal(next.status(id).status,'exported');
  assert.ok(f.store.get('SELECT COUNT(*) AS n FROM preparation_export_dirty').n>=9);
});

test('highlighting a message invalidates the status from an earlier full export',async t=>{
  const f=await fixture(t);f.add('exported');f.scheduler.enqueue('exported');
  const file=path.join(f.root,'【弹幕版】full.mp4');await fs.writeFile(file,'finished video');
  const data={scope:'full',mode:'danmaku',ranges:[{start:0,end:120}],excluded:[],filterLottery:true,output:{file:path.join(f.root,'full.mp4'),danmakuFile:file}};
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)','done','exported','done',file,'danmaku',JSON.stringify(data));
  f.store.run("UPDATE preparation_jobs SET status='error',error='选段不足一帧。',prepared_seconds=60,bytes=123 WHERE session='exported'");
  await f.scheduler.tick();assert.equal(f.scheduler.status('exported').status,'exported');assert.equal(f.scheduler.status('exported').error,'');assert.equal(f.scheduler.status('exported').bytes,123);assert.deepEqual(f.state.calls,[]);
  const next=await f.restart();await next.tick();assert.equal(next.status('exported').status,'exported');assert.deepEqual(f.state.calls,[]);
  const edit=f.store.edit('exported');f.store.saveEdit('exported',{...edit,highlighted:['different-comment']});
  await next.invalidate('exported');await next.tick();assert.equal(next.status('exported').status,'ready');assert.deepEqual(f.state.calls,['exported']);
});

test('saving, unchecking and clearing selections cancel obsolete work and leave empty sessions idle', async t => {
  const {scheduler,store,state,add,restart}=await fixture(t);
  add('a');
  const apply = async ranges => {
    const edit=store.edit('a');
    store.saveEdit('a',{...edit,ranges});
    await scheduler.selectionChanged('a');
  };
  await scheduler.tick();
  assert.equal(scheduler.status('a').scope,'selection');
  assert.equal(scheduler.status('a').reason,'selection');
  assert.deepEqual(state.calls,[]);
  await apply([{start:4,end:11},{start:20,end:25,selected:false}]);
  const block=deferred();
  let options;
  state.prepare=async (_,input)=>{options=input;await block.promise;input.onProgress(done);return done;};
  const running=scheduler.tick();
  await until(()=>options);
  assert.deepEqual(options.ranges,[{start:4,end:11}]);
  const cleared=apply([{start:4,end:11,selected:false}]);
  assert.equal(options.signal.aborted,true);
  block.resolve();await Promise.all([cleared,running]);
  assert.equal(scheduler.status('a').preparedSeconds,0);
  assert.equal(scheduler.status('a').bytes,0);
  assert.equal(scheduler.status('a').reason,'selection');
  state.busy='export';await scheduler.tick();await scheduler.setEnabled(false);await scheduler.tick();
  assert.equal(scheduler.status('a').reason,'selection');
  state.busy='';await scheduler.setEnabled(true);
  const next=await restart();await next.tick();await next.tick();
  assert.deepEqual(state.calls,['a']);assert.equal(next.status('a').reason,'selection');
});

test('legacy automatic full-session rows adopt saved selections, preserving pauses and existing files',async t=>{
  const {scheduler,store,state,add,restart,root}=await fixture(t);
  for(const id of ['chosen','paused','empty']){add(id);scheduler.enqueue(id);}
  await scheduler.pause('paused');await scheduler.close();
  for(const id of ['chosen','paused']){
    const edit={ranges:[null,{start:-5,end:20},{start:14,end:22},{start:48,end:59,selected:false}],excluded:[],undo:[]};
    store.run('INSERT INTO edits VALUES(?,?,?)',id,1,JSON.stringify(edit));
  }
  const cached=path.join(root,'existing-cache-marker');
  await fs.writeFile(cached,'previously prepared');
  store.db.exec(`ALTER TABLE preparation_jobs DROP COLUMN scope;
    ALTER TABLE preparation_jobs DROP COLUMN selection_revision;
    UPDATE preparation_jobs SET status=CASE WHEN paused=1 THEN 'paused' ELSE 'ready' END,
      prepared_seconds=120,total_seconds=120,bytes=400;`);
  const next=await restart(),inputs=[];
  state.prepare=async(id,options)=>{inputs.push([id,options.ranges]);return done;};
  assert.equal(next.status('empty').reason,'selection');
  assert.equal(next.status('empty').totalSeconds,0);
  assert.equal(next.status('paused').status,'paused');
  assert.equal(next.status('chosen').scope,'selection');
  await next.tick();await next.tick();
  assert.deepEqual(inputs,[['chosen',[{start:14,end:22}]]]);
  assert.equal(await fs.readFile(cached,'utf8'),'previously prepared');
});

test('saved ranges recover after a restart between committing the edit and notifying the scheduler',async t=>{
  const {scheduler,store,state,add,restart}=await fixture(t,{existing:[['old','finished']]});
  add('new');await scheduler.tick();assert.equal(scheduler.status('old'),null);
  await scheduler.close();
  for(const id of ['old','new'])store.saveEdit(id,{revision:0,ranges:[{start:61,end:65}]});
  const next=await restart(),inputs=[];
  state.prepare=async(id,options)=>{inputs.push([id,options.ranges]);return done;};
  await next.tick();await next.tick();
  assert.deepEqual(inputs.sort(),[['new',[{start:61,end:65}]],['old',[{start:61,end:65}]]]);
});

test('only an explicit full-session job accelerates automatic publication and scopes survive pause and restart',async t=>{
  const {scheduler,store,state,add,restart}=await fixture(t);add('a');add('other');
  await scheduler.tick();t.mock.method(scheduler,'wake',()=>{});scheduler.start();
  assert.equal(scheduler.prioritizeAutomaticExport('a'),false);
  store.saveEdit('a',{revision:0,ranges:[{start:2,end:8}]});
  await scheduler.selectionChanged('a');
  assert.equal(scheduler.prioritizeAutomaticExport('a'),false);
  await scheduler.setScope('a','full');
  assert.equal(scheduler.prioritizeAutomaticExport('a'),true);
  assert.equal(scheduler.prioritizeAutomaticExport('other'),false);
  const next=await restart();assert.equal(next.status('a').scope,'full');
  state.prepare=async(_,options)=>{assert.equal(options.ranges,undefined);return done;};
  await next.tick();
  await next.pause('a');await next.setScope('a','selection');
  assert.equal(next.status('a').status,'paused');next.resume('a');
  state.prepare=async(_,options)=>{assert.deepEqual(options.ranges,[{start:2,end:8}]);return done;};
  await next.tick();assert.equal(next.status('a').scope,'selection');
});

test('workbench chat edits keep a completed MP4 quiet across restart, allow undo and explicit preparation',async t=>{
  const f=await fixture(t),id='after-publish';
  f.add(id);f.scheduler.enqueue(id);
  const file=path.join(f.root,'finished.mp4'),capture='existing finished video';
  await fs.writeFile(file,capture);
  const data={scope:'full',mode:'danmaku',ranges:[{start:0,end:120}],excluded:[],output:{file,danmakuFile:file}};
  f.store.run('INSERT INTO jobs(id,session,status,file,mode,data) VALUES(?,?,?,?,?,?)','original',id,'done',file,'danmaku',JSON.stringify(data));
  await f.scheduler.tick();
  const custom={id:'custom-00000000-0000-4000-8000-000000000111',time:22,text:'新加的内容',user:'我'};
  async function change(scheduler,customMessages){
    f.store.saveEdit(id,{...f.store.edit(id),customMessages});
    await scheduler.invalidate(id,{keepLayout:true});
    await scheduler.tick();
  }
  // Simulate a quit just after committing the edit, before the API can
  // notify the scheduler. Restart must preserve the exported version too.
  f.store.saveEdit(id,{...f.store.edit(id),customMessages:[custom]});
  const next=await f.restart();await next.tick();
  assert.equal(next.status(id).status,'exported');assert.equal(next.status(id).reason,'edited');
  await change(next,[]);
  assert.equal(next.status(id).reason,'');assert.equal(next.status(id).status,'exported');
  await change(next,[custom]);
  assert.deepEqual(f.state.calls,[]);
  assert.equal(f.store.get("SELECT data FROM jobs WHERE id='original'").data,JSON.stringify(data));
  assert.equal(await fs.readFile(file,'utf8'),capture);
  await next.setScope(id,'full');await next.tick();
  assert.equal(next.status(id).status,'ready');assert.deepEqual(f.state.calls,[id]);
  await change(next,[{...custom,time:23}]);
  assert.equal(next.status(id).reason,'edited');
  await fs.rename(file,file+'.moved');f.state.now+=60001;
  await next.tick();assert.equal(next.status(id).status,'ready');
  assert.deepEqual(f.state.calls,[id,id]);
});

test('an unrelated edit does not abort a verified worker or let its old progress overwrite the new generation',async t=>{
  const f=await fixture(t),id='unrelated';
  f.add(id);f.scheduler.enqueue(id);
  const started=deferred(),finish=deferred();
  f.state.prepare=async(_,options)=>{started.resolve(options.signal);await finish.promise;return done;};
  const running=f.scheduler.tick(),signal=await started.promise;
  f.media.renderer={canFinishAfterEdit:()=>true};
  const previous=f.store.edit(id),saved=f.store.saveEdit(id,{...previous,customMessages:[
    {id:'custom-00000000-0000-4000-8000-000000000111',time:82,text:'edit',user:'test'}]});
  await f.scheduler.invalidate(id,{keepLayout:true,previous,saved});
  assert.equal(signal.aborted,false);
  finish.resolve();await running;
  assert.equal(f.scheduler.status(id).status,'queued');
  f.state.prepare=null;await f.scheduler.tick();
  assert.equal(f.scheduler.status(id).status,'ready');
});

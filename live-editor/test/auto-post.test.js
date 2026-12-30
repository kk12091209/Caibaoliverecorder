import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QuickPublish } from '../server/quick-publish.js';
import { AutoPost } from '../server/auto-post.js';
import { BackgroundPreparation } from '../server/background-preparation.js';
import { BilibiliPlatform } from '../server/bilibili-platform.js';
import { MultiPlatformRecorder } from '../server/multi-platform-recorder.js';
import { CompactStorage } from '../server/compact-storage.js';
import { JobDeletion } from '../server/job-deletion.js';
import { Media } from '../server/media.js';
import { clipFile } from '../server/output-names.js';
import { Store } from '../server/store.js';

const key = 'bilibili:123';
const settings = { enabled: true, titleTemplate: '直播回放｜{录制日期}', description: '示例简介',
  homepage: 'https://space.bilibili.com/123', tags: ['直播回放'], categoryId: '171', mode: 'dual', copyright: 2,
  source: 'https://live.bilibili.com/123', accountUid: '123' };

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-auto-post-'));
  let store = new Store(root);
  t.after(async () => {
    await media.preparation?.close();
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const credentials = {
    cookie: '', configured: false,
    snapshot() { return { platforms: { bilibili: { configured: this.configured } } }; },
    get() { return this.cookie; },
  };
  const history = [];
  const media = { async enqueue(id, input, marker) {
    history.push({ id, ...input });
    store.run('INSERT INTO jobs(id,session,created,status,data,file,mode) VALUES(?,?,?,?,?,?,?)',
      'job:' + id, id, new Date().toISOString(), 'queued', JSON.stringify(marker), '', input.mode);
    return { id: 'job:' + id };
  } };
  const submitted = [];
  const publisher = {
    snapshot() {
      const accountUid = /DedeUserID=(\d+)/.exec(credentials.cookie)?.[1];
      const configured = !!accountUid && credentials.cookie.includes('bili_jct=');
      return { configured, accountUid, ...(configured ? {} : { accountError: 'B站 Cookie 缺少 bili_jct。' }) };
    },
    async assertCategory(id) { assert.equal(id, '171'); },
    async submit(input) { submitted.push(input); return { taskId: 'fixture-task' }; },
    async task(task) { assert.equal(task, 'fixture-task'); return { status: 'submitted', bvid: 'BVtest001' }; },
  };
  const recorder = new BilibiliPlatform(store);
  recorder.rooms = [{ roomId: 123 }];
  const service = (busy = () => false, sourceRecorder = recorder) =>
    new AutoPost(store, credentials, media, sourceRecorder, busy, publisher);
  const reopen = () => { store.close(); store = new Store(root); return store; };
  return { root, store, credentials, history, submitted, publisher, media, service, reopen };
}

for (const order of ['扫描先到', '通知先到', '扫描期间收到通知', '扫描后开启投稿']) {
  test(`B站 ${order}、换线及重启只登记并模拟提交一次授权投稿`, async t => {
    const f = await setup(t);
    f.credentials.configured = true;
    f.credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
    function monitor(store) {
      const recorder = new MultiPlatformRecorder(store, { credentials: f.credentials });
      recorder.bilibili.rooms = [{ roomId: 123, recording: true }];
      const posting = f.service(() => false, recorder);
      recorder.observeRecordings((session, key) => posting.capture(session, key));
      return { core: recorder.bilibili, posting };
    }
    let store = f.store;
    let { core, posting } = monitor(store);
    if (order !== '扫描后开启投稿') await posting.settings(key, settings);
    const wall = new Date(Date.now() + (order === '扫描后开启投稿' ? -1000 : 1000)).toISOString();
    const opening = (file, eventId) => ({ EventId: eventId, EventType: 'FileOpening', EventTimestamp: wall,
      EventData: { RoomId: 123, RelativePath: file, FileOpenTime: wall } });
    await fs.mkdir(core.directory, { recursive: true });
    const xml = path.join(core.directory, 'one.xml');
    await fs.writeFile(xml, `<i><BililiveRecorderRecordInfo roomid="123" start_time="${wall}" /></i>`);
    await fs.writeFile(path.join(core.directory, 'one.flv'), 'synthetic');
    const first = opening('one.flv', 'open-one');
    if (order === '扫描期间收到通知') {
      const originalOpen = fs.open.bind(fs);
      const hook = t.mock.method(fs, 'open', async (file, flags) => {
        if (file === xml) await core.event(first);
        return originalOpen(file, flags);
      });
      try { await core.reconcile(); } finally { hook.mock.restore(); }
    } else {
      if (order === '通知先到') await core.event(first);
      await core.reconcile();
      if (order === '扫描后开启投稿') {
        await posting.settings(key, settings);
        store = f.reopen();
        ({ core, posting } = monitor(store));
      }
      if (order !== '通知先到') assert.deepEqual(posting.snapshot().jobs, []);
    }
    await core.event(first);
    const [session] = store.sessions();
    assert.equal(store.sessions().length, 1);
    const [source] = store.sources(session.id);
    assert.equal(source.live_opened, 1);
    assert.equal(!!store.get('SELECT eligible FROM source_storage WHERE source=?', source.id),
      ['通知先到', '扫描期间收到通知'].includes(order));
    assert.deepEqual(posting.snapshot().jobs.map(job => job.session), [session.id]);
    store = f.reopen();
    ({ core, posting } = monitor(store));
    await core.event(first);
    await core.event(opening('one.flv', 'redelivered-opening'));
    await core.event({ ...first, EventId: 'wait', EventType: 'SessionEnded', EventData: { RoomId: 123, Streaming: true } });
    await core.event(opening('backup.flv', 'switch'));
    assert.equal(store.sources(session.id).length, 2);
    await posting.tick();
    assert.deepEqual(f.history, []);
    await core.event({ ...first, EventId: 'end', EventType: 'StreamEnded' });
    store.run('UPDATE sources SET closed=2 WHERE session=?', session.id);
    store.run('UPDATE sessions SET duration=3 WHERE id=?', session.id);
    await posting.tick();
    assert.deepEqual(f.history, [{ id: session.id, scope: 'full', mode: 'dual' }]);
    const clean = path.join(f.root, 'clean.mp4'), danmaku = clipFile(clean, 'danmaku');
    for (const file of [clean, danmaku]) await fs.writeFile(file, 'synthetic');
    store.run("UPDATE jobs SET status='done',file=?,data=json_set(data,'$.output',json(?)) WHERE session=?",
      clean, JSON.stringify({ danmakuFile: danmaku }), session.id);
    await posting.tick();
    await posting.tick();
    assert.deepEqual(posting.snapshot().jobs.map(job => job.status), ['submitted']);
    assert.equal(f.submitted.length, 1);
  });
}

test('旧库升级只识别已观察到的 B站在录来源，开录本身不会授权投稿', async t => {
  const f = await setup(t);
  const sourceId = (room, pathName, closed) => {
    const session = f.store.createSession({ room, status: closed ? 'finished' : 'recording' });
    return f.store.addSource(session.id, path.join(f.root, pathName), 0, session.created, closed).id;
  };
  const live = sourceId(123, 'live.flv', false), imported = sourceId(123, 'import.flv', false);
  const closed = sourceId(123, 'previous.flv', true), other = sourceId(0, 'other.flv', false);
  for (const id of [live, closed, other]) f.store.run('INSERT INTO source_storage(source,eligible) VALUES(?,1)', id);
  f.store.db.exec('ALTER TABLE sources DROP COLUMN live_opened');
  const store = f.reopen();
  const marked = id => store.get('SELECT live_opened FROM sources WHERE id=?', id).live_opened;
  assert.deepEqual([live, imported, closed, other].map(marked), [1, 0, 0, 0]);
  const monitor = new MultiPlatformRecorder(store, { credentials: f.credentials });
  const core = monitor.bilibili;
  core.rooms = [{ roomId: 123, recording: true }];
  f.credentials.configured = true;
  f.credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const posting = f.service(() => false, monitor);
  monitor.observeRecordings((session, key) => posting.capture(session, key));
  const wall = new Date().toISOString();
  await core.event({ EventId: 'not-authorized', EventType: 'FileOpening', EventTimestamp: wall,
    EventData: { RoomId: 123, RelativePath: 'new.flv', FileOpenTime: wall } });
  await posting.tick();
  assert.deepEqual(posting.snapshot().jobs, []);
  assert.deepEqual(f.history, []);
  assert.deepEqual(f.submitted, []);
});

test('投稿到 B站需要其 Cookie，并且只为已有监控主播登记新素材', async t => {
  const { store, credentials, service } = await setup(t);
  const autoPost = service();
  assert.equal(autoPost.snapshot().cookieConfigured, false);
  await assert.rejects(() => autoPost.settings(key, settings), /Cookie/);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123';
  assert.equal((await autoPost.settings(key)).account.uid, '123');
  await assert.rejects(() => autoPost.settings(key, settings), /bili_jct/);
  credentials.cookie += '; bili_jct=mock-csrf';
  await assert.rejects(() => autoPost.settings(key, { ...settings, accountUid: '456' }), /账号已改变/);
  await assert.rejects(() => autoPost.settings('douyin:123', settings), /找不到这个监控主播/);
  assert.equal((await autoPost.settings(key)).enabled, false);
  assert.equal((await autoPost.settings(key)).copyright, '');
  await assert.rejects(autoPost.settings(key, { ...settings, copyright: '' }), /自制或转载/);
  const earlier = store.createSession({ room: 123, created: '2000-01-01T12:00:00Z' });
  await autoPost.settings(key, settings);
  autoPost.capture(earlier, key);
  assert.equal(autoPost.snapshot().jobs.length, 0);
  assert.doesNotMatch(JSON.stringify(await autoPost.settings(key)), /SESSDATA|synthetic/);
  await autoPost.settings(key, { ...settings, enabled: false, categoryId: '1' });
  assert.equal((await autoPost.settings(key)).enabled, false);
});

test('封口后只建一个导出任务，恢复后继续同一任务并按指定顺序提交双版本投稿', async t => {
  const { root, store, credentials, service, history, submitted, media, publisher } = await setup(t);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const autoPost = service();
  await autoPost.settings(key, settings);
  const date = new Date(Date.now() + 1000);
  const session = store.createSession({ room: 123, created: date.toISOString() });
  const source = store.addSource(session.id, path.join(root, 'original.flv'), 0, session.created, false);
  autoPost.capture(session, key);
  autoPost.capture(session, key);
  await autoPost.tick();
  assert.equal(history.length, 0);
  store.run("UPDATE sessions SET duration=3,status='finished' WHERE id=?", session.id);
  await autoPost.tick();
  assert.equal(history.length, 0);
  store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
  await autoPost.tick();
  assert.deepEqual(history, [{ id: session.id, scope: 'full', mode: 'dual' }]);
  const recovered = service();
  await recovered.tick();
  assert.equal(history.length, 1);
  const clean = path.join(root, '202611221530-202611221531.mp4'), danmaku = clipFile(clean, 'danmaku');
  await fs.writeFile(clean, 'fixture');
  await fs.writeFile(danmaku, 'fixture');
  store.run("UPDATE jobs SET status='done',file=?,data=json_set(data,'$.output',json(?)) WHERE session=?",
    clean, JSON.stringify({ danmakuFile: danmaku }), session.id);
  credentials.cookie = 'SESSDATA=other-synthetic; DedeUserID=456';
  await recovered.tick();
  assert.equal(recovered.snapshot().jobs[0].status, 'blocked');
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const jobId = 'job:' + session.id;
  const exportFinalizer = Promise.withResolvers(), finalizerWaited = Promise.withResolvers();
  media.exportOperations = new Map([[jobId, {done:{then(resolve, reject) {
    finalizerWaited.resolve();
    return exportFinalizer.promise.then(resolve, reject);
  }}}]]);
  const submission = recovered.tick();
  try {
    assert.equal(await Promise.race([finalizerWaited.promise.then(() => true), submission.then(() => false)]), true);
    assert.equal(submitted.length, 0);
    store.run("UPDATE jobs SET data=json_set(data,'$.performance',json(?)) WHERE id=?", '{"elapsedMs":15}', jobId);
  } finally {
    media.exportOperations.delete(jobId);
    exportFinalizer.resolve();
    await submission;
  }
  assert.deepEqual(recovered.snapshot().jobs[0].parts, [{ title: '弹幕版' }, { title: '纯净版' }]);
  assert.equal(recovered.snapshot().jobs[0].status, 'uploading');
  assert.equal(recovered.isUploadingExport('job:' + session.id), true);
  const retry = {part:2, completedParts:1, attempt:1, maxAttempts:3, retryAt:Date.now()+5000, offline:false};
  const poll = t.mock.method(publisher,'task', async () => ({status:'queued', retry}));
  publisher.retryStatus = id => { assert.equal(id,'fixture-task'); return retry; };
  await recovered.tick();
  const waiting = recovered.snapshot().jobs[0];
  assert.equal(waiting.stage,'waiting-retry');
  assert.deepEqual(waiting.retry,retry);
  assert.equal(waiting.canRetry,false);
  assert.throws(() => recovered.retry(session.id),/无法重试/);
  assert.equal(recovered.authorizes(session.id,'123','fixture-task'),true);
  assert.equal(submitted.length,1);
  poll.mock.restore();
  publisher.retryStatus = () => undefined;
  await recovered.tick();
  assert.equal(recovered.snapshot().jobs[0].status, 'submitted');
  assert.equal(recovered.snapshot().jobs[0].retry, undefined);
  assert.equal(recovered.isUploadingExport('job:' + session.id), false);
  const { result } = store.get('SELECT result FROM auto_post_jobs WHERE session=?', session.id);
  assert.deepEqual(JSON.parse(result).parts.map(part => part.path), [danmaku, clean]);
  assert.equal(JSON.parse(result).taskId, 'fixture-task');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].config.desc, '示例简介\n主页链接：https://space.bilibili.com/123');
  assert.deepEqual(submitted[0].parts.map(part => part.title), ['弹幕版', '纯净版']);
  assert.equal(history.length, 1);
});

test('自动投稿优先预处理同一素材并在完成后只创建一次导出', async t => {
  const { root, store, credentials, media, history, service } = await setup(t);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const preparation = media.preparation = new BackgroundPreparation(store, media, { idleGraceMs: 0 });
  t.mock.method(preparation, 'wake', () => {});
  preparation.start();
  const prepared = [];
  media.prepareNext = async id => {
    prepared.push(id);
    return { done: true, preparedSeconds: 3, totalSeconds: 3, bytes: 0 };
  };
  function finished(name, created) {
    const session = store.createSession({ room: 123, status: 'finished', created });
    const source = store.addSource(session.id, path.join(root, name + '.flv'), 0, created, true);
    store.run('UPDATE sessions SET duration=3 WHERE id=?', session.id);
    store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
    preparation.enqueue(session.id);
    return session;
  }
  const other = finished('unrelated', '2000-01-01T00:00:00Z');
  store.run('UPDATE preparation_jobs SET prepared_seconds=2 WHERE session=?', other.id);
  const autoPost = service();
  await autoPost.settings(key, settings);
  const session = finished('auto', new Date(Date.now() + 1000).toISOString());
  autoPost.capture(session, key);
  await autoPost.tick();
  assert.equal(autoPost.snapshot().jobs[0].stage, 'waiting-preparation');
  assert.deepEqual(history, []);
  await preparation.tick();
  assert.deepEqual(prepared, [session.id]);
  await autoPost.tick();
  await autoPost.tick();
  assert.deepEqual(history, [{ id: session.id, scope: 'full', mode: 'dual' }]);

  const failed = finished('failed', new Date(Date.now() + 2000).toISOString());
  autoPost.capture(failed, key);
  store.run("UPDATE preparation_jobs SET status='error' WHERE session=?", failed.id);
  await autoPost.tick();
  assert.equal(history.at(-1).id, failed.id);
});

test('录制中开启自动投稿可登记当前场，只在手动停止并完成文件收尾后导出', async t => {
  const { root, store, credentials, service, history } = await setup(t);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const autoPost = service();
  const current = store.createSession({ room: 123, created: '2026-11-22T16:01:00Z' });
  const source = store.addSource(current.id, path.join(root, 'live.flv'), 0, current.created, false);
  store.run('UPDATE sources SET live_opened=1 WHERE id=?', source.id);
  const old = store.createSession({ room: 123, status: 'finished', created: '2026-11-22T12:00:00Z' });
  const stale = store.addSource(old.id, path.join(root, 'old.flv'), 0, old.created, false);
  store.run('UPDATE sources SET live_opened=1 WHERE id=?', stale.id);
  const imported = store.createSession({ room: 123, created: '2026-11-22T16:05:00Z' });
  store.addSource(imported.id, path.join(root, 'imported.flv'), 0, imported.created, false);

  autoPost.capture(current, key);
  assert.deepEqual(autoPost.snapshot().jobs, []);
  await autoPost.settings(key, settings);
  await autoPost.settings(key, settings);
  assert.deepEqual(autoPost.snapshot().jobs.map(job => [job.session, job.title]),
    [[current.id, '直播回放｜11月23日']]);
  await autoPost.tick();
  assert.equal(history.length, 0);

  store.run("UPDATE sessions SET status='finishing',duration=3 WHERE id=?", current.id);
  await autoPost.tick();
  assert.equal(history.length, 0);
  store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
  store.run("UPDATE sessions SET status='finished' WHERE id=?", current.id);
  await autoPost.tick();
  await autoPost.tick();
  assert.deepEqual(history, [{ id: current.id, scope: 'full', mode: 'dual' }]);
});

test('素材整理的空轮询不会阻止同一轮自动导出', async t => {
  const { root, store, credentials, service, history } = await setup(t);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const storage = new CompactStorage(store);
  const autoPost = service(() => storage.busy);
  await autoPost.settings(key, settings);
  const created = new Date(Date.now() + 1000).toISOString();
  const session = store.createSession({ room: 123, status: 'finished', created });
  const source = store.addSource(session.id, path.join(root, 'sealed.flv'), 0, created, true);
  store.run('UPDATE sessions SET duration=3 WHERE id=?', session.id);
  store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
  store.run("INSERT INTO source_storage(source,eligible,mode,status) VALUES(?,1,'direct','done')", source.id);
  autoPost.capture(session, key);

  // The production timer launches both operations without awaiting either.
  const posting = autoPost.tick();
  const compaction = storage.tick();
  await Promise.all([posting, compaction]);
  assert.deepEqual(history, [{ id: session.id, scope: 'full', mode: 'dual' }]);
  assert.equal(autoPost.snapshot().jobs[0].status, 'exporting');
});

test('抖音和小红书可以投稿到同一个 B站账号，主播设置和录像分别归属', async t => {
  const { root, store, credentials, service, history } = await setup(t);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const douyin = 'douyin-user:123', xiaohongshu = 'xiaohongshu-user:abcdef0123456789abcdef01';
  const open = new Map();
  const recorder = { anchors: [key, douyin, xiaohongshu].map(key => ({ key })),
    recordingForAnchor: key => open.get(key) };
  const autoPost = service(undefined, recorder);
  await autoPost.settings(key, { ...settings, enabled: false });
  await autoPost.settings(douyin, { ...settings, homepage: 'https://www.douyin.com/user/EXAMPLE123', titleTemplate: '抖音录像' });
  const xhsSession = store.createSession({ room: 0 });
  open.set(xiaohongshu, xhsSession);
  await autoPost.settings(xiaohongshu, { ...settings, homepage: 'https://xhslink.cn/o/example', titleTemplate: '小红书录像', mode: 'clean' });
  const douyinSession = store.createSession({ room: 0, created: new Date(Date.now() + 1000).toISOString() });
  autoPost.capture(douyinSession, douyin);
  autoPost.capture(douyinSession, douyin);
  const legacyImport = store.createSession({ room: 0, status: 'finished' });
  autoPost.capture(legacyImport);

  assert.equal((await autoPost.settings(key)).enabled, false);
  assert.equal((await autoPost.settings(douyin)).titleTemplate, '抖音录像');
  assert.equal((await autoPost.settings(xiaohongshu)).mode, 'clean');
  assert.deepEqual(autoPost.snapshot().jobs.map(job => [job.session, job.title]),
    [[douyinSession.id, '抖音录像'], [xhsSession.id, '小红书录像']]);
  await autoPost.tick();
  assert.deepEqual(history, []);

  for (const session of [xhsSession, douyinSession]) {
    const source = store.addSource(session.id, path.join(root, session.id + '.flv'), 0, session.created, true);
    store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
    store.run("UPDATE sessions SET duration=3,status='finished' WHERE id=?", session.id);
  }
  await autoPost.tick();
  await autoPost.tick();
  assert.deepEqual(history, [{ id: xhsSession.id, scope: 'full', mode: 'clean' },
    { id: douyinSession.id, scope: 'full', mode: 'dual' }]);
  autoPost.remove(xiaohongshu);
  assert.equal(autoPost.snapshot().jobs.find(job => job.session === xhsSession.id).status, 'cancelled');
  assert.equal(autoPost.snapshot().jobs.find(job => job.session === douyinSession.id).status, 'exporting');
});

test('抖音旧直播间识别为主播后沿用原投稿授权和排队任务', async t => {
  const { store, credentials, service } = await setup(t);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const previous = 'douyin:123', key = 'douyin-user:911';
  const session = store.createSession({ room: 0 });
  const recorder = { anchors: [{ key: previous }], recordingForAnchor: () => session };
  const autoPost = service(undefined, recorder);
  await autoPost.settings(previous, settings);
  autoPost.moveAnchor(previous, key);
  recorder.anchors = [{ key }];
  await autoPost.tick();
  assert.equal(autoPost.snapshot().jobs[0].status, 'queued');
  assert.equal((await autoPost.settings(key)).enabled, true);
  assert.equal(store.setting('bilibili-auto-post:'+previous), undefined);
  assert.equal(store.get('SELECT room FROM auto_post_jobs WHERE session=?', session.id).room, key);
});


test('以前只同意模拟的设置不会升级为真实授权', async t => {
  const { root, store, credentials, service, history, submitted } = await setup(t);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const legacyConfig = { ...settings, uid: '123', enabledAt: 0, title: '旧模拟稿件' };
  store.setting('bilibili-auto-post:123', legacyConfig);
  const autoPost = service();
  const session = store.createSession({ room: 123, status: 'finished' });
  const source = store.addSource(session.id, path.join(root, 'old.flv'), 0, session.created, true);
  store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
  store.run('UPDATE sessions SET duration=3 WHERE id=?', session.id);
  store.run("INSERT INTO auto_post_jobs(session,room,config,status) VALUES(?,?,?,'queued')",
    session.id, '123', JSON.stringify(legacyConfig));
  const saved = await autoPost.settings(key);
  assert.equal(saved.enabled, false);
  assert.equal(saved.titleTemplate, settings.titleTemplate);
  await autoPost.tick();
  assert.equal(autoPost.snapshot().jobs[0].status, 'cancelled');
  assert.deepEqual(history, []);
  assert.deepEqual(submitted, []);
});

test('上传工具响应丢失时保留待核对状态，重启或重试不会重复提交', async t => {
  const { root, store, credentials, service, publisher } = await setup(t);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const autoPost = service();
  await autoPost.settings(key, { ...settings, homepage: '  ' });
  const session = store.createSession({ room: 123, status: 'finished', created: new Date(Date.now() + 1000).toISOString() });
  const source = store.addSource(session.id, path.join(root, 'original.flv'), 0, session.created, true);
  store.run('UPDATE sessions SET duration=3 WHERE id=?', session.id);
  store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
  autoPost.capture(session, key);
  await autoPost.tick();
  const clean = path.join(root, 'existing.mp4');
  await fs.writeFile(clean, 'fixture');
  const danmaku = clipFile(clean, 'danmaku');
  await fs.writeFile(danmaku, 'fixture');
  store.run("UPDATE jobs SET status='done',file=?,data=json_set(data,'$.output',json(?)) WHERE session=?",
    clean, JSON.stringify({ danmakuFile: danmaku }), session.id);
  let attempts = 0;
  let description;
  publisher.submit = async ({ config }) => {
    attempts++;
    description = config.desc;
    throw Object.assign(new Error('response lost'), { submissionUncertain: true });
  };
  await autoPost.tick();
  const recovered = service();
  await recovered.tick();
  assert.equal(recovered.snapshot().jobs[0].status, 'uncertain');
  assert.throws(() => recovered.retry(session.id), /核对/);
  assert.equal(attempts, 1);
  assert.equal(description, settings.description);
});

async function scheduledExport(t) {
  const f = await setup(t);
  f.credentials.configured = true;
  f.credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const post = f.service();
  await post.settings(key, { ...settings, mode: 'clean' });
  function record(store, service, seconds) {
    const created = new Date(Date.now() + seconds * 1000).toISOString();
    const session = store.createSession({ room: 123, status: 'finished', created });
    const source = store.addSource(session.id, path.join(f.root, session.id + '.flv'), 0, created, true);
    store.run('UPDATE sources SET closed=2 WHERE id=?', source.id);
    store.run('UPDATE sessions SET duration=3 WHERE id=?', session.id);
    service.capture(session, key);
    return session;
  }
  const session = record(f.store, post, 1);
  await post.tick();
  const jobId = post.snapshot().jobs[0].exportJob;
  assert.ok(jobId);
  return { ...f, post, session, jobId, record };
}

for (const action of ['取消后仅移除记录', '取消后删除任务', '放弃保存', '旧版已取消']) {
  test(`${action}只终止本场自动投稿，重启及重复开录不补投，下一场仍只交一次稿`, async t => {
    const f = await scheduledExport(t);
    const media = new Media(f.store);
    const deletion = new JobDeletion(f.store, media);
    if (action === '放弃保存') {
      f.store.run("UPDATE jobs SET status='save_failed' WHERE id=?", f.jobId);
      await deletion.delete(f.jobId, { confirmed: true, recordOnly: true, abandonSave: true });
    } else {
      if (action === '旧版已取消') {
        f.store.run("UPDATE jobs SET status='cancelled' WHERE id=?", f.jobId);
        await f.post.tick();
      } else {
        // A crash can interrupt saving the export ID after the job was created.
        if (action === '取消后删除任务') f.store.run('UPDATE auto_post_jobs SET export_job=NULL WHERE session=?', f.session.id);
        await media.cancelExport(f.jobId);
      }
      assert.equal(f.post.snapshot().jobs[0].status, 'cancelled');
      if (action === '取消后删除任务') {
        const preview = await deletion.preview(f.jobId);
        await deletion.delete(f.jobId, { confirmed: true, token: preview.token });
      } else {
        await deletion.delete(f.jobId, { confirmed: true, recordOnly: true });
      }
    }
    assert.equal(f.post.snapshot().jobs[0].status, 'cancelled');
    await f.post.close();
    media.close();
    const store = f.reopen(), restored = f.service();
    restored.capture(f.session, key);
    await restored.tick();
    assert.equal(restored.snapshot().jobs[0].status, 'cancelled');
    assert.equal(f.history.length, 1);
    assert.deepEqual(f.submitted, []);
    const next = f.record(store, restored, 2);
    restored.capture(next, key);
    await restored.tick();
    const file = path.join(f.root, 'next.mp4');
    await fs.writeFile(file, 'fixture');
    store.run("UPDATE jobs SET status='done',file=? WHERE session=?", file, next.id);
    await restored.tick();
    await restored.tick();
    assert.deepEqual(f.history.map(job => job.id), [f.session.id, next.id]);
    assert.deepEqual(f.submitted.map(job => job.owner.id), [next.id]);
  });
}

test('原自动导出记录丢失后暂停，不重新排队或借用同一场的其他成片', async t => {
  const f = await scheduledExport(t);
  f.store.run('DELETE FROM jobs WHERE id=?', f.jobId);
  const store = f.reopen(), restored = f.service();
  await restored.tick();
  assert.equal(restored.snapshot().jobs[0].status, 'blocked');
  assert.match(restored.snapshot().jobs[0].error, /找不到原自动导出任务/);
  store.run("INSERT INTO jobs(id,session,status,data,mode) VALUES('other',?,'queued',?,'clean')",
    f.session.id, JSON.stringify({ autoPost: f.session.id }));
  restored.capture(f.session, key);
  await restored.tick();
  assert.equal(restored.snapshot().jobs[0].status, 'blocked');
  assert.equal(restored.snapshot().jobs[0].exportJob, f.jobId);
  assert.equal(f.history.length, 1);
  assert.deepEqual(f.submitted, []);
});

test('取消同场手动导出不影响自动任务，移除尚未回填编号的失败记录只能暂停', async t => {
  const f = await scheduledExport(t);
  const media = new Media(f.store);
  t.after(() => media.close());
  f.store.run('UPDATE auto_post_jobs SET export_job=NULL WHERE session=?', f.session.id);
  f.store.run("INSERT INTO jobs(id,session,status,data,mode) VALUES('manual',?,'queued','{}','clean')", f.session.id);
  await media.cancelExport('manual');
  const deletion = new JobDeletion(f.store, media);
  await deletion.delete('manual', { confirmed: true, recordOnly: true });
  assert.equal(f.post.snapshot().jobs[0].status, 'exporting');
  f.store.run("UPDATE jobs SET status='failed' WHERE id=?", f.jobId);
  await deletion.delete(f.jobId, { confirmed: true, recordOnly: true });
  await f.post.tick();
  assert.equal(f.post.snapshot().jobs[0].status, 'blocked');
  assert.equal(f.post.snapshot().jobs[0].exportJob, f.jobId);
  assert.equal(f.history.length, 1);
  assert.deepEqual(f.submitted, []);
});

test('关闭再开启不会补投已取消的成片，显式重开可登记正在录的场次', async t => {
  const { root, store, credentials, service, history } = await setup(t);
  credentials.configured = true;
  credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
  const autoPost = service();
  await autoPost.settings(key, settings);
  const previous = store.createSession({ room: 123, status: 'finished', created: new Date(Date.now() + 1000).toISOString() });
  autoPost.capture(previous, key);
  const previousTitle = autoPost.snapshot().jobs[0].title;
  const current = store.createSession({ room: 123, status: 'recording', created: new Date(Date.now() + 2000).toISOString() });
  const source = store.addSource(current.id, path.join(root, 'current.flv'), 0, current.created, false);
  store.run('UPDATE sources SET live_opened=1 WHERE id=?', source.id);
  autoPost.capture(current, key);
  await autoPost.settings(key, { ...settings, enabled: false });
  assert(autoPost.snapshot().jobs.every(job => job.status === 'cancelled'));
  await autoPost.settings(key, { ...settings, titleTemplate: '重新开启后的标题' });
  autoPost.capture(previous, key);
  await autoPost.tick();
  assert.deepEqual(autoPost.snapshot().jobs.map(job => [job.status, job.title]), [
    ['queued', '重新开启后的标题'], ['cancelled', previousTitle],
  ]);
  assert.deepEqual(history, []);
});

for (const action of ['关闭自动投稿', '移除主播', '重开旧库']) {
  test(`${action}撤销待重试分 P，已发出的提交继续核对`, async t => {
    const f = await setup(t);
    f.credentials.configured = true;
    f.credentials.cookie = 'SESSDATA=synthetic; DedeUserID=123; bili_jct=mock-csrf';
    const recorder = {anchors:[{key}], recordingForAnchor:() => null};
    let service = f.service(undefined,recorder);
    await service.settings(key,settings);
    const config = f.store.setting('bilibili-auto-post:123');
    const children = new Map();
    const parentStatus = session => service.snapshot().jobs.find(job => job.session === session)?.status;
    for (const status of ['staged','queued','submitting','uncertain']) {
      const session = f.store.createSession({id:status,room:123,status:'finished'});
      const taskId = 'local-' + status;
      f.store.run("INSERT INTO auto_post_jobs(session,room,config,status,export_job,result) VALUES(?,?,?,'uploading',?,?)",
        session.id,'123',JSON.stringify(config),'export-'+status,JSON.stringify({taskId}));
      children.set(taskId,status);
    }
    f.publisher.cancelQueuedAuto = (taskId,session) => {
      assert.equal(taskId,'local-'+session);
      if (!['staged','queued'].includes(children.get(taskId))) return false;
      children.set(taskId,'cancelled');
      return true;
    };
    f.publisher.task = async id => {
      if (children.get(id) === 'staged') children.set(id,'queued');
      return {status:children.get(id)};
    };
    if (action === '关闭自动投稿') await service.settings(key,{...settings,enabled:false});
    if (action === '移除主播') service.remove(key);
    if (action === '重开旧库') {
      recorder.anchors = [];
      await service.refreshUploads();
      assert.equal(children.get('local-queued'),'queued');
      assert.equal(parentStatus('queued'),'uploading');
      f.store.setting('bilibili-auto-post:123',{...config,enabledAt:config.enabledAt+1});
      f.reopen();
      service = f.service(undefined,recorder);
      await service.tick();
    }
    for (const status of ['staged','queued']) {
      assert.equal(children.get('local-'+status),'cancelled');
      assert.equal(parentStatus(status),'cancelled');
      assert.equal(service.isUploadingExport('export-'+status),false);
    }
    await service.refreshUploads();
    assert.equal(children.get('local-submitting'),'submitting');
    assert.equal(parentStatus('submitting'),'uploading');
    assert.equal(children.get('local-uncertain'),'uncertain');
    assert.equal(parentStatus('uncertain'),'uncertain');
    assert.equal(f.submitted.length,0);
  });
}

test('live preparation is limited to the authorized overlay recording and follows its existing session through reconnect',async t=>{
  const {store,credentials,service}=await setup(t);
  credentials.configured=true;credentials.cookie='SESSDATA=test; DedeUserID=123; bili_jct=mock';
  const auto=service();await auto.settings(key,settings);
  const session=store.createSession({room:123,status:'recording',created:new Date(Date.now()+5000).toISOString()});
  auto.capture(session,key);assert.deepEqual(auto.liveTargets(),[session.id]);
  store.run("UPDATE sessions SET status='waiting' WHERE id=?",session.id);
  assert.deepEqual(auto.liveTargets(),[session.id]);
  credentials.cookie='SESSDATA=test; DedeUserID=456; bili_jct=mock';
  assert.deepEqual(auto.liveTargets(),[]);
  credentials.cookie='SESSDATA=test; DedeUserID=123; bili_jct=mock';
  store.run("UPDATE sessions SET status='finishing' WHERE id=?",session.id);
  assert.deepEqual(auto.liveTargets(),[]);
  await auto.settings(key,{...settings,mode:'clean'});
  const other=store.createSession({room:123,status:'recording',created:new Date(Date.now()+8000).toISOString()});
  auto.capture(other,key);assert.deepEqual(auto.liveTargets(),[]);
  await auto.close();
});

test('two-file opt-in is separate from automatic posting, rejects malformed switches and stays off on existing settings',async t=>{
  const f=await setup(t);f.credentials.configured=true;
  f.credentials.cookie='SESSDATA=synthetic; DedeUserID=123; bili_jct=test';
  const post=f.service();await post.settings(key,settings);
  assert.notEqual((await post.settings(key)).overlapUpload,true);
  await assert.rejects(post.settings(key,{...settings,overlapUpload:'true'}),/设置无效/);
  assert.equal((await post.settings(key,{...settings,overlapUpload:true})).overlapUpload,true);
  assert.notEqual((await post.settings(key,{...settings,overlapUpload:true,mode:'clean'})).overlapUpload,true);
  await post.close();
});

test('cancelling either part of an automatic pair cancels the one publication, including after restart',async t=>{
  for(const cancel of ['linked-clean','linked-chat'])await t.test(cancel,async t=>{
    const f=await setup(t);f.credentials.configured=true;
    f.credentials.cookie='SESSDATA=synthetic; DedeUserID=123; bili_jct=test';
    const post=f.service();
    await post.settings(key,{...settings,overlapUpload:true});
    const session=f.store.createSession({room:123,status:'finished',created:new Date(Date.now()+30000).toISOString()});
    f.store.run('UPDATE sessions SET duration=120 WHERE id=?',session.id);
    post.capture(session,key);
    for(const [id,mode,link] of [['linked-clean','clean',{pairedDanmakuId:'linked-chat'}],['linked-chat','danmaku',{pairedCleanId:'linked-clean'}]]){
      f.store.run("INSERT INTO jobs(id,session,created,status,data,mode) VALUES(?,?,?,'queued',?,?)",id,session.id,session.created,
        JSON.stringify({id,session:session.id,mode,scope:'full',batchId:'one',autoPost:session.id,...link}),mode);
    }
    f.store.run("UPDATE auto_post_jobs SET export_job='linked-chat',status='exporting' WHERE session=?",session.id);
    const media=new Media(f.store);await media.cancelExport(cancel);
    assert.equal(post.snapshot().jobs[0].status,'cancelled');
    await post.close();media.close();f.reopen();
    const fresh=f.service();await fresh.tick();
    assert.equal(fresh.snapshot().jobs[0].status,'cancelled');assert.equal(f.submitted.length,0);
    assert.equal(f.history.length,0);await fresh.close();
  });
});

test('polling a running automatic export avoids loading its gift bitmaps; completion still validates the actual job',async t=>{
  const f=await scheduledExport(t);
  f.store.run("UPDATE jobs SET status='running',data=json_set(data,'$.giftIcons',?) WHERE id=?",'x'.repeat(500000),f.jobId);
  const read=f.store.get.bind(f.store);
  let full=0;
  f.store.get=(sql,...args)=>{if(/SELECT \* FROM jobs WHERE session=/i.test(sql))full++;return read(sql,...args);};
  await f.post.tick();await f.post.tick();assert.equal(full,0);
  f.store.run("UPDATE jobs SET status='done' WHERE id=?",f.jobId);
  await f.post.tick();
  assert.ok(full>0);assert.equal(f.submitted.length,0,'a missing file still blocks submission');
  await f.post.close();
});

for (const prior of ['uploading','uncertain','submitted','receipt','publisher','no-response','clips','other-uid']) {
  test('恢复旧导出时核对同场投稿记录 '+prior,async t=>{
    const f=await scheduledExport(t);
    const {store,session,post,publisher,jobId}=f;
    const clean=path.join(f.root,'saved.mp4');
    await fs.writeFile(clean,'fixture');
    store.run("UPDATE jobs SET status='failed',error='缓存视频编码参数不同，将使用常规导出。' WHERE id=?",jobId);
    await post.tick();
    assert.equal(post.snapshot().jobs[0].status,'blocked');
    store.run("UPDATE jobs SET status='done',file=?,error='' WHERE id=?",clean,jobId);
    new QuickPublish(store,publisher);
    let attempts=0;
    const submit=publisher.submit;
    publisher.submit=async input=>{
      attempts++;
      if (prior!=='no-response') return submit(input);
    };
    if(prior==='receipt')store.run("UPDATE auto_post_jobs SET result=? WHERE session=?",JSON.stringify({taskId:'previous'}),session.id);
    else if(prior==='publisher')publisher.hasAutoSubmission=()=>true;
    else if(prior!=='no-response'){
      const scope=prior==='clips'?'clips':'full';
      store.run("INSERT INTO jobs(id,session,created,status,data,file,mode) VALUES('second',?,?,'done',?,?,'clean')",
        session.id,session.created,JSON.stringify({scope}),clean);
      store.run("INSERT INTO quick_publish_jobs(export_job,session,uid,title,status,form,updated) VALUES('second',?,?,'test',?,'{}',1)",
        session.id,prior==='other-uid'?'456':'123',['clips','other-uid'].includes(prior)?'submitted':prior);
    }
    await post.tick();await post.close();
    f.reopen();
    const restored=f.service();
    await restored.tick();await restored.tick();
    const row=restored.snapshot().jobs[0];
    assert.equal(row.exportJob,jobId);
    if(['clips','other-uid'].includes(prior)){
      assert.equal(attempts,1);
      assert.equal(row.status,'submitted');
    }else{
      assert.equal(attempts,prior==='no-response'?1:0);
      assert.equal(row.status,['receipt','publisher','no-response'].includes(prior)?'uncertain':'blocked');
      assert.match(row.error,/核对/);
      assert.throws(()=>restored.retry(session.id));
    }
    assert.equal(f.history.length,1);
  });
}

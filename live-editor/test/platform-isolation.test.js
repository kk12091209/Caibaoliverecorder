import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { Store } from '../server/store.js';
import { PlatformCookieValidation } from '../server/platform-cookie-validation.js';
import { MultiPlatformRecorder } from '../server/multi-platform-recorder.js';
import { discoverRoomNumber } from '../server/room-lookup.js';
import { recorderStatusDetails } from '../src/recorder-status.js';
import { FLV_HEADER } from '../server/ingest.js';
import { flvTag } from './helpers/source-stream-fixture.js';

const ids = ['bilibili', 'douyin', 'xiaohongshu'];
const uid = '1234567890abcdef12345678';
const roomId = '570530566834076942';
const douyinUrl = 'https://live.douyin.com/123';
const xhsUrl = 'https://www.xiaohongshu.com/livestream/' + roomId;

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'platform-isolation-'));
  const store = new Store(root);
  const recorder = new MultiPlatformRecorder(store, {
    executable: '', bilibiliResolver: { room: async () => null },
    douyin: { chat: { close() {} }, resolver: { room: async () => ({webRid:'123', roomId, streaming:false}) } },
    douyinFollow: { discovery: {
      monitorIdentity: async () => ({uid:'456', name:'主播', ownWebRid:'123'}),
      observe: async () => ({state:'offline-observation'}),
    } },
    xiaohongshu: { chat: { close() {} }, session: { cookie: () => '', close() {} },
      resolver: { resolve: async () => ({uid, name:'主播'}), room: async () => null } },
    ...options,
  });
  t.after(async () => {
    try { await recorder.close(); }
    finally { store.close(); await fs.rm(root, {recursive:true, force:true}); }
  });
  return recorder;
}

test('each adapter recognizes only its own links and unknown inputs never reach a default core', async t => {
  const recorder = await fixture(t);
  for (const [id,url] of [['bilibili','分享 https://b23.tv/sample'],['bilibili','https://live.bilibili.com/123'],
    ['douyin',douyinUrl],['xiaohongshu',xhsUrl]]) {
    assert.equal(recorder.platformForLink(url, 'anchor').id, id);
  }
  recorder.bilibili.addRoom = recorder.bilibili.action = () => assert.fail('incorrect Bilibili fallback');
  await assert.rejects(recorder.addRoom({url:'https://live.bilibili.com.example.invalid/123'}), /未识别/);
  assert.throws(() => recorder.action('other:123','stop'), /平台不可用/);
});

test('closing just Bilibili leaves direct links and explicit choices usable on both other platforms', async t => {
  const recorder = await fixture(t);
  recorder.bilibili.close();
  const result = await recorder.addRoom({url:'123'});
  assert.deepEqual(result.unavailable, ['bilibili']);
  assert.deepEqual(result.candidates.map(room => room.platform), ['douyin']);
  assert.equal(recorder.rooms.length, 0);
  const added = await recorder.addAnchor({url:result.candidates[0].url});
  assert.equal(added.key, 'douyin-user:456');
  assert.equal((await recorder.addAnchor({url:xhsUrl})).key, 'xiaohongshu-user:' + uid);
  assert.equal((await recorder.addRoom({url:douyinUrl})).platform, 'douyin');
});

for (const [index, id] of ids.entries()) {
  test(id + ' startup failure is isolated, retry clears just its own error', async t => {
    const recorder = await fixture(t);
    recorder.bilibili.start = () => (recorder.bilibili.online = true);
    const platform = recorder.platforms.get(id);
    const start = platform.start;
    const failure = new Error('private backend detail');
    platform.start = index === 1 ? () => { throw failure; } : async () => { throw failure; };
    await recorder.start();
    const snapshot = recorder.statusSnapshot();
    assert.equal(snapshot.online, true);
    assert.ok(!JSON.stringify(snapshot).includes('private'));
    for (const row of recorderStatusDetails(snapshot)) {
      assert.equal(row.failed, row.platform === id);
      assert.equal(!!row.error, row.platform === id);
      assert.equal(snapshot.platforms[row.platform].online, row.platform !== id);
    }
    platform.start = start;
    await recorder.start();
    assert.ok(recorderStatusDetails(recorder.statusSnapshot()).every(row => !row.failed && !row.error));
  });
}

test('retry one service without restarting a connected service or doubling a pending launch', async t => {
  const recorder = await fixture(t);
  const slow = Promise.withResolvers(), calls = [];
  recorder.bilibili.start = () => { calls.push('bilibili'); return slow.promise; };
  const start = recorder.xiaohongshu.start.bind(recorder.xiaohongshu);
  recorder.xiaohongshu.start = () => { calls.push('xiaohongshu'); start(); };
  recorder.douyin.start = () => { throw Error('unavailable'); };
  const first = recorder.start();
  await tick();
  assert.ok(recorder.statusSnapshot().platforms.douyin.error);
  delete recorder.douyin.start;
  const retry = recorder.start();
  try {
    await tick();
    assert.equal(recorder.statusSnapshot().platforms.douyin.online, true);
    assert.deepEqual(calls, ['bilibili', 'xiaohongshu']);
    assert.equal((await recorder.addRoom({url:douyinUrl})).platform, 'douyin');
  } finally {
    slow.resolve(false);
    await Promise.all([first,retry]);
  }
  for (const online of [false,true,false,true]) {
    recorder.bilibili.online = online;
    recorder.bilibili.error = online ? '' : '重连中';
    const snapshot = recorder.statusSnapshot();
    assert.equal(snapshot.biliOnline, online);
    assert.equal(snapshot.platforms.bilibili.error, recorder.bilibili.error);
    assert.ok(snapshot.douyinOnline && snapshot.xiaohongshuOnline);
  }
});

test('expired credentials apply to their owner only, independently of service status', async t => {
  const recorder = await fixture(t);
  recorder.bilibili.start = () => (recorder.bilibili.online = true);
  await recorder.start();
  for (const expired of ids) {
    const applied = [], invalid = new Set();
    const credentials = { get:() => 'fixture', generation:() => 1,
      isExpired:id => invalid.has(id), expire:id => invalid.add(id) };
    const validation = new PlatformCookieValidation(credentials, recorder.platforms);
    for (const [id, platform] of recorder.platforms) {
      platform.verifyCookie = async () => id !== expired;
      platform.applySavedCredentials = async () => applied.push(id);
    }
    try {
      await validation.tick();
      assert.deepEqual(applied, [expired]);
      for (const id of ids) {
        assert.equal(validation.status(id), id === expired ? 'invalid' : 'valid');
        assert.equal(recorder.statusSnapshot().platforms[id].online, true);
      }
    } finally { validation.close(); }
  }
});

test('a lookup that ignores cancellation cannot block confirmed candidates or overwrite them later', {timeout:3000}, async () => {
  const cancel = new AbortController(), late = Promise.withResolvers();
  const lookup = discoverRoomNumber('123', [
    {id:'bilibili', lookupRoom: () => late.promise},
    {id:'douyin', lookupRoom: () => ({url:douyinUrl, roomNumber:'123'})},
  ], {signal:cancel.signal});
  await tick();
  cancel.abort();
  const result = await lookup;
  assert.deepEqual(result.unavailable, ['bilibili']);
  late.resolve({roomNumber:'123', url:'https://live.bilibili.com/123'});
  await tick();
  assert.deepEqual(result.candidates.map(room => room.platform), ['douyin']);
});

test('global shutdown cancels a pending lookup, rejects new requests, and never adds the surviving candidate', {timeout:3000}, async t => {
  const recorder = await fixture(t);
  const late = Promise.withResolvers();
  recorder.bilibili.lookupRoom = () => late.promise;
  const pending = assert.rejects(recorder.addRoom({url:'123'}), {code:'RECORDER_CLOSED'});
  await tick();
  await recorder.close();
  await pending;
  late.resolve(null);
  for (const method of ['addAnchor', 'addRoom']) {
    await assert.rejects(recorder[method]({url:douyinUrl}), {code:'RECORDER_CLOSED'});
  }
  assert.equal(recorder.rooms.length, 0);
});

test('accepted exit discards late direct link responses before any platform can register a target', async t => {
  const recorder = await fixture(t);
  const late = Promise.withResolvers(), signals = [];
  const resolve = async (_url,{signal}) => {
    signals.push(signal);
    await late.promise;
    return {uid:'456',name:'主播',ownWebRid:'123'};
  };
  recorder.douyin.following.discovery.monitorIdentity = resolve;
  recorder.xiaohongshu.resolver.resolve = resolve;
  recorder.bilibili.policy = {hasRules:() => true,assertAllowed(){}};
  recorder.bilibili.resolver.room = resolve;
  let coreCalls = 0;
  recorder.bilibili.api = async () => { coreCalls++; };
  const requests = [douyinUrl,xhsUrl,'https://live.bilibili.com/123'].map(url =>
    assert.rejects(recorder.addAnchor({url}), {code:'RECORDER_CLOSED'}));
  await tick();
  assert.equal(signals.length, 3);
  await recorder.stopForExit([]);
  assert.ok(signals.every(signal => signal.aborted));
  late.resolve();
  await Promise.all(requests);
  assert.equal(coreCalls, 0);
  assert.deepEqual(recorder.anchors, []);
});

test('a shared policy startup error is reported separately and never assigned to Bilibili', async t => {
  const recorder = await fixture(t, {policy:{
    start(){throw Error('internal failure');}, close(){}, snapshot(){return {};},
    hasRules:() => false, blocked:() => false,
  }});
  recorder.bilibili.start = () => (recorder.bilibili.online = true);
  await recorder.start();
  const status = recorder.statusSnapshot();
  assert.ok(status.serviceError);
  assert.equal(status.error, '');
  assert.ok(Object.values(status.platforms).every(service => service.online && !service.error));
});

test('an error releasing Douyin follows never skips any writer, including its own', async t => {
  const recorder = await fixture(t);
  const stopped = [];
  recorder.douyin.following.close = async () => { throw Error('follow shutdown'); };
  recorder.bilibili.stopForExit = () => { stopped.push('bilibili'); };
  recorder.douyin.core.stopForExit = () => { stopped.push('douyin'); };
  recorder.xiaohongshu.core.stopForExit = async () => { await tick(); stopped.push('xiaohongshu'); };
  try {
    await assert.rejects(recorder.stopForExit([]), /follow shutdown/);
    assert.deepEqual(stopped.sort(), ids);
  } finally { delete recorder.douyin.following.close; }
});

test('repeated close drains services once and cancels a slow cooperative startup', {timeout:3000}, async t => {
  const recorder = await fixture(t);
  const closes = [];
  recorder.bilibili.start = signal => new Promise(resolve =>
    signal.addEventListener('abort', () => resolve(false), {once:true}));
  for (const [id, platform] of recorder.platforms) {
    const close = platform.close.bind(platform);
    platform.close = async () => { await tick(); await close(); closes.push(id); };
  }
  const starting = recorder.start();
  await Promise.all([recorder.close(), recorder.close()]);
  assert.equal(await starting, false);
  assert.equal(await recorder.start(), false);
  assert.equal(recorder.statusSnapshot().online, false);
  assert.deepEqual(closes.sort(), ids);
});

for (const stopped of ['douyin', 'xiaohongshu']) {
  test(stopped + ' is closed while Bilibili and the remaining service register separate owners', async t => {
    const recorder = await fixture(t);
    await recorder[stopped].close();
    const opened = [], rooms = [];
    recorder.observeRecordings((session, key) => opened.push([session.id, key]));
    const bili = recorder.bilibili;
    bili.online = true;
    bili.api = async (route, input) => {
      if (route !== 'room') return null;
      if (!input) return rooms;
      const room = {...input, autoRecordForThisSession:true, recording:false, name:'B站主播'};
      rooms.push(room);
      return room;
    };
    await fs.mkdir(bili.directory,{recursive:true});
    await recorder.addAnchor({url:'https://live.bilibili.com/123'});
    const other = await recorder.addAnchor({url:stopped === 'douyin' ? xhsUrl : douyinUrl});
    assert.equal(other.platform, stopped === 'douyin' ? 'xiaohongshu' : 'douyin');
    const source = 'fixture-live.flv';
    await fs.writeFile(path.join(bili.directory,source), Buffer.concat([FLV_HEADER, flvTag(9,0,24,{header:true})]));
    const event = { EventId:'open', EventType:'FileOpening', EventData:{
      RoomId:123, RelativePath:source, FileOpenTime:new Date().toISOString(),
    }};
    await bili.event(event);
    await bili.event(event);
    const session = recorder.recordingForAnchor('bilibili:123');
    assert.deepEqual(opened, [[session.id,'bilibili:123']]);
    assert.ok(!recorder.recordingForAnchor(other.key));
    await bili.event({...event,EventId:'close',EventType:'FileClosed'});
    assert.equal(recorder.store.sources(session.id)[0].closed, 1);
  });
}

test('while Bilibili is connecting, Douyin and Xiaohongshu write separate FLVs and close their own sources', async t => {
  const waiting = Promise.withResolvers();
  const metadata = (webRid, url) => ({webRid, roomId, streaming:true, name:'主播', title:'直播', stream:{url}});
  const douyin = metadata('123', 'https://pull-test.douyincdn.com/stream.flv');
  const xhs = {...metadata(roomId, 'https://live-source-play-hw.xhscdn.com/live/' + roomId + '.flv'), ownerId:uid};
  const stream = {
    pollMs:60000, chat:{start(){},stop(){},close(){}},
    request:async (_url,{signal}) => new Response(new ReadableStream({start(controller) {
      controller.enqueue(Buffer.concat([FLV_HEADER, flvTag(9,0,24,{header:true}),
        flvTag(9,0,24,{key:true}), flvTag(9,1000,24,{key:true})]));
      signal.addEventListener('abort', () => controller.close(), {once:true});
    }})),
  };
  const recorder = await fixture(t, {
    douyin:{...stream,resolver:{room:async () => douyin}},
    xiaohongshu:{...stream,session:{cookie:() => '',close(){}},
      resolver:{room:async () => xhs,resolve:async () => ({uid,name:xhs.name,metadata:xhs})}},
  });
  recorder.bilibili.start = () => waiting.promise;
  const opened = [];
  recorder.observeRecordings((session, key) => opened.push([session.id, key]));
  const starting = recorder.start();
  try {
    await Promise.all([recorder.addRoom({url:douyinUrl}), recorder.addRoom({url:xhsUrl})]);
    for(let n=0; n<250 && recorder.rooms.filter(room=>room.recording).length<2; n++) await delay(10);
    assert.deepEqual(recorder.rooms.filter(room=>room.recording).map(room=>room.platform), ids.slice(1));
    assert.ok(recorder.statusSnapshot().platforms.bilibili.starting);
    assert.equal(recorder.connectionPending, false);
    assert.deepEqual(opened.map(([,key]) => key).sort(), ['douyin:123','xiaohongshu-user:' + uid]);
    for(const [id,key] of opened) assert.equal(recorder.recordingForAnchor(key).id,id);
    assert.equal(new Set(opened.map(([id]) => id)).size, 2);
    assert.equal(await recorder.stopIdle(), false);
  } finally { waiting.resolve(false); await starting; }
  await recorder.stopForExit(await recorder.roomsForExit());
  const sessions = recorder.materialOrigins(recorder.store.sessions());
  assert.deepEqual(sessions.map(session=>session.platform).sort(), ids.slice(1));
  for(const session of sessions) {
    const [source] = recorder.store.sources(session.id);
    assert.ok(source.closed);
    assert.ok((await fs.stat(source.path)).size > FLV_HEADER.length);
  }
});

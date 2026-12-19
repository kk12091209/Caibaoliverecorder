import assert from 'node:assert/strict';
import test from 'node:test';
import { BilibiliStandby } from '../server/bilibili-standby.js';

const eligible = room => room.autoRecord === true;
const first = { roomId: 1, autoRecord: true, danmakuConnected: true };
const second = { roomId: 2, autoRecord: true, danmakuConnected: true };
const signal = '12345678-1234-1234-1234-123456789012';

test('待播补查按房间错开，重连即查，心跳到期结束', async () => {
  let now = 100;
  const calls = [];
  const standby = new BilibiliStandby({
    now: () => now, eligible, probe: async id => { calls.push(id); return true; },
  });
  const rooms = [first, second, { roomId: 3, autoRecord: false }];
  await standby.tick(rooms);
  standby.heartbeat(true);
  await standby.tick(rooms);
  await standby.tick(rooms);
  assert.deepEqual(calls, [1]);
  now += 2000;
  await standby.tick(rooms);
  assert.deepEqual(calls, [1, 2]);
  now += 2000;
  await standby.tick([{ ...first, danmakuConnected: false }, second]);
  assert.deepEqual(calls, [1, 2, 1]);
  now += 2000;
  await standby.tick(rooms);
  assert.deepEqual(calls, [1, 2, 1, 1]);
  now += 25_000;
  await standby.tick(rooms);
  assert.equal(standby.watching, false);
  assert.deepEqual(calls, [1, 2, 1, 1]);
});

test('唤醒信号去重，真正查房失败后退避，录制中有媒体的房间不重复查', async () => {
  let now = 100;
  const calls = [];
  const writing = { ...second, recording: true, recordingHasOutput: true, recordingTaskId: 'fixture-task' };
  const rooms = [first, writing];
  const standby = new BilibiliStandby({
    now: () => now, eligible, probe: async id => { calls.push(id); return calls.length >= 3; },
  });
  standby.heartbeat(false, signal);
  await standby.tick(rooms);
  now += 2000;
  await standby.tick(rooms);
  now += 4999;
  await standby.tick(rooms);
  assert.deepEqual(calls, [1, 1]);
  now += 1;
  await standby.tick(rooms);
  now += 4000;
  standby.heartbeat(false, signal);
  await standby.tick(rooms);
  assert.deepEqual(calls, [1, 1, 1]);
  assert.deepEqual(standby.snapshot(rooms, true).recordings, ['fixture-task']);
  assert.equal(standby.snapshot(rooms, false).eligible, 0);
});

test('单场守播只补查所选房间，普通监听仍有各自状态', async () => {
  let now = 0;
  const calls = [];
  const rooms = [{ ...first, name: '第一场' }, { ...second, name: '第二场' }];
  const standby = new BilibiliStandby({
    now: () => now, eligible, probe: async id => { calls.push(id); return true; },
  });
  standby.heartbeat(true, signal, '2');
  await standby.tick(rooms);
  now = 2000;
  await standby.tick(rooms);
  assert.deepEqual(calls, [2]);
  assert.deepEqual(standby.snapshot(rooms, true).targets, [
    { id: '1', name: '第一场', active: false, listening: true },
    { id: '2', name: '第二场', active: false, listening: true },
  ]);
});

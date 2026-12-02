import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {recordingDiskLatch} from '../server/recording-disk-latch.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recording-permissions-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return {root, latch: recordingDiskLatch(root)};
}

test('a prepared room can stop when new files cannot be created, independently of other rooms', t => {
  const {root, latch} = fixture(t);
  assert.equal(latch.isStopped('douyin', '42'), false);
  assert.equal(latch.prepare('douyin', '42'), true);
  assert.equal(latch.prepare('douyin', '43'), true);
  assert.equal(latch.prepare('bilibili', 42), true);
  const diskFull = () => {throw Object.assign(new Error('disk full'), {code: 'ENOSPC'});};
  t.mock.method(fs, 'openSync', diskFull);
  t.mock.method(fs, 'mkdirSync', diskFull);
  latch.stop('douyin', '42');
  latch.stop('douyin', '42');
  const reopened = recordingDiskLatch(root);
  assert.equal(reopened.isStopped('douyin', '42'), true);
  assert.equal(reopened.isStopped('douyin', '43'), false);
  assert.equal(reopened.isStopped('bilibili', 42), false);
  t.mock.restoreAll();
  assert.equal(reopened.prepare('douyin', '42'), false);
  reopened.clear('douyin', '42');
  assert.equal(reopened.prepare('douyin', '42'), true);
});

test('a legacy stop can be persisted before the first capture and rearming must succeed', t => {
  const {root, latch} = fixture(t);
  const uid = '1234567890abcdef12345678';
  latch.stop('xiaohongshu-user', uid);
  assert.equal(latch.prepare('xiaohongshu-user', uid), false);
  t.mock.method(fs, 'openSync', () => {throw Object.assign(new Error('quota exceeded'), {code:'EDQUOT'});});
  assert.throws(() => latch.clear('xiaohongshu-user', uid), {code:'EDQUOT'});
  assert.equal(recordingDiskLatch(root).isStopped('xiaohongshu-user', uid), true);
});

test('unexpected paths cannot grant recording permission or erase other files', t => {
  const {root, latch} = fixture(t);
  assert.throws(() => latch.prepare('douyin', '../42'));
  assert.throws(() => latch.stop('../douyin', 42));
  assert.equal(latch.prepare('bilibili', 7), true);
  const permit = path.join(latch.directory, 'bilibili', '7', 'permit');
  fs.unlinkSync(permit);
  fs.mkdirSync(permit);
  assert.throws(() => latch.prepare('bilibili', 7));
  assert.throws(() => latch.stop('bilibili', 7));
  assert.ok(fs.statSync(permit).isDirectory());
  assert.deepEqual(fs.readdirSync(root), ['recording-permissions']);
});

test('a failed flush leaves the original stop in place and no pending grant', t => {
  const {root, latch} = fixture(t);
  latch.prepare('bilibili', 815);
  latch.stop('bilibili', 815);
  t.mock.method(fs, 'fsyncSync', () => {throw Object.assign(new Error('disk full'), {code:'ENOSPC'});});
  assert.throws(() => latch.clear('bilibili', 815), {code:'ENOSPC'});
  assert.equal(recordingDiskLatch(root).prepare('bilibili', 815), false);
  assert.deepEqual(fs.readdirSync(path.join(latch.directory, 'bilibili', '815')), []);
});

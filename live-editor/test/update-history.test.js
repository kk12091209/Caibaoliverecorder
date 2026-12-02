import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { findHistoricalDownloadReceipts, readHistoricalDownloads } from '../server/update-history.js';
import { UPDATE_KEY_ID, UPDATE_PUBLIC_KEY } from '../server/update-trust.js';
import { Updates, packageName, validateMirrorUpdate } from '../server/updates.js';

const platforms = ['darwin-arm64', 'win32-x64'];
const floor = { version: '0.0.0' };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');

function signed(version, bytes, revision = 1, channel = 'stable') {
  const manifest = {
    schema: 1, version, revision, buildId: version + '-r' + revision, channel, notes: [],
    platforms: Object.fromEntries(platforms.map(platform => [platform, {
      name: packageName(version, platform), size: Buffer.byteLength(bytes), sha256: digest(bytes),
    }])),
  };
  const data = Buffer.from(JSON.stringify(manifest));
  return {
    schema: 1, keyId: UPDATE_KEY_ID, data: data.toString('base64'),
    signature: sign(null, data, privateKey).toString('base64'),
  };
}

function candidates(releases, platform = platforms[0], key = publicKey) {
  return readHistoricalDownloads(
    (manifest, beta) => validateMirrorUpdate(manifest, floor, platform, key, { beta }),
    releases,
  );
}

async function fixture(t, releases) {
  const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-history-')));
  t.after(() => fs.rm(work, { recursive: true, force: true }));
  const root = path.join(work, 'updates');
  await fs.mkdir(root);
  const observed = new Map();
  const scan = (options = {}) => findHistoricalDownloadReceipts({
    root, platform: platforms[0], candidates: candidates(releases), existing: [],
    protectedNames: new Set(), idle: () => true, observed, ...options,
  });
  return { work, root, scan, observed };
}

test('公开历史签名离线验证，覆盖两个平台及同名的正式和测试安装包', () => {
  for (const platform of platforms) {
    const entries = candidates(undefined, platform, UPDATE_PUBLIC_KEY);
    assert.equal(entries.length, 9);
    const last = entries.filter(item => item.version === '0.4.10');
    assert.deepEqual(last.map(item => item.revision).sort(), [1, 2, 3]);
    assert.equal(new Set(last.map(item => item.sha256)).size, 3);
    assert.equal(new Set(last.map(item => item.name)).size, 1);
  }
});

test('只接受签名、发布标签、精确长度和摘要均匹配的专用目录旧安装包', async t => {
  const { work, root, scan, observed } = await fixture(t, {
    'v0.4.10': signed('0.4.10', 'stable', 3),
    'v0.4.10-beta.2': signed('0.4.10', 'beta02', 2, 'beta'),
    'v0.4.8': signed('0.4.8', 'wrong-size'),
    'v0.4.7': signed('0.4.7', 'mismatch'),
    'v0.4.6': signed('0.4.1', 'wrong-tag'),
    'v0.4.5': { ...signed('0.4.5', 'forged'), signature: Buffer.alloc(64).toString('base64') },
  });
  const file = name => path.join(root, packageName(name, platforms[0]));
  await Promise.all([
    fs.writeFile(file('0.4.10'), 'beta02'),
    fs.writeFile(file('0.4.8'), 'wrong-size+'),
    fs.writeFile(file('0.4.7'), 'bad-hash'),
    fs.writeFile(file('0.4.6'), 'wrong-tag'),
    fs.writeFile(file('0.4.5'), 'forged'),
    fs.writeFile(path.join(root, 'copy-' + path.basename(file('0.4.10'))), 'beta02'),
    fs.writeFile(path.join(work, path.basename(file('0.4.10'))), 'beta02'),
  ]);

  const receipts = await scan();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].revision, 2);
  assert.equal(receipts[0].key, '0.4.10-r2');
  assert.equal(receipts[0].name, path.basename(file('0.4.10')));
  assert.equal(receipts[0].sha256, digest('beta02'));
  assert.equal((await scan({ existing: receipts })).length, 0);
  assert.equal(observed.has(path.basename(file('0.4.7'))), true);
  const rejectedIdentity = observed.get(path.basename(file('0.4.7')));
  await scan({ existing: receipts });
  assert.equal(observed.get(path.basename(file('0.4.7'))), rejectedIdentity);
  await fs.writeFile(file('0.4.7'), 'mismatch');
  assert.deepEqual((await scan({ existing: receipts })).map(item => item.version), ['0.4.7']);
  assert.equal(await fs.readFile(file('0.4.10'), 'utf8'), 'beta02');
});

test('正使用中的安装包以及符号链接、硬链接和重定向目录不登记', async t => {
  const { work, root, scan } = await fixture(t, {
    'v0.4.10': signed('0.4.10', 'rollback'),
    'v0.4.9': signed('0.4.9', 'external'),
    'v0.4.8': signed('0.4.8', 'external'),
    'v0.4.7': signed('0.4.7', 'idle'),
  });
  const name = version => packageName(version, platforms[0]);
  const outer = path.join(work, 'user-package');
  await fs.writeFile(outer, 'external');
  await fs.writeFile(path.join(root, name('0.4.10')), 'rollback');
  await fs.symlink(outer, path.join(root, name('0.4.9')));
  await fs.link(outer, path.join(root, name('0.4.8')));
  await fs.writeFile(path.join(root, name('0.4.7')), 'idle');
  const protectedNames = new Set([name('0.4.10')]);
  assert.deepEqual(await scan({ protectedNames, idle: () => false }), []);
  assert.deepEqual((await scan({ protectedNames })).map(item => item.version), ['0.4.7']);

  const moved = path.join(work, 'other-directory');
  await fs.rename(root, moved);
  await fs.symlink(moved, root, 'junction');
  assert.deepEqual(await scan({ protectedNames }), []);
  assert.equal(await fs.readFile(outer, 'utf8'), 'external');
});

test('正常回收入口离线登记旧包，保留当前、活动、回滚、未来版本和应用工作区', async t => {
  const { work, root } = await fixture(t, {});
  const platform = platforms[0];
  const contents = {
    '0.4.12': 'future', '0.4.11': 'installed', '0.4.10': 'old beta',
    '0.4.9': 'latest stable', '0.4.8': 'older stable', '0.4.7': 'active',
  };
  const file = version => path.join(root, packageName(version, platform));
  for (const [version, bytes] of Object.entries(contents)) await fs.writeFile(file(version), bytes);
  const stage = path.join(root, 'apply-11111111-2222-4333-8444-555555555555');
  await fs.mkdir(stage);
  const stagingCopy = path.join(stage, path.basename(file('0.4.8')));
  await fs.writeFile(stagingCopy, contents['0.4.8']);
  const signatures = Object.fromEntries(Object.entries(contents).map(([version, bytes]) =>
    version === '0.4.10'
      ? ['v0.4.10-beta.2', signed(version, bytes, 2, 'beta')]
      : ['v' + version, signed(version, bytes)]));
  const values = new Map([
    ['update-download', { version: '0.4.7', name: path.basename(file('0.4.7')), sha256: digest(contents['0.4.7']) }],
    ['update-application', { ticket: path.basename(stage).slice(6) }],
  ]);
  const store = { root: work, setting(key, ...set) {
    if (set.length) values.set(key, set[0]);
    return values.get(key);
  } };
  let busy = true, requests = 0;
  const updater = new Updates(store, {
    platform, current: { version: '0.4.11', revision: 1, buildId: '0.4.11-r1' },
    mirrorPublicKey: publicKey, historicalSignatures: signatures,
    activity: () => ({ updateBusy: busy }), fetcher: async () => { requests++; throw Error('Unexpected network'); },
  });
  t.after(() => updater.close());
  await updater.cleanupRetiredDownloads();
  assert.equal(values.has('update-retired-downloads'), false);
  values.delete('update-application');
  await updater.cleanupRetiredDownloads();
  assert.equal(values.has('update-retired-downloads'), false);
  busy = false;
  await updater.cleanupRetiredDownloads();
  for (const version of ['0.4.10', '0.4.8']) await assert.rejects(fs.stat(file(version)), { code: 'ENOENT' });
  for (const version of ['0.4.12', '0.4.11', '0.4.9', '0.4.7'])
    assert.equal(await fs.readFile(file(version), 'utf8'), contents[version]);
  assert.equal(await fs.readFile(stagingCopy, 'utf8'), contents['0.4.8']);
  const [rollback] = values.get('update-retired-downloads');
  const oldTime = new Date('2020-01-01T00:00:00Z');
  await fs.utimes(file('0.4.9'), oldTime, oldTime);
  await updater.cleanupRetiredDownloads();
  assert.equal(await fs.readFile(file('0.4.9'), 'utf8'), contents['0.4.9']);
  assert.deepEqual(values.get('update-retired-downloads').map(record => record.version), ['0.4.9']);
  // Older clients could register the same path again after its timestamps changed.
  values.set('update-retired-downloads', [rollback, { ...rollback, identity: undefined }]);
  await updater.cleanupRetiredDownloads();
  assert.equal(await fs.readFile(file('0.4.9'), 'utf8'), contents['0.4.9']);
  values.set('update-retired-downloads', [rollback]);
  await fs.unlink(file('0.4.9'));
  await updater.cleanupRetiredDownloads();
  assert.deepEqual(values.get('update-retired-downloads'), []);
  assert.equal(requests, 0);
});

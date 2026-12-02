import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { checkedFile, fingerprint } from './storage-files.js';
import publishedSignatures from './update-history-signatures.json' with { type: 'json' };

// Small, offline set of released manifests. Each was cross-checked against its
// public GitHub release's manifest and package asset digests before inclusion.
export function readHistoricalDownloads(validate, releases = publishedSignatures) {
  const candidates = [];
  for (const [tag, envelope] of Object.entries(releases)) {
    try {
      const item = validate(envelope, tag.includes('-beta.'));
      if (item && new URL(item.fallbackUrl).pathname.endsWith('/' + tag + '/' + item.name))
        candidates.push(item);
    } catch { /* An invalid signature or manifest cannot establish ownership. */ }
  }
  return candidates;
}

const rootId = stat => stat && [stat.dev, stat.ino, stat.birthtimeNs].join('/');
const singleFile = stat => stat?.isFile() && stat.nlink === 1n;

async function hashSameFile(root, file, identity, directory, allowed, checkFile) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(file, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!singleFile(opened) || fingerprint(opened) !== identity || !allowed()) return null;
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) {
      if (!allowed()) return null;
      hash.update(chunk);
    }
    const read = await handle.stat({ bigint: true });
    const current = await checkFile(root, file, { missing: true });
    if (!singleFile(read) || !singleFile(current) || fingerprint(read) !== identity ||
        fingerprint(current) !== identity ||
        rootId(await checkFile(path.dirname(root), root, { directory: true, missing: true })) !== directory ||
        !allowed()) return null;
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

export async function findHistoricalDownloadReceipts({
  root, platform, candidates, existing, protectedNames, idle, observed, checkFile = checkedFile,
}) {
  if (!candidates.length || !idle()) return [];
  let directory, names;
  try {
    directory = rootId(await checkFile(path.dirname(root), root, { directory: true, missing: true }));
    if (!directory) return [];
    names = new Set(await fs.readdir(root));
  } catch { return []; }

  const groups = new Map();
  // A registered path belongs to normal receipt verification. Rediscovering
  // it by signed bytes alone could claim a same-name replacement or add a
  // second owner for the rollback file after a timestamp change.
  const registered = new Set(existing.filter(record => record && record.folder === undefined &&
    (!record.platform || record.platform === platform)).map(record => record.name));
  for (const item of candidates) {
    if (!names.has(item.name) || protectedNames.has(item.name) || registered.has(item.name)) continue;
    const group = groups.get(item.name) ?? [];
    group.push(item);
    groups.set(item.name, group);
  }

  const receipts = [];
  for (const [name, group] of groups) {
    if (!idle()) break;
    const file = path.join(root, name);
    try {
      const stat = await checkFile(root, file, { missing: true });
      if (!singleFile(stat)) continue;
      const possible = group.filter(item => BigInt(item.size) === stat.size);
      if (!possible.length) continue;
      const identity = fingerprint(stat);
      if (observed.get(name) === identity) continue;
      const digest = await hashSameFile(root, file, identity, directory, idle, checkFile);
      if (!digest) continue;
      const match = possible.find(item => item.sha256 === digest);
      if (!match) {
        observed.set(name, identity);
        continue;
      }
      const { key, version, revision, size, sha256, buildId, channel } = match;
      receipts.push({
        key, version, revision, name, size, sha256, platform, identity,
        ...(buildId ? { buildId, channel } : {}),
      });
    } catch { /* An inaccessible or changed file remains unclaimed. */ }
  }
  return receipts;
}

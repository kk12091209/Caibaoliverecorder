import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { checkedFile, fingerprint } from './storage-files.js';

const downloadFolder = /^download-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Preserve the caller-visible path. macOS exposes system aliases such as
// /var/folders and /tmp for the canonical /private locations.
function canonicalSystemPath(file) {
  if (process.platform === 'darwin' && /^\/(tmp|var)\//.test(file)) return '/private' + file;
  return file;
}
export function checkedDownloadFile(root, file, options) {
  return checkedFile(canonicalSystemPath(root), canonicalSystemPath(file), options);
}

export function downloadPath(root, receipt, expectedName) {
  if (!expectedName || expectedName !== path.basename(expectedName) || receipt?.name !== expectedName ||
      typeof receipt.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.sha256))
    throw new Error('更新缓存记录无效。');
  if (receipt.folder === undefined) return path.join(root, expectedName);
  if (!downloadFolder.test(receipt.folder)) throw new Error('更新缓存目录记录无效。');
  return path.join(root, receipt.folder, expectedName);
}

// Keep the r4 receipt format. Reject a reused inode if the file was created
// after the recorded change time. The caller still verifies the full digest.
function sameFileAfterTimestampChange(identity, stat) {
  try {
    const saved = JSON.parse(identity);
    return stat.ino > 0n && saved.dev === String(stat.dev) && saved.ino === String(stat.ino) &&
      saved.size === String(stat.size) && /^-?\d+$/.test(saved.mtimeNs) &&
      /^-?\d+$/.test(saved.ctimeNs) && stat.birthtimeNs <= BigInt(saved.ctimeNs);
  } catch { return false; }
}

// Older builds stored the verified digest and name in SQLite, without a file
// fingerprint. For these receipts the signed content must still match.
export async function verifyDownload(root, file, receipt, allowed, {forCleanup = false} = {}) {
  if (!allowed()) return null;
  const before = await checkedDownloadFile(root, file, {missing:true});
  if (!before) return 'missing';
  const identity = fingerprint(before);
  if (before.nlink !== 1n) return null;
  if (receipt.identity && receipt.identity !== identity &&
      !(forCleanup && sameFileAfterTimestampChange(receipt.identity, before))) return null;
  const handle = await fs.open(file, 'r');
  try {
    if (fingerprint(await handle.stat({bigint:true})) !== identity) return null;
    const hash = createHash('sha256');
    let nextCheck = 0;
    for await (const chunk of handle.createReadStream({autoClose:false, highWaterMark:1024*1024})) {
      if (performance.now() >= nextCheck) {
        if (!allowed()) return null;
        nextCheck = performance.now() + 100;
      }
      hash.update(chunk);
    }
    if (hash.digest('hex') !== receipt.sha256) return null;
  } finally { await handle.close(); }
  const current = await checkedDownloadFile(root, file, {missing:true});
  return allowed() && current?.nlink === 1n && fingerprint(current) === identity ? identity : null;
}

export async function removeDownload(root, file, receipt, allowed) {
  const verified = await verifyDownload(root, file, receipt, allowed, {forCleanup:true});
  if (!verified || !allowed()) return false;
  if (verified !== 'missing') {
    const current = await checkedDownloadFile(root, file, {missing:true});
    if (!current || current.nlink !== 1n || fingerprint(current) !== verified || !allowed()) return false;
    await fs.unlink(file);
  }
  if (receipt.folder && receipt.directoryIdentity) {
    const folder = path.dirname(file);
    const stat = await checkedDownloadFile(root, folder, {directory:true, missing:true});
    if (stat && receipt.directoryIdentity === directoryIdentity(stat) && allowed()) {
      try { await fs.rmdir(folder); }
      catch (error) { if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code)) throw error; }
    }
  }
  return true;
}

export function directoryIdentity(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

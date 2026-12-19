import path from 'node:path';
import { checkedFile, inside } from './storage-files.js';
import { readCleanupVolume } from './cleanup-volume.js';

export const invalidReceiptMessage = '这条素材的清理记录异常，已暂停清理并保留原记录和文件。';

// null means the entire row must stay untouched. In particular, don't filter
// bad entries out: a later reconciliation would then overwrite the evidence.
export function parseRetainedPaths(raw) {
  if (typeof raw !== 'string') return null;
  let items;
  try { items = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    if (typeof item?.path !== 'string' || !item.path.trim() || item.path.includes('\0') ||
        (item.reason !== undefined && typeof item.reason !== 'string')) return null;
    const proof = item.reviewLocation;
    if (proof !== undefined && (!proof || typeof proof.root !== 'string' || !proof.root ||
        ![proof.dev, proof.ino, proof.birthtimeNs].every(value => typeof value === 'string' && /^-?\d+$/.test(value)) ||
        (proof.volume !== undefined && typeof proof.volume !== 'string'))) return null;
  }
  return items;
}

export function invalidCleanupReceipt(store, id) {
  // Only sessions.purge_retained uses '' to mean "no receipt".
  return store.all(`SELECT purge_retained AS raw FROM sessions WHERE id=? AND purge_retained<>''
    UNION ALL SELECT paths FROM cleanup_retained WHERE session=?`, id, id)
    .some(({raw}) => !parseRetainedPaths(raw));
}

export function assertCleanupReceipts(store, id) {
  if (invalidCleanupReceipt(store, id)) {
    throw Object.assign(new Error(invalidReceiptMessage), {status:409, code:'INVALID_CLEANUP_RECEIPT'});
  }
}

// These identities only authorize retiring a historical display row. They
// must never be used as evidence that the file itself may be deleted.
function managedPath(root, file) {
  return typeof root === 'string' && path.isAbsolute(root) && typeof file === 'string' && path.isAbsolute(file) &&
    ['originals', 'archives', 'chunks'].some(name => inside(path.join(root, name), file));
}

const readParent = parent => checkedFile(path.dirname(parent), parent, {directory:true, missing:true});

async function volumeFor(parent, device, cache, readVolume) {
  if (!cache.has(device)) cache.set(device, await readVolume(parent,{signal:AbortSignal.timeout(1200)}));
  return cache.get(device);
}

export async function recordRetainedLocations(root, entries, {device, volume, volumes=new Map(), readVolume=readCleanupVolume}={}) {
  const result = [];
  for (const entry of entries) {
    if (!entry?.reviewLocation && managedPath(root, entry?.path)) {
      try {
        const parent = path.dirname(entry.path);
        const dir = await readParent(parent);
        const file = await checkedFile(root, entry.path, {missing:true});
        if (file && dir?.dev === file.dev && dir.ino > 0n && dir.birthtimeNs > 0n &&
            (device === undefined || String(dir.dev) === device)) {
          const observed = await volumeFor(parent, String(dir.dev), volumes, readVolume);
          if (!volume || volume === observed) {
            result.push({...entry, reviewLocation:{root, dev:String(dir.dev), ino:String(dir.ino),
              birthtimeNs:String(dir.birthtimeNs), ...(observed && {volume:observed})}});
            continue;
          }
        }
      } catch { /* An inaccessible or redirected file keeps its original historical receipt. */ }
    }
    result.push(entry);
  }
  return result;
}

export async function retainedFileIsGone(entry, volumes, readVolume=readCleanupVolume) {
  const proof = entry?.reviewLocation;
  if (!managedPath(proof?.root, entry?.path) || !proof.ino || !proof.birthtimeNs || !proof.dev) return false;
  try {
    if (await checkedFile(proof.root, entry.path, {missing:true})) return false;
    const parent = path.dirname(entry.path);
    const dir = await readParent(parent);
    if (!dir || String(dir.ino) !== proof.ino || String(dir.birthtimeNs) !== proof.birthtimeNs) return false;
    if (proof.volume) {
      if (await volumeFor(parent, String(dir.dev), volumes, readVolume) !== proof.volume) return false;
    } else if (String(dir.dev) !== proof.dev) return false;

    const file = await checkedFile(proof.root, entry.path, {missing:true});
    const current = await readParent(parent);
    return !file && current?.dev === dir.dev && current.ino === dir.ino && current.birthtimeNs === dir.birthtimeNs;
  } catch { return false; }
}

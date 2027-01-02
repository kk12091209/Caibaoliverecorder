import {syncLiveStaging} from './live-index-sync.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {cacheBytes, legacyAclWave, validDigest} from './cache-integrity.js';
import { createHash, randomUUID } from 'node:crypto';
import { checkedFile, fingerprint, isDesktopMetadata, pathKey } from './storage-files.js';

const GiB = 1024 ** 3, ID = /^[\w-]{1,100}$/, KEY = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OWNER_FORMAT = 'render-cache-owner-v1', FORMAT = 'render-cache-entry-v1', PENDING_FORMAT = 'render-cache-pending-v1';
const REMOVAL = '.deleting.json', REMOVAL_FORMAT = 'render-cache-removal-v1';
const error = (code, message) => Object.assign(new Error(message), { code });
const cancelled = () => error('PREP_CANCELLED', '后台预处理已暂停。');
function ownerRunning(pid) {
  if(!Number.isSafeInteger(pid)||pid<=0)return true;
  try{process.kill(pid,0);return true;}catch(failure){return failure.code!=='ESRCH';}
}
// 0.5.1 included camera placement in every key once any part of the session
// had a camera. Only a block proven to have no camera may try that exact old
// key. Keep the media, layout, encoder, time range and all file checks intact.
export async function acquirePreparedVideo(cache,plan,spec,options) {
  const lease=await cache.acquire(spec,options);
  if(lease || !plan.plainProfileHash || spec.profileHash!==plan.plainProfileHash)return lease;
  return cache.acquire({...spec,profileHash:plan.profileHash},options);
}

function normalized(spec) {
  if (!spec || spec.version !== 1 || !ID.test(spec.sessionId || '') || !ID.test(spec.sourceId || '') || !Number.isFinite(spec.startMs) || !Number.isFinite(spec.endMs) || spec.startMs < 0 || spec.endMs <= spec.startMs || spec.endMs > Number.MAX_SAFE_INTEGER) throw error('PREP_SPEC', '预处理缓存描述无效。');
  for (const name of ['sourceFingerprint', 'profileHash', 'assHash']) if (typeof spec[name] !== 'string' || !spec[name].length || spec[name].length > 65536) throw error('PREP_SPEC', '预处理缓存签名无效。');
  return Object.fromEntries(['version', 'sessionId', 'sourceId', 'startMs', 'endMs', 'sourceFingerprint', 'profileHash', 'assHash'].map(name => [name, spec[name]]));
}
export function renderCacheKey(spec) { return createHash('sha256').update(JSON.stringify(normalized(spec))).digest('hex'); }
// Optional per-second visual summaries are bound to the existing full cache
// key. Missing or corrupt summaries cannot be used to splice another version.
const windowProof=(key,windows)=>createHash('sha256').update(JSON.stringify(['comment-windows-v1',key,windows])).digest('hex');
function validCommentIndex(record,key) {
  const windows=record?.windows;
  if(!windows||!Array.isArray(windows.cells)||windows.cells.length<1||windows.cells.length>120||
    ![windows.fixed,...windows.cells].every(s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s)))return;
  if(record.proof!==windowProof(key,windows))return;
  return windows;
}

function sealCommentIndex(windows,key) {
  if(windows)return {windows,proof:windowProof(key,windows)};
}

function fileIdentity(stat) { return Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(name => [name, String(stat[name])])); }
const matchIdentity = (stat, identity) => stat && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(name => String(stat[name]) === identity?.[name]);
// chmod/ACL propagation changes ctime. The following ownership test alone
// permits neither playback nor deletion. Hits require receipts and either
// the full five fields, a previously verified identity, or a fresh audit.
const matchRemovalIdentity = (stat, identity) => stat && ['dev', 'ino', 'size', 'mtimeNs'].every(name => String(stat[name]) === identity?.[name]);
const publicEntry = (entry, reason = '缓存身份发生变化，已保留') => ({ path: entry.directory, reason });
const cacheFailure = (path, error) => ({
  path, retryable: !!error.code && !['PREP_PATH','PREP_MANIFEST'].includes(error.code),
  reason: error.code && !error.code.startsWith('PREP_') ? `无法清理缓存（${error.code}）` : '缓存归属或目录无法确认，已保留'
});
function recordMatches(entry, name, value) {
  if (!value || value.token !== path.basename(entry.directory) || value.key !== entry.key) return false;
  if (name === 'owner.json') return value.format === OWNER_FORMAT && value.sessionId === entry.spec.sessionId;
  return value.format === FORMAT && renderCacheKey(value.spec) === entry.key && value.bytes === entry.bytes && matchIdentity(value.fileIdentity, entry.fileIdentity);
}
async function plainDirectory(directory, create = false) {
  const absolute = path.resolve(directory), volume = path.parse(absolute).root; let current = volume;
  for (const part of path.relative(volume, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, part); let stat;
    try { stat = await fs.lstat(current); }
    catch (failure) {
      if (!create || failure.code !== 'ENOENT') throw failure;
      try { await fs.mkdir(current); } catch (failure) { if (failure.code !== 'EEXIST') throw failure; }
      stat = await fs.lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw error('PREP_PATH', '预处理缓存目录包含链接或异常路径。');
  }
  if (pathKey(await fs.realpath(absolute)) !== pathKey(absolute)) throw error('PREP_PATH', '预处理缓存目录实际位置不一致。');
  return absolute;
}
async function readJson(root, file) {
  const stat = await checkedFile(root, file);
  if (stat.nlink !== 1n || stat.size > 262144n) throw error('PREP_MANIFEST', '缓存记录无效。');
  const value = JSON.parse(await fs.readFile(file, 'utf8'));
  if (fingerprint(await checkedFile(root, file)) !== fingerprint(stat)) throw error('PREP_MANIFEST', '缓存记录读取时发生变化。');
  return { value, identity: fileIdentity(stat) };
}
async function removeEmptyDirectory(directory, control) {
  try {
    await plainDirectory(directory); control?.check(); await fs.rmdir(directory); control?.progress();
    return true;
  } catch (failure) {
    if (failure.code === 'ENOENT') return true;
    if (['ENOTEMPTY','EEXIST'].includes(failure.code)) return false;
    throw failure;
  }
}
// Only descend through the cache's key/generation layout. Desktop metadata
// can keep these folders nonempty after all recording data is gone.
async function clearCacheFolders(directory, levels, control, readOnly = false) {
  if (!readOnly && await removeEmptyDirectory(directory, control)) return true;
  let entries;
  try {
    await plainDirectory(directory);
    entries = await fs.readdir(directory, {withFileTypes:true});
  } catch (failure) {
    if (failure.code === 'ENOENT') return true;
    throw failure;
  }
  let clear = true;
  for (const entry of entries) {
    control?.check();
    if (isDesktopMetadata(entry)) continue;
    if (!entry.isDirectory() || !levels[0]?.test(entry.name)) clear = false;
    else if (!await clearCacheFolders(path.join(directory, entry.name), levels.slice(1), control, readOnly)) clear = false;
    if (readOnly && !clear) break;
  }
  if (!readOnly && clear && levels.length) await removeEmptyDirectory(directory, control);
  return clear;
}
async function durableJson(file,value,liveStaging=false) {
  const handle = await fs.open(file, 'wx');
  try {
    await handle.writeFile(JSON.stringify(value));
    if(liveStaging)await syncLiveStaging(handle);
    else await handle.sync();
  } finally { await handle.close(); }
}
async function completeMp4(file, bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw error('PREP_INVALID', '预处理没有生成完整视频。');
  const handle = await fs.open(file, 'r'), seen = new Set(); let position = 0, boxes = 0;
  try {
    while (position < bytes) {
      if (++boxes > 100000 || bytes - position < 8) throw error('PREP_INVALID', '预处理视频结构不完整。');
      const header = Buffer.alloc(16), { bytesRead } = await handle.read(header, 0, Math.min(16, bytes - position), position);
      if (bytesRead < 8) throw error('PREP_INVALID', '预处理视频读取不完整。');
      let size = header.readUInt32BE(0), minimum = 8;
      if (size === 1) { if (bytesRead < 16 || header.readBigUInt64BE(8) > BigInt(Number.MAX_SAFE_INTEGER)) throw error('PREP_INVALID', '预处理视频长度无效。'); size = Number(header.readBigUInt64BE(8)); minimum = 16; }
      else if (!size) size = bytes - position;
      if (size < minimum || size > bytes - position) throw error('PREP_INVALID', '预处理视频数据被截断。');
      seen.add(header.toString('ascii', 4, 8)); position += size;
    }
    if (!['ftyp', 'moov', 'mdat'].every(name => seen.has(name))) throw error('PREP_INVALID', '预处理视频缺少完整 MP4 数据。');
  } finally { await handle.close(); }
}

export class RenderCache {
  constructor(dataRoot, { receipts, minFreeBytes = 2 * GiB, maxBytes = Infinity, pendingTtlMs = 120000, maxPendingBytes = 256 * 1024 ** 2, statfs = directory => fs.statfs(directory, { bigint: true }), now = Date.now, deferOrphanCleanup = () => false } = {}) {
    if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot)) throw error('PREP_PATH', '缓存数据目录必须使用完整路径。');
    // Production has no cache quota. A finite budget remains available to
    // isolated consumers/tests; physical free space is always checked.
    if (![minFreeBytes, maxPendingBytes, pendingTtlMs].every(value => Number.isFinite(value) && value >= 0) || !(maxBytes === Infinity || Number.isFinite(maxBytes) && maxBytes >= 0)) throw error('PREP_SPACE', '缓存容量设置无效。');
    this.root = path.join(path.resolve(dataRoot), 'render-cache', 'v1'); this.minFreeBytes = minFreeBytes; this.maxBytes = maxBytes; this.statfs = statfs; this.now = now;
    this.receipts=receipts; this.deferOrphanCleanup = deferOrphanCleanup;
    this.entries = new Map(); this.revision = 0; this.loaded = new Set(); this.loading = new Map(); this.building = new Map(); this.blocked = new Set(); this.waiters = new Set(); this.closed = false; this.reserved = 0; this.spaceQueue = Promise.resolve(); this.inventoryReady = false;
    this.pending = new Map(); this.pendingCleanup = new Set(); this.pendingQueue=Promise.resolve(); this.pendingTtlMs = pendingTtlMs; this.maxPendingBytes = maxPendingBytes;
  }
  getKey(spec) { return renderCacheKey(spec); }
  assertAllowed(id) { if (this.closed || this.blocked.has(id)) throw cancelled(); }
  notify() { for (const waiter of [...this.waiters]) if (!this.busySession(waiter.id)) { this.waiters.delete(waiter); waiter.resolve(); } }
  busySession(id) { return [...this.building.values()].some(work => work.spec.sessionId === id && !work.settled) || [...this.entries.values()].some(entry => entry.spec.sessionId === id && entry.leases > 0); }
  blockSession(id) { if (!ID.test(id || '')) throw error('PREP_SPEC', '素材编号无效。'); this.blocked.add(id); }
  allowSession(id) { this.blocked.delete(id); }
  async cancelSession(id) {
    this.blockSession(id);
    for (const work of this.building.values()) if (work.spec.sessionId === id) work.controller.abort();
    if (this.busySession(id)) await new Promise(resolve => { this.waiters.add({ id, resolve }); this.notify(); });
    await this.dropPending(entry => entry.spec.sessionId === id);
  }
  async loadSession(id, refresh = false, removingSession = false) {
    if (!ID.test(id || '')) throw error('PREP_SPEC', '素材编号无效。');
    while (this.loading.has(id)) {
      await this.loading.get(id);
      if (!removingSession) return;
    }
    if (this.loaded.has(id) && !refresh) return;
    const operation = (async () => {
      const sessionRoot = path.join(this.root, id); let keys;
      try { await plainDirectory(sessionRoot); keys = await fs.readdir(sessionRoot); } catch (failure) { if (failure.code === 'ENOENT') { this.loaded.add(id); return; } throw failure; }
      for (const key of keys.filter(key => KEY.test(key))) {
        const folder = path.join(sessionRoot, key); let generations;
        try { await plainDirectory(folder); generations = await fs.readdir(folder); } catch { continue; }
        for (const token of generations.filter(token => UUID.test(token))) {
          const directory = path.join(folder, token), entryId = pathKey(directory);
          if (this.entries.has(entryId)) continue;
          try {
            await plainDirectory(directory);
            // A removal receipt is written before the first unlink. It keeps
            // ownership proof when shutdown interrupted metadata deletion.
            let removal;
            try { removal = await readJson(this.root, path.join(directory, REMOVAL)); }
            catch (failure) { if (failure.code !== 'ENOENT') continue; }
            if (removal) {
              const value = removal.value;
              if (value.format !== REMOVAL_FORMAT || value.token !== token || value.spec?.sessionId !== id || renderCacheKey(value.spec) !== key) continue;
              if (!['fileIdentity','manifestIdentity','ownerIdentity'].every(field=>['dev','ino','size','mtimeNs'].every(name=>typeof value[field]?.[name]==='string'))) continue;
              this.revision++; this.entries.set(entryId, { id: entryId, directory, file: path.join(directory,'video.mp4'), spec: normalized(value.spec), key, bytes: Number(value.fileIdentity.size), fileIdentity: value.fileIdentity, manifestIdentity: value.manifestIdentity, ownerIdentity: value.ownerIdentity, removing: true, created: 0, lastUsed: 0, leases: 0, deleting: false });
              continue;
            }
            const owner = await readJson(this.root, path.join(directory, 'owner.json'));
            // An interrupted process may leave an explicitly owned pending
            // result. Never promote it after restart: discard only files whose
            // saved identities still match, without broad orphan cleanup.
            if(![...this.pending.values()].some(entry=>entry.directory===directory)&&!this.building.has(key)){
              let pending;
              try{pending=await readJson(this.root,path.join(directory,'pending.json'));}catch(failure){if(failure.code!=='ENOENT')continue;}
              if(pending){
                const p=pending.value;
                if(p.format!==PENDING_FORMAT||p.token!==token||p.spec?.sessionId!==id||renderCacheKey(p.spec)!==key||owner.value.format!==OWNER_FORMAT||owner.value.token!==token||owner.value.key!==key||owner.value.sessionId!==id||JSON.stringify(owner.identity)!==JSON.stringify(p.ownerIdentity))continue;
                if(!['dev','ino','size','mtimeNs','ctimeNs'].every(name=>typeof p.partialIdentity?.[name]==='string'))continue;
                if(ownerRunning(owner.value.ownerPid)||!removingSession&&this.deferOrphanCleanup(id))continue;
                await this.discardBuild(directory,owner.identity,{partialIdentity:p.partialIdentity,pendingIdentity:pending.identity});
                continue;
              }
            }
            const record = await readJson(this.root, path.join(directory, 'manifest.json')), value = record.value;
            if (owner.value.format !== OWNER_FORMAT || owner.value.token !== token || owner.value.sessionId !== id || owner.value.key !== key || value.format !== FORMAT || value.token !== token || value.key !== key || value.spec?.sessionId !== id || renderCacheKey(value.spec) !== key || !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || value.fileIdentity?.size !== String(value.bytes)) continue;
            this.revision++; this.entries.set(entryId, { id: entryId, directory, file: path.join(directory, 'video.mp4'), spec: normalized(value.spec), contentHash:owner.value.contentHash,contentSha256:value.contentSha256,windows:validCommentIndex(value.commentIndex,key), legacyIndex:!Object.hasOwn(value,'commentIndex'), key, bytes: value.bytes, fileIdentity: value.fileIdentity, manifestIdentity: record.identity, ownerIdentity: owner.identity, created: Number(value.created) || 0, lastUsed: Number(value.created) || 0, leases: 0, deleting: false });
          } catch { /* Corrupt or unknown generations are preserved, never hits. */ }
        }
      }
      this.loaded.add(id);
    })().finally(() => this.loading.delete(id));
    this.loading.set(id, operation); return operation;
  }
  async loadAll() {
    let sessions; try { await plainDirectory(this.root); sessions = await fs.readdir(this.root); } catch (failure) { if (failure.code === 'ENOENT') { this.inventoryReady = true; return; } throw failure; }
    for (const id of sessions.filter(name => ID.test(name))) await this.loadSession(id);
    this.inventoryReady = true;
  }
  lease(entry) {
    if (entry.deleting) return null;
    entry.leases++; let released = false; entry.lastUsed = this.now();
    return { file: entry.file, bytes: entry.bytes, key: entry.key, release: () => { if (released) return; released = true; entry.leases--; this.notify(); } };
  }
  async valid(entry,options={}) {
    if (entry.removing) return false;
    const stat = await checkedFile(this.root, entry.file);
    if (stat.nlink!==1n||!matchRemovalIdentity(stat,entry.fileIdentity))return false;
    // File ownership and both receipts must still match even on the fast path.
    const records=async()=>{
      const manifest=await readJson(this.root,path.join(entry.directory,'manifest.json'));
      const owner=await readJson(this.root,path.join(entry.directory,'owner.json'));
      return matchIdentity(manifest.identity,entry.manifestIdentity)&&matchIdentity(owner.identity,entry.ownerIdentity)&&
        recordMatches(entry,'manifest.json',manifest.value)&&recordMatches(entry,'owner.json',owner.value)&&
        manifest.value.contentSha256===entry.contentSha256&&owner.value.contentHash===entry.contentHash&&
        (entry.contentHash===undefined||entry.contentHash==='sha256'&&validDigest(entry.contentSha256))&&
        (entry.contentSha256===undefined||validDigest(entry.contentSha256));
    };
    if(!await records())return false;
    if(matchIdentity(stat,entry.fileIdentity))return true;
    const current=fingerprint(stat);
    const proof=entry.verified??this.receipts?.read(entry);
    if(proof&&entry.contentSha256&&entry.contentSha256!==proof.sha256)return false;
    if(proof?.identity===current){entry.verified=proof;return true;}
    // A catalog scan, UI preview or live recording must never start a read
    // of every MP4. Revalidate only a requested block after the key matches.
    if(!options.recover)return false;
    const expected=entry.contentSha256??proof?.sha256;
    if(!expected&&!legacyAclWave(entry.fileIdentity,stat,entry.ownerIdentity,entry.manifestIdentity))return false;
    if(options.budget)await options.budget.admit();
    if(!options.available()){options.reason='unavailable';return false;}
    const check=()=>{
      this.assertAllowed(entry.spec.sessionId);
      if(options.signal?.aborted)throw cancelled();
      if(!options.available()){options.reason='unavailable';throw error('PREP_STALE','录制优先，暂缓复核。');}
    };
    if(!expected){
      await completeMp4(entry.file,entry.bytes);
      check();
      options.reason='legacyFailed';
      if(!await options.recover(entry.file))return false;
    }
    const digest=await cacheBytes(this.root,entry.file,stat,check,{budget:options.budget});
    if(expected&&digest!==expected){options.reason='digestMismatch';return false;}
    if(!await records())return false;
    const after=await checkedFile(this.root,entry.file);
    if(after.nlink!==1n||fingerprint(after)!==current)return false;
    check();
    this.receipts?.save(entry,after,digest);
    entry.verified={identity:current,sha256:digest};
    options.recovered=expected?'digest':'legacy';
    return true;
  }
  // The caller must still acquire the chosen entry and validate its MP4
  // before use. These are candidates, never leases or trusted file paths.
  commentSources(spec) {
    const result=[];
    for(const entry of this.entries.values()){
      const s=entry.spec;
      if(entry.deleting||s.sessionId!==spec.sessionId||s.sourceId!==spec.sourceId||
         s.startMs!==spec.startMs||s.endMs!==spec.endMs||s.profileHash!==spec.profileHash||
         s.sourceFingerprint!==spec.sourceFingerprint||s.assHash===spec.assHash)continue;
      if(entry.windows&&entry.windows.fixed===spec.fixedHash)
        result.push({spec:s,windows:entry.windows,created:entry.created});
      else if(entry.legacyIndex&&s.assHash===spec.originalHash)
        result.push({spec:s,legacy:true,created:entry.created});
    }
    return result.sort((a,b)=>b.created-a.created);
  }
  hasCommentIndex(sessionId,block,allowLegacy=false) {
    for(const e of this.entries.values())if(!e.deleting&&(e.windows||allowLegacy&&e.legacyIndex)&&e.spec.sessionId===sessionId&&
      e.spec.sourceId===block.source.id&&e.spec.startMs===block.startMs&&e.spec.endMs===block.endMs)return true;
    return false;
  }
  async acquire(spec, options={}) {
    spec = normalized(spec); this.assertAllowed(spec.sessionId); const key = renderCacheKey(spec);
    await this.loadSession(spec.sessionId); this.assertAllowed(spec.sessionId);
    const entries = [...this.entries.values()].filter(entry => entry.key === key && !entry.deleting).sort((a, b) => b.created - a.created);
    for (const entry of entries) {
      const lease = this.lease(entry); if (!lease) continue;
      try {
        if(await this.valid(entry,options)){this.assertAllowed(spec.sessionId);return lease;}
      }catch(failure){
        if(options.signal?.aborted||failure.code==='PREP_CANCELLED'||failure.code==='CACHE_VERIFY_DEFERRED'){
          lease.release();throw failure;
        }
      }
      lease.release();
    }
    return null;
  }
  // Fast negative lookups for a growing recording. A positive lookup still
  // requires a fresh source check and a validated lease via acquire().
  async candidateBlocks(sessionId,profileHash,plainProfileHash) {
    this.assertAllowed(sessionId);
    await this.loadSession(sessionId);
    this.assertAllowed(sessionId);
    // A 30s camera-free block must still split a 60s export minute after
    // another part of the recording acquires an independent camera.
    const matches=s=>s.sessionId===sessionId&&(s.profileHash===profileHash||s.profileHash===plainProfileHash);
    const blocks=new Set();
    for(const {spec:s,deleting} of this.entries.values())if(!deleting&&matches(s))
      blocks.add(s.sourceId+':'+s.startMs+':'+s.endMs);
    for(const {spec:s} of this.pending.values())if(matches(s))
      blocks.add(s.sourceId+':'+s.startMs+':'+s.endMs);
    return blocks;
  }
  async emptySession(sessionId) {
    this.assertAllowed(sessionId);
    await this.loadSession(sessionId);
    this.assertAllowed(sessionId);
    for(const entry of this.entries.values())if(entry.spec.sessionId===sessionId&&!entry.deleting)return false;
    return true;
  }
  async hasReady(sessionId) {
    if (!ID.test(sessionId || '') || this.closed || this.blocked.has(sessionId)) return false;
    try {
      await this.loadSession(sessionId);
      for (const entry of [...this.entries.values()].filter(entry => entry.spec.sessionId === sessionId && !entry.deleting)) {
        const lease = this.lease(entry); if (!lease) continue;
        try { if (await this.valid(entry) && !this.blocked.has(sessionId) && !this.closed) return true; } catch {}
        finally { lease.release(); }
      }
    } catch {}
    return false;
  }
  async freeSpace(expected = 0) {
    try {
      const stat = await this.statfs(this.root), available = BigInt(stat.bavail) * BigInt(stat.bsize);
      this.space = {availableBytes:Number(available),checkedAt:this.now(),requiredBytes:this.minFreeBytes+expected};
      if (available < BigInt(Math.ceil(this.minFreeBytes + expected))) throw Object.assign(error('PREP_SPACE', '缓存所在磁盘的可用空间不足，后台预处理已暂停。'),{spaceReason:'disk'});
    } catch (failure) { if (failure.code === 'PREP_SPACE') throw failure; this.space={checkedAt:this.now(),checkError:failure.code||'UNKNOWN'};throw Object.assign(error('PREP_SPACE', '暂时无法读取缓存所在磁盘的可用空间，稍后重试。'),{spaceReason:'space-check'}); }
  }
  snapshot() {
    return {path:this.root,usedBytes:[...this.entries.values()].reduce((sum,entry)=>sum+entry.bytes,0),inventoryReady:this.inventoryReady,reservedBytes:this.reserved,maxBytes:Number.isFinite(this.maxBytes)?this.maxBytes:null,minFreeBytes:this.minFreeBytes,...this.space};
  }
  async reserveSpace(bytes,keepFree=0) {
    let resolve; const previous = this.spaceQueue; this.spaceQueue = new Promise(done => { resolve = done; }); await previous;
    try {
      await plainDirectory(this.root, true); await this.loadAll();
      const used = [...this.entries.values()].reduce((sum, entry) => sum + entry.bytes, 0);
      if (used + this.reserved + bytes > this.maxBytes) await this.prune({ targetBytes: Math.max(0, this.maxBytes - this.reserved - bytes) });
      const remaining = [...this.entries.values()].reduce((sum, entry) => sum + entry.bytes, 0);
      if (remaining + this.reserved + bytes > this.maxBytes) throw Object.assign(error('PREP_SPACE', '预处理缓存已达到软件容量上限，可清理缓存或调高上限后重试。'), { capacity: true,spaceReason:'capacity' });
      await this.freeSpace(this.reserved + bytes + keepFree); this.reserved += bytes;
    } finally { resolve(); }
  }
  takePending(key) {
    const entry=this.pending.get(key);
    if(entry){this.pending.delete(key);clearTimeout(entry.timer);}
    return entry;
  }
  async disposePending(entry) {
    try{await this.discardBuild(entry.directory,entry.ownerIdentity,entry);}
    finally{this.reserved-=entry.estimate;}
  }
  async dropPending(predicate) {
    const work=[];
    for(const [key,entry] of this.pending)if(predicate(entry))work.push(this.disposePending(this.takePending(key)));
    await Promise.all(work);
  }
  async retainPending(entry) {
    let release;const prior=this.pendingQueue;this.pendingQueue=new Promise(resolve=>{release=resolve;});await prior;
    try{return await this.retainPendingLocked(entry);}finally{release();}
  }
  async retainPendingLocked(entry) {
    if(!this.pendingTtlMs||entry.bytes>this.maxPendingBytes||entry.expires<=this.now())return false;
    await this.dropPending(old=>old.expires<=this.now());
    while(this.pending.size>=2||[...this.pending.values()].reduce((sum,old)=>sum+old.bytes,entry.bytes)>this.maxPendingBytes){
      const key=this.pending.keys().next().value;if(key===undefined)return false;
      await this.disposePending(this.takePending(key));
    }
    this.assertAllowed(entry.spec.sessionId);
    if(!entry.pendingIdentity){
      await durableJson(path.join(entry.directory,'pending.json'),{format:PENDING_FORMAT,token:path.basename(entry.directory),spec:entry.spec,ownerIdentity:entry.ownerIdentity,partialIdentity:entry.partialIdentity});
      entry.pendingIdentity=fileIdentity(await checkedFile(this.root,path.join(entry.directory,'pending.json')));
    }
    this.assertAllowed(entry.spec.sessionId);
    entry.timer=setTimeout(()=>{
      if(this.pending.get(entry.key)!==entry)return;
      const task=this.disposePending(this.takePending(entry.key)).catch(()=>{}).finally(()=>this.pendingCleanup.delete(task));
      this.pendingCleanup.add(task);
    },Math.max(1,entry.expires-this.now()));entry.timer.unref?.();
    this.pending.set(entry.key,entry);return true;
  }
  async build(spec, render, { signal, rendered, estimatedBytes = 0, verifySource, commentWindows, liveStaging } = {}) {
    spec = normalized(spec); this.assertAllowed(spec.sessionId);
    if (signal?.aborted) throw cancelled();
    if ((!rendered&&typeof render !== 'function') || !Number.isFinite(estimatedBytes) || estimatedBytes < 0) throw error('PREP_SPEC', '缓存生成参数无效。');
    const hit = await this.acquire(spec); if (hit) { if (signal?.aborted) { hit.release(); throw cancelled(); } return hit; }
    const key = renderCacheKey(spec); let work = this.building.get(key);
    if (!work) {
      work = { key, spec, controller: new AbortController(), users: new Set(), settled: false, estimate: Math.ceil(estimatedBytes), render, rendered, verifySource, liveStaging:liveStaging===true&&!rendered, commentIndex:sealCommentIndex(commentWindows,key) };
      this.building.set(key, work);
      // Start after registering this caller, so cancellation has a consumer.
      work.promise = Promise.resolve().then(() => this.produce(work)).finally(() => { work.settled = true; this.notify(); });
    }
    const user = { cancelled: false }; work.users.add(user);
    const abort = () => { user.cancelled = true; if ([...work.users].every(user => user.cancelled)) work.controller.abort(); };
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    try { const entry = await work.promise; if (user.cancelled) throw cancelled(); this.assertAllowed(spec.sessionId); const lease = this.lease(entry); if (!lease) throw error('PREP_STALE', '预处理缓存已更新，请重试。'); return lease; }
    finally { signal?.removeEventListener('abort', abort); work.users.delete(user); if (work.settled && !work.users.size && this.building.get(key) === work) this.building.delete(key); this.notify(); if(user.cancelled)await this.dropPending(entry=>entry.key===key); }
  }
  async produce(work) {
    const source=work.rendered;
    const check = () => {
      this.assertAllowed(work.spec.sessionId);
      if(work.controller.signal.aborted||source&&!source.allowed())throw cancelled();
    };
    let directory, reservation = false, ownerIdentity, partialIdentity, finalIdentity, pendingIdentity, retained=false, expires;
    try {
      check();
      await this.dropPending(entry=>entry.key!==work.key&&entry.spec.sessionId===work.spec.sessionId&&entry.spec.sourceId===work.spec.sourceId&&entry.spec.startMs===work.spec.startMs&&entry.spec.endMs===work.spec.endMs);
      let candidate=!source&&this.takePending(work.key);
      if(candidate){
        let valid=false;
        try{valid=candidate.expires>this.now()&&matchIdentity(await checkedFile(this.root,candidate.file),candidate.partialIdentity)&&matchIdentity(await checkedFile(this.root,path.join(candidate.directory,'owner.json')),candidate.ownerIdentity)&&matchIdentity(await checkedFile(this.root,path.join(candidate.directory,'pending.json')),candidate.pendingIdentity);}catch{}
        if(!valid){await this.disposePending(candidate);candidate=null;}
      }
      if(candidate){
        ({directory,ownerIdentity,partialIdentity,pendingIdentity,expires}=candidate);work.estimate=candidate.estimate;reservation=true;
      }else{
      await this.reserveSpace(work.estimate,source?.reserve); reservation = true; check();
      const parent = path.join(this.root, work.spec.sessionId, work.key); await plainDirectory(parent, true);
      const token = randomUUID(); directory = path.join(parent, token); await fs.mkdir(directory);
      const owner = { format: OWNER_FORMAT, contentHash:'sha256', token, key: work.key, sessionId: work.spec.sessionId, ownerPid: process.pid };
      await durableJson(path.join(directory,'owner.json'),owner,work.liveStaging); ownerIdentity = fileIdentity(await checkedFile(this.root, path.join(directory, 'owner.json')));
      const partial = source?.file??path.join(directory, 'partial.mp4');
      if(!source)await work.render(partial, { signal: work.controller.signal });
      check();
      const stat=await checkedFile(source?.root??this.root,partial);
      if(source&&fingerprint(source.stat)!==fingerprint(stat))throw error('PREP_STALE','待保存分片已变化。');
      if(stat.nlink!==1n)throw error('PREP_INVALID','预处理视频不是独占文件。');partialIdentity=fileIdentity(stat);
      await completeMp4(partial,Number(stat.size));expires=this.now()+this.pendingTtlMs;
      }
      check();
      const inputRoot=source?.root??this.root,partial=source?.file??path.join(directory,'partial.mp4');
      const token=path.basename(directory),stat=await checkedFile(inputRoot,partial);
      if(!matchIdentity(stat,partialIdentity)||stat.nlink!==1n)throw error('PREP_STALE','预处理结果已变化。');
      if(Number(stat.size)>work.estimate){const extra=Number(stat.size)-work.estimate;await this.reserveSpace(extra);work.estimate+=extra;}
      const verified=work.verifySource?await work.verifySource():true;check();
      if(!source&&verified?.pending===true){
        const entry={key:work.key,spec:work.spec,directory,file:partial,ownerIdentity,partialIdentity,pendingIdentity,bytes:Number(stat.size),estimate:work.estimate,expires};
        try{retained=await this.retainPending(entry);}finally{pendingIdentity=entry.pendingIdentity;}
        if(retained){reservation=false;throw error('PREP_PENDING','正在等待弹幕索引，已保留绘制结果。');}
        throw error('PREP_STALE','预处理验证等待已超过限额。');
      }
      if(verified!==true)throw error('PREP_STALE','素材或弹幕已更新，已放弃过期预处理。');check();
      if (!matchIdentity(await checkedFile(inputRoot, partial), partialIdentity)) throw error('PREP_STALE', '预处理结果写入期间发生变化。');
      if(pendingIdentity){if(!matchIdentity(await checkedFile(this.root,path.join(directory,'pending.json')),pendingIdentity))throw error('PREP_STALE','等待验证记录已变化。');await fs.unlink(path.join(directory,'pending.json'));pendingIdentity=undefined;}
      await this.freeSpace(Number(stat.size)+(source?.reserve??0)); check();
      const final = path.join(directory, 'video.mp4');
      const contentSha256=await cacheBytes(inputRoot,partial,stat,check,{
        destination:final,liveStaging:work.liveStaging,created:initial=>{finalIdentity=fileIdentity(initial);}
      });
      const finalStat = await checkedFile(this.root, final); if (finalStat.nlink !== 1n || finalStat.size !== stat.size ||
        finalIdentity.dev!==String(finalStat.dev)||finalIdentity.ino!==String(finalStat.ino)) throw error('PREP_INVALID', '预处理结果保存不完整。');
      finalIdentity = fileIdentity(finalStat);
      check();
      const manifest = { format: FORMAT, contentSha256, token, key: work.key, spec: work.spec, commentIndex:work.commentIndex, bytes: Number(finalStat.size), fileIdentity: finalIdentity, created: this.now() };
      await durableJson(path.join(directory, 'manifest.json'), manifest); check();
      const record = await readJson(this.root, path.join(directory, 'manifest.json'));
      if (!matchIdentity(await checkedFile(this.root, final), finalIdentity)) throw error('PREP_STALE', '预处理结果保存时发生变化。');
      if (!source&&matchIdentity(await checkedFile(this.root, partial), partialIdentity)) await fs.unlink(partial);
      const entry = { id: pathKey(directory), directory, file: final, spec: work.spec, contentHash:"sha256",contentSha256,windows:validCommentIndex(manifest.commentIndex,work.key), key: work.key, bytes: manifest.bytes, fileIdentity: finalIdentity, manifestIdentity: record.identity, ownerIdentity, created: manifest.created, lastUsed: this.now(), leases: 0, deleting: false };
      this.revision++; this.entries.set(entry.id, entry); return entry;
    } catch (failure) {
      if (directory&&!retained) await this.discardBuild(directory, ownerIdentity, { partialIdentity, finalIdentity, pendingIdentity });
      if (work.controller.signal.aborted || this.blocked.has(work.spec.sessionId)) throw cancelled();
      if (['ENOSPC', 'EDQUOT'].includes(failure.code)) throw error('PREP_SPACE', '磁盘空间不足，后台预处理已暂停。');
      throw failure;
    } finally { if (reservation) this.reserved -= work.estimate; }
  }
  async discardBuild(directory, ownerIdentity, { partialIdentity, finalIdentity, pendingIdentity }) {
    try {
      if (!ownerIdentity || !matchIdentity(await checkedFile(this.root, path.join(directory, 'owner.json')), ownerIdentity)) return;
      const pending=await checkedFile(this.root,path.join(directory,'pending.json'),{missing:true});
      if(pending&&(!pendingIdentity||!matchIdentity(pending,pendingIdentity)))return;
      for (const [name, expected] of [['partial.mp4', partialIdentity], ['video.mp4', finalIdentity]]) {
        const file = path.join(directory, name), stat = await checkedFile(this.root, file, { missing: true });
        if (!stat) continue;
        if (stat.nlink !== 1n || (name==='video.mp4'&&!expected) || (expected && !matchIdentity(stat, expected))) return;
        await fs.unlink(file);
      }
      const manifest = path.join(directory, 'manifest.json');
      try { const value = await readJson(this.root, manifest); if (value.value.token !== path.basename(directory)) return; await fs.unlink(manifest); } catch (failure) { if (failure.code !== 'ENOENT') return; }
      if(pending)await fs.unlink(path.join(directory,'pending.json'));
      if ((await fs.readdir(directory,{withFileTypes:true})).some(item => item.name !== 'owner.json' && !isDesktopMetadata(item))) return;
      await fs.unlink(path.join(directory, 'owner.json')); await fs.rmdir(directory);
    } catch { /* Never broaden cleanup after an identity/path failure. */ }
  }
  async removeEntry(entry, { control }={}) {
    control?.check();
    if (entry.deleting || entry.leases || this.building.has(entry.key)) return { freedBytes: 0, deletedFiles: 0, preserved: [{ path: entry.directory, reason: '缓存正在使用，等待释放', retryable:true }] };
    entry.deleting = true; let freedBytes = 0, deletedFiles = 0;
    try {
      let receipt;
      try { receipt = await readJson(this.root, path.join(entry.directory, REMOVAL)); }
      catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
      const value = { format: REMOVAL_FORMAT, token: path.basename(entry.directory), spec: entry.spec, fileIdentity: entry.fileIdentity, manifestIdentity: entry.manifestIdentity, ownerIdentity: entry.ownerIdentity };
      if (receipt && JSON.stringify(receipt.value) !== JSON.stringify(value)) return { freedBytes, deletedFiles, preserved: [publicEntry(entry)] };
      const existingVideo = await checkedFile(this.root, entry.file, { missing: true });
      if (existingVideo && (existingVideo.nlink !== 1n || !matchRemovalIdentity(existingVideo, entry.fileIdentity))) return { freedBytes, deletedFiles, preserved: [publicEntry(entry)] };
      for (const [name, expected] of [['manifest.json', entry.manifestIdentity], ['owner.json', entry.ownerIdentity]]) {
        const stat = await checkedFile(this.root, path.join(entry.directory, name), { missing: !!receipt });
        if (!stat && receipt) continue;
        if (stat.nlink !== 1n || !matchRemovalIdentity(stat, expected)) return { freedBytes, deletedFiles, preserved: [publicEntry(entry)] };
        if (!recordMatches(entry, name, (await readJson(this.root, path.join(entry.directory, name))).value)) return { freedBytes, deletedFiles, preserved: [publicEntry(entry)] };
      }
      const contents = await fs.readdir(entry.directory,{withFileTypes:true});
      if (contents.some(item => !['owner.json', 'manifest.json', 'video.mp4', REMOVAL].includes(item.name) && !isDesktopMetadata(item))) return { freedBytes: 0, deletedFiles: 0, preserved: [publicEntry(entry, '缓存目录含有未知文件，已保留')] };
      if (!receipt) {
        control?.check();
        await durableJson(path.join(entry.directory, REMOVAL), value);
        control?.progress();
        receipt = await readJson(this.root, path.join(entry.directory, REMOVAL));
      }
      entry.removing = true;
      for (const [name, expected] of [['video.mp4', entry.fileIdentity], ['manifest.json', entry.manifestIdentity], ['owner.json', entry.ownerIdentity]]) {
        const file = path.join(entry.directory, name), stat = await checkedFile(this.root, file, { missing: true });
        if (!stat) continue;
        if (stat.nlink !== 1n || !matchRemovalIdentity(stat, expected)) return { freedBytes, deletedFiles, preserved: [publicEntry(entry)] };
        if (name !== 'video.mp4' && !recordMatches(entry, name, (await readJson(this.root, file)).value)) return { freedBytes, deletedFiles, preserved: [publicEntry(entry)] };
        control?.check();
        await fs.unlink(file); freedBytes += Number(stat.size); deletedFiles++;
        control?.progress();
      }
      // The short-lived receipt was created by cleanup itself and is not
      // counted as reclaimed recording bytes. Remove it last, without rm -r.
      if ((await fs.readdir(entry.directory,{withFileTypes:true})).some(item=>item.name!==REMOVAL&&!isDesktopMetadata(item))) return { freedBytes, deletedFiles, preserved: [publicEntry(entry)] };
      if (!matchRemovalIdentity(await checkedFile(this.root,path.join(entry.directory,REMOVAL)),receipt.identity)) return { freedBytes, deletedFiles, preserved: [publicEntry(entry)] };
      control?.check();
      await fs.unlink(path.join(entry.directory, REMOVAL));
      control?.progress();
      await removeEmptyDirectory(entry.directory,control);
      if(entry.verified||!entry.contentSha256||entry.fileIdentity.ctimeNs!==String(existingVideo?.ctimeNs))this.receipts?.remove(entry);
      this.revision++; this.entries.delete(entry.id);
      control?.progress();
      for (const parent of [path.dirname(entry.directory), path.dirname(path.dirname(entry.directory))]) try { await plainDirectory(parent); control?.check(); await fs.rmdir(parent); control?.progress(); } catch (failure) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(failure.code)) throw failure; }
      return { freedBytes, deletedFiles, preserved: [] };
    } catch (failure) {
      control?.check();
      if (failure.code === 'ENOENT') {
        try {
          if (await clearCacheFolders(entry.directory, [], control)) {
            control?.check();
            this.entries.delete(entry.id);
            this.revision++;
            return { freedBytes, deletedFiles, preserved: [] };
          }
        } catch (error) {
          control?.check();
          return { freedBytes, deletedFiles, preserved:[cacheFailure(entry.directory,error)] };
        }
        return { freedBytes, deletedFiles, preserved:[publicEntry(entry,'缓存缺少归属记录，已保留')] };
      }
      return { freedBytes, deletedFiles, preserved:[cacheFailure(entry.directory,failure)] };
    }
    finally { entry.deleting = false; }
  }
  async prune({ keepKeys, sessionId, targetBytes = this.maxBytes, control, removingSession = false } = {}) {
    control?.check();
    if (sessionId) await this.loadSession(sessionId, true, removingSession); else await this.loadAll();
    const keep = keepKeys && new Set(keepKeys), result = { freedBytes: 0, deletedFiles: 0, preserved: [] };
    let used = [...this.entries.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    for (const entry of [...this.entries.values()].sort((a, b) => a.lastUsed - b.lastUsed)) {
      control?.check();
      if (sessionId && entry.spec.sessionId !== sessionId || keep?.has(entry.key) || (!keep && used <= targetBytes)) continue;
      const removed = await this.removeEntry(entry,{control}); control?.progress(); result.freedBytes += removed.freedBytes; result.deletedFiles += removed.deletedFiles; result.preserved.push(...removed.preserved);
      if (!this.entries.has(entry.id)) used -= entry.bytes;
    }
    return result;
  }
  async retainedSessionLocation(id, { control }={}) {
    if (!ID.test(id || '')) throw error('PREP_SPEC','素材编号无效。');
    const directory = path.join(this.root,id);
    try {
      if (await clearCacheFolders(directory,[KEY,UUID],control,true)) return null;
      return {path:directory,reason:'当前缓存缺少与旧清理任务对应的登记，已保留。'};
    } catch (failure) {
      control?.check();
      return failure.code === 'ENOENT' ? null : cacheFailure(directory,failure);
    }
  }
  async removeSession(id, { control }={}) {
    if(control)await control.wait(this.cancelSession(id));else await this.cancelSession(id);
    let result;
    try { result = await this.prune({ sessionId: id, keepKeys: [], control, removingSession:true }); }
    catch (failure) { control?.check(); return { freedBytes: 0, deletedFiles: 0, preserved: [cacheFailure(path.join(this.root, id),failure)] }; }
    const sessionRoot = path.join(this.root, id);
    try {
      if (!await clearCacheFolders(sessionRoot, [KEY,UUID], control)) {
        result.preserved.push({ path: sessionRoot, reason: '缓存目录仍含未知、未完成或被替换的文件，已保留' });
      }
    }
    catch (failure) { control?.check(); if (failure.code !== 'ENOENT') result.preserved.push(cacheFailure(sessionRoot,failure)); }
    return result;
  }
  async close() { this.closed = true; const ids = new Set([...this.building.values(),...this.pending.values()].map(work => work.spec.sessionId)); for (const entry of this.entries.values()) if (entry.leases) ids.add(entry.spec.sessionId); await Promise.all([...ids].map(id => this.cancelSession(id))); await Promise.all([...this.pendingCleanup]); }
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkedFile, inside, pathKey } from './storage-files.js';
import { assertDeletable, deletionProtections, savedDataRoot } from './deletion.js';
import { readCleanupVolume } from './cleanup-volume.js';
import { recordRetainedLocations } from './storage-cleanup.js';
import { invalidCleanupReceipt, parseRetainedPaths } from './retained-files.js';
import { sealedInventory, unownedRecorderNote, verifySavedMaterialInventory } from './material-file-ownership.js';
import { recordingLogMatches } from './recording-file-receipts.js';
import { matchesRecordingContent } from './recording-content.js';

const same = (a,b) => pathKey(a) === pathKey(b);
const integer = value => typeof value === 'string' && /^-?\d+$/.test(value);
const ordinary = file => typeof file === 'string' && path.isAbsolute(file) && !/[\x00-\x1f]/.test(file);
const rootStat = root => checkedFile(path.dirname(root), root, {directory:true, missing:true});
const fields = ['dev','ino','size','mtimeNs'];

function managedEntry(root, entry) {
  if (!ordinary(root) || !ordinary(entry?.root) || !ordinary(entry.file) || !inside(entry.root,entry.file)) return false;
  const parts = path.relative(pathKey(root),pathKey(entry.root)).split(path.sep);
  return parts.length === 1 && ['originals','archives'].includes(parts[0]) ||
    parts.length === 2 && parts[0] === 'chunks' && !!parts[1] && parts[1] !== '..';
}

function usableIdentity(entry) {
  return fields.every(field => integer(entry[field])) && BigInt(entry.ino) > 0n &&
    (integer(entry.birthtimeNs) || integer(entry.ctimeNs));
}
function matches(stat, entry, device = entry.dev) {
  return String(stat.dev) === device && ['ino','size','mtimeNs','birthtimeNs','ctimeNs'].every(name =>
    entry[name] === undefined || String(stat[name]) === entry[name]);
}

// A missing directory on a mounted original device is distinguishable from
// an empty mount point on the host filesystem. Never rebase paths onto it.
async function mountedDevice(file,stat,expected,volume,state) {
  const device=String(stat.dev);
  if (device===expected && !volume) return true;
  if (!volume) return false;
  const key=device;
  if (!state.volumes.has(key)) state.volumes.set(key,await state.readVolume(file,{signal:state.signal}));
  const observed=state.volumes.get(key);
  if (!observed && device===expected) throw Object.assign(new Error('暂时无法核对卷标识'),{code:'CLEANUP_VOLUME_UNKNOWN'});
  return observed===volume;
}
async function location(directory,device,inode,volume,state) {
  const cacheKey=JSON.stringify([directory,device,inode,volume]);
  if (state.offline.has(cacheKey)) return 'offline';
  let parent=directory;
  for (;;) {
    const isRoot=path.dirname(parent)===parent;
    let stat;
    try { stat=isRoot ? await fs.lstat(parent,{bigint:true}) : await rootStat(parent); }
    catch (error) {
      // A disconnected Windows drive can have no accessible filesystem root.
      if (isRoot && error.code==='ENOENT' || ['ENODEV','ENXIO','ENOMEDIUM'].includes(error.code)) {
        state.offline.add(cacheKey); return 'offline';
      }
      throw error;
    }
    if (stat) {
      if (!stat.isDirectory()) return 'replaced';
      if (!await mountedDevice(parent,stat,device,volume,state)) {
        state.offline.add(cacheKey);
        return 'offline';
      }
      if (parent!==directory) return 'missing';
      return inode && String(stat.ino)!==inode ? 'replaced' : String(stat.dev);
    }
    parent=path.dirname(parent);
  }
}

function result() {
  return {deletedFiles:0,freedBytes:0,missingFiles:0,protectedFiles:0,retained:[],waiting:[],deferred:[]};
}
const note = (file,reason) => ({path:file,reason});
const unavailableReasons = {
  busy:'文件或素材库正在使用，等待重试',
  readonly:'原盘只读，等待恢复可写',
  unverified:'暂时无法核对原盘身份，等待重试',
  unavailable:'磁盘或文件暂不可用，等待重试',
};
function waitReason(error) {
  const code=error.code, sqlite=error.errcode & 255;
  if (code==='EROFS' || sqlite===8) return 'readonly';
  if (code==='CLEANUP_VOLUME_UNKNOWN') return 'unverified';
  if (code==='EBUSY' || code==='ETXTBSY' || sqlite===5 || sqlite===6) return 'busy';
  if (['EAGAIN','EPERM','EACCES','EIO','ENOENT','ESTALE','ETIMEDOUT','ENOTCONN'].includes(code) ||
      [10,13,14].includes(sqlite)) return 'unavailable';
  return null;
}
const sqlView = db => ({
  all:(sql,...params)=>db.prepare(sql).all(...params),
  get:(sql,...params)=>db.prepare(sql).get(...params),
});
const originalTicket = (row, ticket) => row?.deleted_at && row.purge_started_at === ticket.confirmed &&
  !!ticket.confirmed && !row.purged_at && row.status === 'finished';
const isDiagnosticLog=(root,file)=>inside(path.join(root,'originals'),file) && /\.txt$/i.test(file);
function sealedLogs(owner,session,root) {
  return new Map(sealedInventory(owner,session,root).filter(file=>file.recordingLogToken).map(file=>[pathKey(file.file),file]));
}

// One read-only connection per old library per pass. An independently used or
// restored library must still confirm this very deletion. Its later exports
// and shared originals take precedence over a copied task in the active DB.
async function oldOwner(root, ticket, cache) {
  // A running native backend holds an exclusive transaction on this file.
  // While reading its library hold a shared lock so it cannot start mid-pass.
  const lease=path.join(root,'desktop-service.lock.sqlite');
  if (!cache.lease && await checkedFile(root,lease,{missing:true})) {
    const guard=new DatabaseSync(lease,{readOnly:true});
    try {
      guard.exec('PRAGMA busy_timeout=0; BEGIN');
      guard.prepare('SELECT owner FROM lease LIMIT 1').get();
      cache.lease=guard;
    } catch (error) { guard.close(); throw error; }
  }
  const file = path.join(root,'editor.sqlite');
  const stat = await checkedFile(root,file,{missing:true});
  if (!stat || stat.nlink !== 1n || ticket.databaseInode && String(stat.ino)!==ticket.databaseInode) return null;
  const identity = [stat.dev,stat.ino,stat.birthtimeNs].join('/');
  if (!cache.db) {
    cache.db = new DatabaseSync(file,{readOnly:true});
    cache.db.exec('PRAGMA trusted_schema=OFF');
    cache.dbIdentity = identity;
    cache.view = sqlView(cache.db);
  }
  if (cache.dbIdentity !== identity) return null;
  const owner = cache.view;
  const version = owner.get('PRAGMA data_version').data_version;
  if (version !== cache.version || !cache.manifest) {
    cache.version=version; cache.refs={}; cache.manifest=null; cache.logs=null;
    const row=owner.get('SELECT id,archive,deleted_at,purged_at,purge_started_at,status,purge_plan FROM sessions WHERE id=?',ticket.session);
    if (!originalTicket(row,ticket)) return null;
    try { assertDeletable(owner,ticket.session); }
    catch (error) { if (error.code || Number.isInteger(error.errcode)) throw error; return null; }
    const plan=row.purge_plan && row.purge_plan!=='new' ? JSON.parse(row.purge_plan) : null;
    // The library can be copied after confirmation but before its first
    // inventory. Only its own sealed producer receipts can fill that gap.
    const files=!plan || plan.pending===true ? sealedInventory(owner,row,root)
      : verifySavedMaterialInventory(owner,row,root,plan.files??[]).verified;
    cache.manifest=new Map(files.map(entry=>[entry.file,entry]));
    cache.session=row;
  }
  const registered=cache.manifest.get(ticket.entry.file);
  if (!registered || registered.root!==ticket.entry.root || !matches(registered,ticket.entry)) return null;
  if (isDiagnosticLog(root,ticket.entry.file)) {
    if (registered.recordingLogToken!==ticket.entry.recordingLogToken) return null;
    cache.logs??=sealedLogs(owner,cache.session,root);
    if (unownedRecorderNote(root,ticket.entry,cache.logs)) return null;
  }
  return owner;
}

async function processFile(store,ticket,state,out,control) {
  const {root, entry} = ticket, file = entry.file;
  let retainedDisk;
  const firstRetained=out.retained.length;
  const retain = reason => out.retained.push(note(file,reason));
  const disk = () => location(root,ticket.device,ticket.inode,ticket.volume,state);
  try {
    control?.check();
    const where = await disk();
    if (where === 'offline') {
      // An old device number for today's own data path is not evidence of a
      // disconnected external volume. Do not create an unresolvable ticket.
      if (same(root,store.root) && !ticket.volume && entry.dev===ticket.device) {
        if (await checkedFile(root,file,{missing:true})) retain('原盘身份无法核实，已保留当前目录的同名文件');
        else out.missingFiles++;
      } else out.deferred.push(ticket);
      return;
    }
    if (where === 'replaced') {
      if (await checkedFile(root,file,{missing:true})) retain('原目录已被替换，已保留同名文件');
      else out.missingFiles++;
      return;
    }
    if (where === 'missing') {
      if (entry.dev!==ticket.device) out.deferred.push(ticket);
      else out.missingFiles++;
      return;
    }
    // Originals and chunks can be separate mounts below an otherwise healthy data root.
    const submount=entry.dev!==ticket.device;
    const mediaDisk=()=>submount ? location(path.dirname(file),entry.dev,null,entry.volume,state) : disk();
    const mediaDevice=submount ? await mediaDisk() : where;
    if (mediaDevice==='offline') { out.deferred.push(ticket); return; }
    const stat = await checkedFile(root,file,{missing:true});
    if (!stat) {
      if (await mediaDisk() === 'offline' || await disk() === 'offline') out.deferred.push(ticket);
      else out.missingFiles++;
      return;
    }
    if (String(stat.dev)===mediaDevice) retainedDisk={device:mediaDevice,volume:submount ? entry.volume : ticket.volume};
    // Older inventories inferred a recorder log from the FLV stem. That
    // inventory could equally contain a user's pre-existing notes.
    const log=isDiagnosticLog(root,file);
    if (log && (!/^[0-9a-f]{32}$/.test(entry.recordingLogToken??'') || !integer(entry.ctimeNs))) {
      retain('同名文本缺少录制程序创建凭据，已保留'); return;
    }
    const observed=matches(stat,entry,mediaDevice) ? entry
      : await matchesRecordingContent(entry,stat,control) ? {...entry,ctimeNs:String(stat.ctimeNs)} : null;
    if (!observed || stat.nlink !== 1n) { retain('文件已变化或仍有其他硬链接，已保留'); return; }
    const local = same(root,store.root);
    if (local && (!ticket.local || store.cleanupDatabase[1]!==ticket.databaseInode)) { retain('当前数据目录中的同名文件已保留'); return; }
    if (!local && (inside(store.root,file) || same(store.root,file))) { retain('当前素材库中的文件已保留'); return; }
    const remote = !local && await oldOwner(root,ticket,state.old);
    const oldVersion=state.old.version;
    const localSession=local && store.get('SELECT id,archive,deleted_at,purged_at,purge_started_at,status FROM sessions WHERE id=?',ticket.session);
    if (localSession && !originalTicket(localSession,ticket)) { retain('当前素材的删除确认已变化，已保留'); return; }
    if (!local && !remote) { retain('原目录无法确认属于这条素材清理任务，已保留'); return; }
    if (local && entry.ownershipVerified!==true && !inside(path.join(root,'originals'),file) &&
        (!localSession || !verifySavedMaterialInventory(store,localSession,root,[entry]).verified.length)) {
      retain('缺少可核对的文件凭据，已保留。');return;
    }
    if (log && localSession && unownedRecorderNote(root,entry,sealedLogs(store,localSession,root))) {
      retain('缺少原录制日志的创建凭据，已保留'); return;
    }
    const activeVersion=store.get('PRAGMA data_version').data_version;
    if (state.activeVersion!==activeVersion) { state.activeVersion=activeVersion; state.active={}; }
    const active = await deletionProtections(store,localSession ? ticket.session : '',state.active);
    const previous = remote && await deletionProtections(remote,ticket.session,state.old.refs);
    if (active.has(pathKey(file)) || previous && previous.has(pathKey(file))) {
      out.protectedFiles++; retain(active.get(pathKey(file)) || previous.get(pathKey(file))); return;
    }
    if (remote && remote.get('SELECT 1 FROM cleanup_completed WHERE session=? AND path=?',ticket.session,file)) {
      retain('已清理路径出现同名文件，已保留'); return;
    }
    if (remote && !await oldOwner(root,ticket,state.old)) {
      retain('原素材库的清理确认已变化，已保留'); return;
    }
    if (log && !await recordingLogMatches(file,stat,entry.recordingLogToken)) {
      retain('文本与录制器独占创建的诊断日志不符，已保留'); return;
    }
    const latest = await checkedFile(root,file,{missing:true});
    if (!latest || !matches(latest,observed,mediaDevice) || latest.nlink !== 1n || await disk() !== where) {
      out.waiting.push(note(file,'核对期间文件或磁盘发生变化，等待重试')); return;
    }
    if (store.get('PRAGMA data_version').data_version!==activeVersion ||
        store.get('SELECT total_changes() AS n').n !== state.active.revision ||
        remote && remote.get('PRAGMA data_version').data_version !== oldVersion) {
      out.waiting.push(note(file,'素材库引用发生变化，等待重试')); return;
    }
    control?.check();
    if (state.shouldStop?.()) { out.waiting.push(note(file,'当前有活动任务，等待空闲后重试')); return; }
    if (state.beginUnlink && !state.beginUnlink()) { out.waiting.push(note(file,unavailableReasons.busy)); return; }
    await fs.unlink(file);
    out.deletedFiles++; out.freedBytes+=Number(latest.size);
  } catch (error) {
    control?.check();
    if (['ENODEV','ENXIO','ENOMEDIUM'].includes(error.code)) { out.deferred.push(ticket); return; }
    const kind=waitReason(error);
    if (kind==='readonly') out.deferred.push({...ticket,waitReason:kind});
    else if (kind) out.waiting.push({...note(file,unavailableReasons[kind]),kind});
    else retain('无法安全核对原位置，已保留');
  } finally {
    if (retainedDisk && out.retained.length>firstRetained) {
      const pos=out.retained.length-1;
      const [withLocation]=await recordRetainedLocations(root,[out.retained[pos]],
        {...retainedDisk,volumes:state.volumes,readVolume:state.readVolume});
      out.retained[pos]=withLocation;
    }
  }
}

export async function inspectRelocatedFiles(store,session,plan,{control,readVolume=store.readCleanupVolume??readCleanupVolume}={}) {
  const out=result(), root=savedDataRoot(plan), state={active:{},old:{},offline:new Set(),volumes:new Map(),readVolume,signal:control?.signal};
  const completed=new Set(store.all('SELECT path FROM cleanup_completed WHERE session=?',session.id).map(row=>pathKey(row.path)));
  try {
    for (const raw of plan.files ?? []) {
      control?.progress();
      const entry=Object.fromEntries(Object.entries(raw??{}).map(([key,value])=>[key,typeof value==='bigint'?String(value):value]));
      if (!managedEntry(root,entry) || !usableIdentity(entry)) {
        out.retained.push(note(entry?.file || root || '原位置未记录','缺少受管文件身份，已保留')); continue;
      }
      if (completed.has(pathKey(entry.file))) {
        try {
          if (await checkedFile(root,entry.file,{missing:true})) out.retained.push(note(entry.file,'已清理路径出现同名文件，已保留'));
        } catch { out.retained.push(note(entry.file,'已清理路径暂不可核对，已保留')); }
        continue;
      }
      const ids=plan.storageIdentity??[entry.dev,null];
      const [device,inode]=Array.isArray(ids) && ids.length===2 ? ids : [];
      if (!integer(device) || (inode!=null && (!integer(inode)||BigInt(inode)<=0n))) {
        out.retained.push(note(entry.file,'原磁盘身份与文件记录不符，已保留')); continue;
      }
      const local=same(root,store.root) && inode===store.cleanupStorage[1] &&
        (device===store.cleanupStorage[0] || !!plan.storageVolume) &&
        (!plan.storageDatabase || plan.storageDatabase[1]===store.cleanupDatabase[1]);
      const before=out.deletedFiles+out.missingFiles;
      await processFile(store,{session:session.id,confirmed:session.purge_started_at,root,device,inode,title:session.title,created:session.created,
        volume:plan.storageVolume,local,databaseInode:plan.storageDatabase?.[1] ?? (local?store.cleanupDatabase[1]:null),entry},state,out,control);
      if (out.deletedFiles+out.missingFiles>before) {
        const revision=store.get('SELECT total_changes() AS n').n;
        const write=store.run('INSERT OR IGNORE INTO cleanup_completed VALUES(?,?)',session.id,entry.file);
        if (state.active.revision===revision) state.active.revision+=Number(write.changes);
      }
    }
  } finally { state.old.db?.close(); state.old.lease?.close(); }
  return out;
}

export function ensureDeferredCleanupSchema(store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS deferred_cleanup(session TEXT NOT NULL,path TEXT NOT NULL,receipt TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'offline',PRIMARY KEY(session,path))`);
  if (!store.all('PRAGMA table_info(deferred_cleanup)').some(column=>column.name==='reason')) {
    store.db.exec("ALTER TABLE deferred_cleanup ADD COLUMN reason TEXT NOT NULL DEFAULT 'offline'");
  }
}

function changed(store) { store.deferredCleanupVersion=(store.deferredCleanupVersion??0)+1; }
export function saveDeferredCleanup(store,id,tickets) {
  if (!tickets?.length) return;
  for (const {waitReason:reason='offline',...ticket} of tickets) {
    store.run('INSERT OR REPLACE INTO deferred_cleanup(session,path,receipt,reason) VALUES(?,?,?,?)',
      id,ticket.entry.file,JSON.stringify(ticket),reason);
  }
  changed(store);
}

// Cancellation removes the authority to start any further unlinks. If the OS
// already received one, let that file and its accounting settle first.
const cleanupIO=new WeakMap();
function cleanupOperations(store) {
  if (!cleanupIO.has(store)) cleanupIO.set(store,{active:new Map(),stopping:new Map()});
  return cleanupIO.get(store);
}
export async function cancelDeferredCleanup(store,id) {
  const {active,stopping}=cleanupOperations(store);
  if (stopping.has(id)) { await stopping.get(id); return 0; }
  const stop=Promise.withResolvers();
  stopping.set(id,stop.promise);
  try {
    if (active.has(id)) await active.get(id);
    const count=Number(store.run('DELETE FROM deferred_cleanup WHERE session=?',id).changes);
    if (count) changed(store);
    return count;
  } finally { stopping.delete(id); stop.resolve(); }
}
function setReason(store,row,reason) {
  if (row.reason===reason) return;
  if (store.run('UPDATE deferred_cleanup SET reason=? WHERE session=? AND path=? AND receipt=?',
    reason,row.session,row.path,row.receipt).changes) changed(store);
}

// A library copied after a long recording can retain thousands of chunk
// receipts. Page by primary key; close each old library before the next group.
function* pendingReceipts(store) {
  const select="SELECT session,path,receipt,reason FROM deferred_cleanup WHERE reason<>'invalid'";
  const order=' ORDER BY session,path LIMIT 128';
  let rows=store.all(select+order);
  while (rows.length) {
    yield* rows;
    if (rows.length<128) return;
    const last=rows.at(-1);
    rows=store.all(select+' AND (session,path)>(?,?)'+order,last.session,last.path);
  }
}

export async function retryDeferredCleanup(store,{shouldStop=()=>false,readVolume=store.readCleanupVolume??readCleanupVolume}={}) {
  const out=result();
  const {active,stopping}=cleanupOperations(store);
  const offline=new Set(), volumes=new Map();
  let state, checkedSession, blocked;
  try {
    for (const row of pendingReceipts(store)) {
      if (shouldStop()) break;
      // Tickets are ordered by session. Don't repeatedly parse a long retained
      // file list for every single chunk of the same recording.
      if (checkedSession!==row.session) {
        checkedSession=row.session;
        blocked=invalidCleanupReceipt(store,row.session);
      }
      if (blocked) continue;
      let ticket;
      try { ticket=JSON.parse(row.receipt); } catch { /* Keep a malformed receipt available for dismissal. */ }
      if (!ticket || ticket.session!==row.session || ticket.entry?.file!==row.path || !managedEntry(ticket.root,ticket.entry) ||
          !usableIdentity(ticket.entry) || !integer(ticket.device) || typeof ticket.confirmed!=='string' || !ticket.confirmed ||
          (ticket.inode!=null && !integer(ticket.inode)) || typeof ticket.local!=='boolean' ||
          (ticket.local && !integer(ticket.databaseInode))) {
        setReason(store,row,'invalid'); continue;
      }
      if (!state || state.session!==ticket.session || state.root!==ticket.root) {
        state?.old.db?.close(); state?.old.lease?.close();
        state={session:ticket.session,root:ticket.root,active:{},old:{},offline,volumes,readVolume,shouldStop};
      }
      const item=result();
      let release;
      state.beginUnlink=()=>{
        if (active.has(row.session) || stopping.has(row.session) ||
            !store.get('SELECT 1 FROM deferred_cleanup WHERE session=? AND path=? AND receipt=?',row.session,row.path,row.receipt)) return false;
        active.set(row.session,new Promise(resolve=>{release=resolve;}));
        return true;
      };
      try {
        await processFile(store,ticket,state,item);
        if (item.waiting.length || item.deferred.length) {
          setReason(store,row,item.deferred[0]?.waitReason || (item.deferred.length?'offline':item.waiting[0]?.kind || 'busy'));
          continue;
        }
        const removed=store.transaction(()=>{
          const prev=item.retained.length && store.get('SELECT title,paths FROM cleanup_retained WHERE session=?',ticket.session);
          const entries=prev ? parseRetainedPaths(prev.paths) : [];
          if (!entries) return false;
          const deleted=store.run('DELETE FROM deferred_cleanup WHERE session=? AND path=? AND receipt=?',row.session,row.path,row.receipt);
          if (!deleted.changes) return false;
          if (item.retained.length) {
            const paths=new Map(entries.map(p=>[p.path,p]));
            for(const retained of item.retained) paths.set(retained.path,retained);
            store.run('INSERT OR REPLACE INTO cleanup_retained VALUES(?,?,?)',ticket.session,prev?.title||ticket.title||'已删除素材',JSON.stringify([...paths.values()]));
          }
          return true;
        });
        if (removed) {
          changed(store);
          out.deletedFiles+=item.deletedFiles; out.freedBytes+=item.freedBytes; out.missingFiles+=item.missingFiles;
          out.retained.push(...item.retained); out.protectedFiles+=item.protectedFiles;
        }
      } finally {
        if (release) { active.delete(row.session); release(); }
      }
    }
  } finally { state?.old.db?.close(); state?.old.lease?.close(); }
  return out;
}

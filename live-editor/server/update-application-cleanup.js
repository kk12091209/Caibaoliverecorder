import fs from 'node:fs/promises';
import path from 'node:path';
import { fingerprint } from './storage-files.js';
import { checkedDownloadFile as checkedFile, directoryIdentity } from './update-download-cache.js';
import { deltaName, MAC, WIN } from './update-delta.js';
import { UPDATE_VERSION_PATTERN } from './update-helper.js';

const prefix = 'update-apply-files:';
const ticketPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validPid = pid => Number.isInteger(pid) && pid > 0 && pid <= 2147483647;
const terminal = result => result?.status === 'done' || result?.status === 'error';
const transient = new Set(['EBUSY','EPERM','EACCES','EMFILE','ENFILE','EIO']);
function running(pid) {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
function packageName(record) {
  if (!UPDATE_VERSION_PATTERN.test(record.version)) return null;
  if (record.deltaFrom && ['darwin','win32'].includes(record.platform))
    return deltaName(record.platform==='darwin'?MAC:WIN,record.deltaFrom,record.candidateKey);
  if (record.platform === 'darwin') return `Caibo-${record.version}-macos-arm64.dmg`;
  if (record.platform === 'win32') return `BiliLiveEditor-${record.version}-win-x64-setup.exe`;
  return null;
}
const nodeName = record => record.platform === 'win32' ? 'node.exe' : 'node';

// One row per attempt. A retry may replace the current ticket while the old
// helper is still exiting; its file identities must survive that change.
export function saveApplication(store, record) {
  store.setting(prefix + record.ticket, record);
}
export async function beginApplication(store, root, ticket, version, platform, candidateKey) {
  const directory = path.join(root,'apply-' + ticket);
  const record = {ticket, version, platform, candidateKey, phase:'preparing', ownerPid:process.pid, files:{},
    rootIdentity:directoryIdentity(await checkedFile(path.dirname(root),root,{directory:true})),
    directoryIdentity:directoryIdentity(await checkedFile(root,directory,{directory:true}))};
  saveApplication(store, record);
  return record;
}
export async function recordApplicationFile(store, record, directory, name) {
  const stat = await checkedFile(directory,path.join(directory,name));
  if (stat.nlink !== 1n) throw new Error('更新暂存文件已被替换。');
  record.files[name] = fingerprint(stat);
  saveApplication(store, record);
}

async function readReport(directory, name = 'status.json') {
  const file = path.join(directory,name);
  const before = await checkedFile(directory,file,{missing:true});
  if (!before || before.nlink !== 1n || before.size > 16_384n) return null;
  const handle = await fs.open(file,'r');
  try {
    if (fingerprint(await handle.stat({bigint:true})) !== fingerprint(before)) return null;
    try { return {data:JSON.parse(await handle.readFile('utf8')),identity:fingerprint(before)}; }
    catch (error) { if (error instanceof SyntaxError) return null; throw error; }
  } finally { await handle.close(); }
}

async function originalDirectory(root, directory, record) {
  const base = await checkedFile(path.dirname(root),root,{directory:true,missing:true});
  if (!base || directoryIdentity(base) !== record.rootIdentity) return false;
  const stat = await checkedFile(root,directory,{directory:true,missing:true});
  return !!stat && directoryIdentity(stat) === record.directoryIdentity && base.dev === stat.dev;
}
export async function cancelApplication(root,record) {
  if (!record) return;
  const directory=path.join(root,'apply-'+record.ticket);
  if (await originalDirectory(root,directory,record))
    await fs.writeFile(path.join(directory,'cancel'),'cancelled',{flag:'wx'});
}
function busy(updates) {
  const activity = updates.activity();
  return updates.applying || (activity.updateBusy ?? activity.requiresExitConfirmation);
}

async function removeCopies(updates, directory, record, successful, statusIdentity) {
  if (updates.closed || busy(updates)) return 'deferred';
  if (!await originalDirectory(updates.root,directory,record)) return 'preserved';
  // A mount left by the helper, a redirected mount point or a foreign
  // directory must never be walked or removed. The helper removes its own
  // empty mount point after a verified detach.
  if (await checkedFile(directory,path.join(directory,'mount'),{directory:true,missing:true})) return 'preserved';
  const names = [nodeName(record), packageName(record)];
  if (record.deltaFrom) names.push('delta.mjs');
  if (successful) names.push('helper.mjs','request.json');
  for (const name of names) {
    const identity = record.files[name];
    if (!identity) continue;
    if (updates.closed || busy(updates)) return 'deferred';
    if (!await originalDirectory(updates.root,directory,record)) return 'preserved';
    const file = path.join(directory,name);
    const stat = await fs.lstat(file,{bigint:true}).catch(error=>{if(error.code!=='ENOENT')throw error;});
    if (stat?.isFile() && stat.nlink === 1n && fingerprint(stat) === identity &&
        await originalDirectory(updates.root,directory,record)) await fs.unlink(file);
  }
  // Successful metadata may be retired only after every removable copy has
  // been checked. Leave diagnostics on failure and never recurse into extras.
  if (updates.closed || busy(updates)) return 'deferred';
  if (successful && statusIdentity && await originalDirectory(updates.root,directory,record)) {
    const status = path.join(directory,'status.json'), stat = await checkedFile(directory,status,{missing:true});
    if (stat?.nlink === 1n && fingerprint(stat) === statusIdentity) await fs.unlink(status);
    if (await originalDirectory(updates.root,directory,record)) {
      try { await fs.rmdir(directory); }
      catch (error) { if (!['ENOTEMPTY','EEXIST','ENOENT'].includes(error.code)) throw error; }
    }
  }
  return 'finished';
}

function clearCurrent(store, ticket, candidateKey) {
  if (store.setting('update-application')?.ticket !== ticket) return;
  store.setting('update-application',null);
  if (candidateKey && store.setting('update-auto-install') === candidateKey) store.setting('update-auto-install',null);
}

async function recoverRecord(updates, record) {
  const {store,root} = updates, {ticket} = record;
  const directory = path.join(root,'apply-' + ticket);
  if (!packageName(record) || !record.files || !validPid(record.ownerPid) ||
      !['preparing','launching','running','abandoned'].includes(record.phase) ||
      (record.phase === 'running' && !validPid(record.helperPid)) ||
      (record.phase === 'abandoned' && record.helperPid)) return;
  const base = await checkedFile(path.dirname(root),root,{directory:true,missing:true});
  if (!base || directoryIdentity(base) !== record.rootIdentity) return;
  const target = await fs.lstat(directory,{bigint:true}).catch(error=>{if(error.code!=='ENOENT')throw error;});
  if (!target?.isDirectory() || target.isSymbolicLink() || target.dev !== base.dev || directoryIdentity(target) !== record.directoryIdentity) {
    if (running(record.helperPid) || ['preparing','launching'].includes(record.phase) && running(record.ownerPid)) return 'active';
    clearCurrent(store,ticket,record.candidateKey);
    return;
  }
  const notLaunched = record.phase === 'abandoned' || record.phase === 'preparing' && !running(record.ownerPid);
  let result;
  if (!notLaunched) {
    if (running(record.helperPid) || record.phase === 'preparing') return 'active';
    try { result = await readReport(directory); }
    catch (error) { if(transient.has(error.code))throw error; }
    if (!terminal(result?.data) || result.data.cleanupTicket !== ticket || !validPid(result.data.helperPid) ||
        record.helperPid && result.data.helperPid !== record.helperPid) {
      // A crashed installer child or an unregistered spawn cannot be assumed
      // dead. Retain all files. Recheck the disk on a subsequent launch.
      if (record.phase === 'launching' && running(record.ownerPid)) return 'active';
      // Without the saved PID the parent could not send its launch permit.
      // If a registered helper died during installation preserve its copies
      // in case its installer child still needs them.
      clearCurrent(store,ticket,record.candidateKey);
      return;
    }
    if (running(result.data.helperPid)) return 'active';
    if (result.data.status === 'error' && record.deltaFrom && /^[a-f0-9]{64}$/.test(record.deltaHash) && store.setting('update-application')?.ticket === ticket)
      store.setting('update-delta-skip',record.deltaHash);
    if (result.data.status === 'error' && store.setting('update-application')?.ticket === ticket)
      updates.error='自动更新未完成：' + String(result.data.error ?? '').slice(0,400);
    clearCurrent(store,ticket,record.candidateKey);
    if (result.data.cleanupReady !== true) return;
  } else clearCurrent(store,ticket,record.candidateKey);
  const outcome = await removeCopies(updates,directory,record,result?.data.status === 'done',result?.identity);
  if (outcome === 'finished') store.run('DELETE FROM settings WHERE key=?',prefix + ticket);
  return outcome;
}

export async function recoverApplications(updates) {
  const {store} = updates;
  let retry = false, active = false, deferred = false;
  const nextCheck=()=>active?'active':deferred?'deferred':retry;
  for (const {key} of store.all("SELECT key FROM settings WHERE key GLOB 'update-apply-files:*'")) {
    const ticket = key.slice(prefix.length), record = store.setting(key);
    if (!ticketPattern.test(ticket) || record?.ticket !== ticket) continue;
    try {
      const state = await recoverRecord(updates,record);
      active ||= state === 'active';
      deferred ||= state === 'deferred';
    } catch (error) { retry ||= transient.has(error.code); }
  }
  const current = store.setting('update-application');
  if (ticketPattern.test(current?.ticket) && !store.setting(prefix + current.ticket)) {
    // Legacy builds recorded just a ticket. A terminal status can close that
    // update, but supplies no identities for deleting the directory contents.
    try {
      const directory = path.join(updates.root,'apply-' + current.ticket);
      if (!await checkedFile(path.dirname(updates.root),updates.root,{directory:true,missing:true})) return nextCheck();
      const entry = await fs.lstat(directory).catch(error=>{if(error.code!=='ENOENT')throw error;});
      if (!entry) { clearCurrent(store,current.ticket);return nextCheck(); }
      if(!entry.isDirectory()||entry.isSymbolicLink())return nextCheck();
      const result = (await readReport(directory))?.data;
      if (terminal(result) && validPid(result.helperPid) && !running(result.helperPid)) {
        if (result.status === 'error') updates.error='自动更新未完成：' + String(result.error ?? '').slice(0,400);
        clearCurrent(store,current.ticket);
      } else if (running(result?.helperPid)) active=true;
      else if (validPid(result?.helperPid)) clearCurrent(store,current.ticket);
      else {
        // There may be a short gap between saving the legacy ticket and the
        // helper's first status. When its originating backend is verifiably
        // gone, bound this wait without guessing which files belong to it.
        const request = (await readReport(directory,'request.json'))?.data;
        if ((updates.applicationPolls??0)>=39 && validPid(request?.backendPid) && !running(request.backendPid))
          clearCurrent(store,current.ticket);
        else retry=true;
      }
    } catch (error) { retry ||= transient.has(error.code); }
  }
  return nextCheck();
}

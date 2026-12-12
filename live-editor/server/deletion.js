import { pathKey as key, inside, isDesktopMetadata } from './storage-files.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { archiveFile, exportedJobFile } from './output-names.js';
import { deletionWork } from './deletion-work.js';
import { matchesRecordingContent } from './recording-content.js';
import { recordingLogMatches } from './recording-file-receipts.js';
import { assertCleanupReceipts } from './retained-files.js';

function absolute(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || /[\x00-\x1f]/.test(file)) throw new Error('素材文件路径无效，未执行删除。');
  return path.resolve(file);
}

// Check every ancestor, including the data directory itself. Windows junctions
// are reported by lstat as symbolic links; realpath also rejects redirection.
async function checked(root, file, directory = false) {
  file = absolute(file);
  if (!inside(root, file)) throw new Error('素材路径超出本项目允许清理的目录，未执行删除。');
  const volume = path.parse(file).root;
  let current = volume, stat;
  for (const component of path.relative(volume, file).split(path.sep)) {
    current = path.join(current, component);
    try { stat = await fs.lstat(current, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (stat.isSymbolicLink()) throw new Error('素材路径包含符号链接或目录联接，已停止删除。');
    if (key(current) !== key(file) && !stat.isDirectory()) throw new Error('素材路径的父级不是普通目录，已停止删除。');
  }
  if (key(await fs.realpath(file)) !== key(file)) throw new Error('素材实际路径发生重定向，已停止删除。');
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error('素材路径类型异常，已停止删除。');
  return stat;
}

export function assertDeletable(store, id, {waitingForPublication=false}={}) {
  const session = store.get('SELECT * FROM sessions WHERE id=?', id);
  if (!session || session.purged_at) throw new Error('素材不存在或已永久删除。');
  assertCleanupReceipts(store,id);
  if (session.status !== 'finished' || store.get('SELECT id FROM sources WHERE session=? AND (closed IS NULL OR closed<>2)', id)) throw new Error('这份素材仍在录制或整理中，请结束后再删除。');
  if (waitingForPublication) return session;
  if (session.archive_status === 'running' || store.get("SELECT id FROM jobs WHERE session=? AND status IN ('queued','running','finalizing','saving','cancelling')", id)) throw new Error('这份素材正在归档或导出，请完成后再删除。');
  if (store.get("SELECT id FROM jobs WHERE session=? AND status='save_failed'", id)) throw new Error('这份素材还有编码完成但尚未保存的导出，请先重试保存。');
  return session;
}

function archiveFiles(file) {
  const stem=path.join(path.dirname(file),path.parse(file).name);
  const files = [file, archiveFile(file, 'xml'), archiveFile(file, 'manifest'),stem+'.legacy.xml',stem+'.originals.ffconcat'];
  if (path.parse(file).name === 'full') files.push(path.join(path.dirname(file), 'full.xml'));
  return files;
}

function references(store, id) {
  const result = [], add = (file, reason) => { if (typeof file === 'string' && path.isAbsolute(file)) result.push({ file: path.resolve(file), reason }); };
  for (const source of store.all("SELECT sources.* FROM sources JOIN sessions ON sessions.id=sources.session WHERE sources.session<>? AND sessions.purged_at=''", id)) {
    add(source.path, '其他素材仍在使用'); add(source.xml, '其他素材仍在使用');
    if (/\.flv$/i.test(source.path)) add(source.path.replace(/\.flv$/i,'.txt'), '其他素材仍在使用');
  }
  for (const chunk of store.all("SELECT chunks.path FROM chunks JOIN sources ON sources.id=chunks.source JOIN sessions ON sessions.id=sources.session WHERE sources.session<>? AND sessions.purged_at=''", id)) add(chunk.path, '其他素材仍在使用');
  for (const session of store.all("SELECT archive FROM sessions WHERE id<>? AND purged_at='' AND archive!=''", id)) for (const file of archiveFiles(session.archive)) add(file, '其他素材仍在使用');
  for (const job of store.all('SELECT file,mode,data FROM jobs')) {
    add(job.file, '已导出的视频'); add(exportedJobFile(job, 'danmaku'), '已导出的视频');
    let data; try { data = JSON.parse(job.data); } catch {}
    add(data?.output?.file, '已导出的视频'); add(data?.output?.danmakuFile, '已导出的视频');
    if (Array.isArray(data?.publishedFiles)) for (const receipt of data.publishedFiles) add(receipt?.path, '已导出的视频');
  }
  return result;
}

const referenceSignature = entries => JSON.stringify(entries.map(entry => [key(entry.file), entry.reason]));

export async function deletionProtections(store, id, cache) {
  cache.resolved??=new Map();
  // Chat and progress updates do not change the actual reference signature.
  // Cache resolved paths within this deletion so an unrelated new recording
  // only requires checking its new files, not rescanning the entire library.
  for(let attempt=0;attempt<4;attempt++) {
    const revision=store.get('SELECT total_changes() AS n').n;
    if(cache.revision===revision)return cache.paths;
    const entries=references(store,id),current=referenceSignature(entries);
    if(cache.signature===current){cache.revision=revision;return cache.paths;}
    const paths=new Map();
    for(let offset=0;offset<entries.length;offset+=32) {
      await Promise.all(entries.slice(offset,offset+32).map(async entry=>{
        const name=key(entry.file);paths.set(name,entry.reason);
        let resolved=cache.resolved.get(name);
        if(!resolved) {
          try{resolved=key(await fs.realpath(entry.file));cache.resolved.set(name,resolved);}
          catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;}
        }
        if(resolved)paths.set(resolved,entry.reason);
      }));
    }
    const after=store.get('SELECT total_changes() AS n').n;
    if(after===revision||referenceSignature(references(store,id))===current){cache.revision=after;cache.signature=current;cache.paths=paths;return paths;}
  }
  throw new Error('素材文件引用正在变化，请稍后重试删除。');
}

export async function prepareDeletion(store, id, { control }={}) {
  control?.check();
  const session = assertDeletable(store, id), sources = store.sourceRows(id);
  const chunks = store.all('SELECT chunks.* FROM chunks JOIN sources ON sources.id=chunks.source WHERE sources.session=? ORDER BY chunks.source,chunks.seq', id);
  const roots = { originals: path.join(store.root, 'originals'), chunks: path.join(store.root, 'chunks'), archives: path.join(store.root, 'archives') };
  const seen = new Set(), files = new Map(), directories = new Map(), preserved = new Map(), external = new Set();
  const preserve = (file, reason) => preserved.set(key(file), { path: file, reason });
  async function add(file, root) {
    control?.check();
    file = absolute(file);
    if (seen.has(key(file))) return;
    seen.add(key(file));
    const stat = await checked(root, file);
    control?.progress();
    if (stat) files.set(key(file), { file, root, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, birthtimeNs: stat.birthtimeNs, ctimeNs: stat.ctimeNs });
  }
  let checkedSources=0; control?.count(0,sources.length);
  for (const source of sources) {
    control?.check();
    const original = absolute(source.path);
    if (inside(roots.originals, original)) {
      await add(original, roots.originals);
      // Recorder diagnostics use the exact FLV stem; never touch room config
      // files or unrelated logs in the same directory.
      if (/\.flv$/i.test(original)) await add(original.replace(/\.flv$/i, '.txt'), roots.originals);
      if (source.xml && key(source.xml) === key(original.replace(/\.flv$/i, '.xml')) && /\.flv$/i.test(original)) await add(source.xml, roots.originals);
      else if (source.xml) preserve(absolute(source.xml), '非本素材同名弹幕文件');
    } else {
      preserve(original, '外部导入的原文件'); external.add(key(original));
      if (source.xml) preserve(absolute(source.xml), '外部导入的弹幕文件');
    }
    if (!source.id || /[\\/\x00-\x1f]/.test(source.id) || ['.','..'].includes(source.id)) throw new Error('内部素材编号无效，未执行删除。');
    const folder = path.join(roots.chunks, source.id);
    const folderStat = await checked(roots.chunks, folder, true);
    let existingNames = new Set();
    if (folderStat) {
      directories.set(key(folder), { file: folder, root: roots.chunks, dev: folderStat.dev, ino: folderStat.ino });
      existingNames = new Set(await fs.readdir(folder));
      const names=[...existingNames].filter(name=>/^\d{8,}\.flvpart(?:\.tmp)?$/.test(name));
      await deletionWork(names,name=>add(path.join(folder,name),folder),8,{control});
    }
    // Validate every indexed path even when its folder is gone. An absent
    // directory needs one check, not a complete ancestor walk per old chunk.
    const indexed = chunks.filter(chunk => chunk.source === source.id);
    const names = existingNames;
    const remaining = [];
    for (const chunk of indexed) {
      const file = absolute(chunk.path);
      if (!inside(folder, file)) throw new Error('素材路径超出本项目允许清理的目录，未执行删除。');
      if (!folderStat || (key(path.dirname(file)) === key(folder) && !names.has(path.basename(file)))) continue;
      remaining.push(file);
    }
    await deletionWork(remaining, file => add(file, folder), 8, {control});
    control?.count(++checkedSources,sources.length);
  }
  if (session.archive) {
    const archive = absolute(session.archive);
    if (inside(roots.archives, archive) && /\.(?:flv|mkv|mp4)$/i.test(archive)) for (const file of archiveFiles(archive)) await add(file, roots.archives);
    else preserve(archive, '非本项目自动归档文件');
  }
  const protectionCache = {}, protectedPaths = await deletionProtections(store, id, protectionCache);
  control?.progress();
  const retainedPaths=new Map(preserved);
  for(const entry of preserved.values()) {
    try{retainedPaths.set(key(await fs.realpath(entry.path)),entry);}
    catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;}
  }
  for (const [name, entry] of files) {
    if(retainedPaths.has(name)){preserve(entry.file,retainedPaths.get(name).reason);files.delete(name);continue;}
    if(protectedPaths.has(name)){preserve(entry.file,protectedPaths.get(name));files.delete(name);}
  }
  return { files: [...files.values()], directories: [...directories.values()], preserved, external, protectionCache,
    sourcesSnapshot: JSON.stringify(sources), chunksSnapshot: JSON.stringify(chunks), archive: session.archive };
}

const identityFields = ['dev', 'ino', 'size', 'mtimeNs', 'birthtimeNs'];
const identityMatches = (stat, entry, fields = identityFields) =>
  fields.every(field => String(stat[field]) === String(entry[field]));

export async function removeDeletionFiles(store, id, plan, { control, completedPaths = new Set(), fileWarnings = [], markComplete = () => {} }={}) {
  control?.check();
  let deletedFiles = 0, freedBytes = 0;
  const retained = new Map();
  const preservedLinks=new Set();
  const reviewedFiles=new Set(fileWarnings.map(entry=>key(entry.path)));
  const originals=path.join(store.root,'originals');
  const archive=plan.archive && plan.files.find(entry=>entry.file===plan.archive);
  const retain = (file, reason) => retained.set(key(file), { path: file, reason });
  // Keep originals/companions ordered: a locked original must fail before its
  // XML or any transient chunks are removed. Only the large chunk set runs in
  // parallel, after these critical files have succeeded.
  const chunkRoot=path.join(store.root,'chunks');
  const groups=new Map();
  let completed=0; control?.count(0,plan.files.length);
  for(const entry of plan.files){
    if(!inside(chunkRoot,entry.file)){await remove(entry);continue;}
    const inode=String(entry.dev)+':'+String(entry.ino);if(!groups.has(inode))groups.set(inode,[]);groups.get(inode).push(entry);
  }
  await deletionWork([...groups.values()],async entries=>{for(const entry of entries)await remove(entry);},8,{control});
  async function remove(entry){
    try {
    control?.check();
    // Recheck sharing after async preflight and whenever this connection has
    // changed. A new import/export reference must never be silently deleted.
    if (completedPaths.has(entry.file)) {
      if (await checked(entry.root,entry.file)) fileWarnings.push({path:entry.file,reason:'已清理路径出现同名文件，已保留'});
      return;
    }
    const protectedPaths=await deletionProtections(store,id,plan.protectionCache);
    control?.progress();
    if (protectedPaths.has(key(entry.file))) { plan.preserved.set(key(entry.file), { path: entry.file, reason: protectedPaths.get(key(entry.file)) }); return; }
    const current = await checked(entry.root, entry.file);
    if (!current) { markComplete(entry.file); return; }
    const keepChanged = () => {
      fileWarnings.push({path:entry.file,reason:'文件已被替换或发生变化，已保留'});
      reviewedFiles.add(key(entry.file));
      if (archive && inside(originals,entry.file) && identityMatches(entry,archive,['dev','ino','birthtimeNs'])) preservedLinks.add(archive.file);
    };
    if (preservedLinks.has(entry.file)) {keepChanged();return;}
    if (!identityMatches(current, entry) || entry.interruptedRecording && (current.nlink!==1n || String(current.ctimeNs)!==String(entry.ctimeNs))) {keepChanged();return;}
    if (entry.ctimeNs!==undefined && String(current.ctimeNs)!==String(entry.ctimeNs)) {
      if (entry.contentProof) {
        if (!await matchesRecordingContent(entry,current,control)) {keepChanged();return;}
      } else {keepChanged();return;}
    }
    if (entry.recordingLogToken || entry.interruptedRecording || entry.contentProof) {
      if (entry.recordingLogToken && !await recordingLogMatches(entry.file,current,entry.recordingLogToken)) {keepChanged();return;}
      // The verified header came from an open handle. An editor can replace
      // the pathname or a job can acquire it while the handle is in use.
      control?.check();
      await store.checkCleanupDatabase();
      const version=store.get('PRAGMA data_version').data_version;
      const latestRefs={};
      const latestPaths=await deletionProtections(store,id,latestRefs);
      const reason=latestPaths.get(key(entry.file));
      if (reason) {plan.preserved.set(key(entry.file),{path:entry.file,reason});return;}
      const latest=await checked(entry.root,entry.file);
      if (!latest) {markComplete(entry.file);return;}
      // checked() also resolves the full ancestry. Sample the final pathname
      // again after that asynchronous resolution, immediately before unlink.
      const final=await fs.lstat(entry.file,{bigint:true});
      if (!final.isFile() || final.nlink!==(entry.recordingLogToken || entry.interruptedRecording ? 1n : current.nlink) ||
          !identityMatches(final,current) || final.ctimeNs!==current.ctimeNs) {
        keepChanged();return;
      }
      const changed=version!==store.get('PRAGMA data_version').data_version ||
        latestRefs.revision!==store.get('SELECT total_changes() AS n').n;
      if (changed && referenceSignature(references(store,id))!==latestRefs.signature) {
        throw Object.assign(new Error('素材文件引用正在变化，请稍后重试删除。'),{code:'EAGAIN'});
      }
    } else {
      let final;
      try { final=await fs.lstat(entry.file,{bigint:true}); }
      catch (error) { if (error.code!=='ENOENT') throw error; }
      if (!final) {markComplete(entry.file);return;}
      if (!final.isFile() || !identityMatches(final,current) || final.ctimeNs!==current.ctimeNs) {keepChanged();return;}
    }
    control?.check();
    try { await fs.unlink(entry.file); }
    catch (error) {
      if (error.code === 'ENOENT') { markComplete(entry.file); return; }
      throw Object.assign(new Error(`未能删除素材文件，可稍后重试：${entry.file}（${error.code || error.message}）`, { cause: error }), { code: error.code });
    }
    markComplete(entry.file,current);
    deletedFiles++;
    control?.progress();
    // Count the last hard link only; old archives can share original FLV data.
    if (current.nlink <= 1n) freedBytes += Number(current.size);
    } finally { if (!control?.signal.aborted) control?.count(++completed,plan.files.length); }
  }
  for (const entry of plan.directories) {
    control?.check();
    const stat = await checked(entry.root, entry.file, true); if (!stat) continue;
    if (!identityMatches(stat, entry, ['dev', 'ino'])) {
      retain(entry.file, '内部片段目录发生变化，已保留');
      continue;
    }
    control?.check();
    try { await fs.rmdir(entry.file); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      if (['ENOTEMPTY','EEXIST'].includes(error.code)) {
        const protectedPaths=await deletionProtections(store,id,plan.protectionCache);
        const remaining=await fs.readdir(entry.file,{withFileTypes:true});
        if(remaining.some(item=>{
          const name=key(path.join(entry.file,item.name));
          return !isDesktopMetadata(item)&&!protectedPaths.has(name)&&!reviewedFiles.has(name);
        }))retain(entry.file, '内部片段目录仍有其他文件，已保留');
        plan.preserved.set(key(entry.file), { path: entry.file, reason: '目录中仍有其他文件，已保留' }); continue;
      }
      throw error;
    }
    control?.progress();
  }
  const externalFilesPreserved = plan.external.size;
  return { deletedFiles, freedBytes, pending: retained.size>0, retained: [...retained.values()], externalFilesPreserved, preserved: [...plan.preserved.values()],
    message: externalFilesPreserved ? `素材缓存已删除；保留 ${externalFilesPreserved} 个外部导入的原文件和已导出视频。` : '素材及本项目缓存已永久删除，已导出视频保留。' };
}

export async function deletionStorageIdentity(root) {
  const stat = await checked(path.dirname(root), root, true);
  if (!stat) throw Object.assign(new Error('等待磁盘连接'), {code:'CLEANUP_STORAGE'});
  return [String(stat.dev), String(stat.ino)];
}

// Plans through 0.4.10-r3 stored absolute managed roots on their entries.
// An external source path is not evidence of a previous data directory.
export function savedDataRoot(plan) {
  if (plan.storageRoot) return absolute(plan.storageRoot);
  const root = plan.directories?.[0]?.root || plan.files?.[0]?.root;
  if (!root || !path.isAbsolute(root)) return null;
  if (['originals', 'chunks', 'archives'].includes(path.basename(root))) return path.dirname(root);
  const parent = path.dirname(root);
  if (path.basename(parent) === 'chunks') return path.dirname(parent);
  return null;
}

function legacyDevice(plan) {
  const root = savedDataRoot(plan);
  if (!root || !Array.isArray(plan.files) || !Array.isArray(plan.directories)) return null;
  let device;
  for (const entry of [...plan.files, ...plan.directories]) {
    if (!entry || typeof entry.root !== 'string' || !path.isAbsolute(entry.root) ||
        typeof entry.file !== 'string' || !path.isAbsolute(entry.file) || !inside(entry.root,entry.file) ||
        typeof entry.dev !== 'string' || !/^-?\d+$/.test(entry.dev) || typeof entry.ino !== 'string' || !/^\d+$/.test(entry.ino)) return null;
    const parts=path.relative(key(root),key(entry.root)).split(path.sep);
    if (!(parts.length===1 && ['originals','chunks','archives'].includes(parts[0]) ||
          parts.length===2 && parts[0]==='chunks' && parts[1]!=='.' && parts[1]!=='..')) return null;
    if (device!==undefined && device!==entry.dev) return null;
    device=entry.dev;
  }
  return device ?? null;
}

export function matchesDeletionLocation(plan, root, current) {
  if (!plan) return true;
  const previousRoot = savedDataRoot(plan);
  return (!previousRoot || key(previousRoot) === key(root)) &&
    JSON.stringify(plan.storageIdentity) === JSON.stringify(current);
}

// Called for mismatched plans only. When the device changed, a copied index
// alone cannot distinguish migration from an unplugged volume.
export async function canSettleRelocatedPlan(plan, root, current) {
  const previous = plan.storageIdentity;
  let directory = savedDataRoot(plan);
  // Entries without a root inode can establish a move to another path on a
  // known device, but cannot authenticate a replacement at the original path.
  if (previous !== undefined && !(Array.isArray(previous) && previous.length === 2 &&
      previous.every(id=>typeof id==='string' && /^-?\d+$/.test(id)))) return false;
  const device = previous ? previous[0] : legacyDevice(plan);
  if (!device) return false;
  if (device === current[0] && (previous || directory && key(directory)!==key(root))) return true;
  if (!directory || key(directory) === key(root)) return false;
  // The old folder may have been removed. Its nearest accessible ancestor
  // must still be on the recorded device; an empty mount point is insufficient.
  while (true) {
    try {
      const stat = await fs.lstat(directory, {bigint:true});
      return stat.isDirectory() && String(stat.dev) === device && key(await fs.realpath(directory)) === key(directory);
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
      const parent = path.dirname(directory);
      if (parent === directory) return false;
      directory = parent;
    }
  }
}

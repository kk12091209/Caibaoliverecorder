import fs from 'node:fs/promises';
import path from 'node:path';
import { checkedFile, pathKey } from './storage-files.js';
import { matchesDeletionLocation } from './deletion.js';

function within(directory, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  const relative = path.relative(pathKey(directory), pathKey(file));
  return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export function temporaryCleanupOptions(store) {
  if (!store.db) return {};
  store.db.exec(`CREATE TABLE IF NOT EXISTS temporary_cleanup_plans(directory TEXT PRIMARY KEY, plan TEXT NOT NULL)`);
  const oldTasks = new Set(store.all("SELECT id FROM sessions WHERE deleted_at<>'' AND purge_started_at<>''").map(row => row.id));
  const foreignTasks = new Set();
  function belongsToOtherStorage(id) {
    // Only a plan carried into this process can refer to a previous root.
    // Parse it once, on encountering its workspace, not for every file.
    if (oldTasks.delete(id)) {
      const plan = store.get('SELECT purge_plan FROM sessions WHERE id=?', id)?.purge_plan;
      if (plan && plan !== 'new') {
        try { if (!matchesDeletionLocation(JSON.parse(plan), store.root, store.cleanupStorage)) foreignTasks.add(id); }
        catch { foreignTasks.add(id); }
      }
    }
    return foreignTasks.has(id) || !!store.get('SELECT 1 FROM cleanup_relocated WHERE session=?', id);
  }
  return {
    storageIdentity: store.cleanupStorage.join(':'),
    journal: {
      get: directory => {
        const row = store.get('SELECT plan FROM temporary_cleanup_plans WHERE directory=?', directory);
        return row ? JSON.parse(row.plan) : undefined;
      },
      set: (directory, plan) => store.run('INSERT INTO temporary_cleanup_plans VALUES(?,?)', directory, JSON.stringify(plan)),
      delete: directory => store.run('DELETE FROM temporary_cleanup_plans WHERE directory=?', directory),
    },
    isReferenced(directory, deletingSession, ownerSession) {
      if (ownerSession && ownerSession !== deletingSession && belongsToOtherStorage(ownerSession)) return true;
      const fileInside = file => within(directory, file);
      const prefix = pathKey(directory) + path.sep;
      // Check persisted references before deleting from an old workspace.
      // Include job data even when its recording has already been removed.
      const found = store.get(`SELECT 1 FROM sources WHERE substr(path,1,?)=? COLLATE NOCASE
        OR substr(xml,1,?)=? COLLATE NOCASE UNION ALL
        SELECT 1 FROM sessions WHERE substr(archive,1,?)=? COLLATE NOCASE LIMIT 1`,
        prefix.length,prefix,prefix.length,prefix,prefix.length,prefix);
      if (found) return true;
      for (const row of store.all("SELECT id,session,status,file,data FROM jobs WHERE file!='' OR data LIKE '%bili-%'")) {
        if (fileInside(row.file)) return true;
        let job;
        try { job = JSON.parse(row.data); } catch { continue; }
        if (fileInside(job?.pendingPublication?.directory) ||
            (row.session !== deletingSession || !deletingSession || row.status !== 'failed' && row.status !== 'interrupted') &&
              fileInside(job?.processingRecovery?.directory) ||
            fileInside(job?.output?.file) || fileInside(job?.output?.danmakuFile) ||
            Array.isArray(job?.publishedFiles) && job.publishedFiles.some(file => fileInside(file?.path))) return true;
      }
      return false;
    },
  };
}

const categories = [
  ['originals', 'originals'], ['chunks', 'chunks'], ['cache', 'render-cache/v1'], ['temporary', 'temp'],
];

async function directoryUsage(root, directory, seen) {
  const queue = [directory];
  let bytes = 0, incomplete = false;
  while (queue.length) {
    const folder = queue.pop();
    try {
      if (!await checkedFile(root, folder, { directory: true, missing: true })) continue;
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) queue.push(file);
        else if (entry.isFile()) {
          try {
            const stat = await checkedFile(root, file, { missing: true });
            if (!stat) continue;
            if (stat.nlink > 1n) {
              const identity = `${stat.dev}:${stat.ino}`;
              if (seen.has(identity)) continue;
              seen.add(identity);
            }
            bytes += Number(stat.size);
          } catch { incomplete = true; }
        } else incomplete = true;
      }
    } catch { incomplete = true; }
  }
  return { bytes, incomplete };
}

export async function reviewStorageCleanup(store, temporary, { usageIfRetained = false } = {}) {
  temporary.checkRoot();
  const retainedPaths = new Set(store.retainedCleanup().flatMap(({ retained }) => retained
    .map(entry => entry.path).filter(file => within(temporary.root, file)).map(pathKey)));
  const retainedParents = new Set([...retainedPaths].map(file => path.dirname(file)));
  const missingSessions = new Map();
  function missingSession(id) {
    if (!id) return false;
    if (!missingSessions.has(id)) missingSessions.set(id, !store.get(`SELECT 1 FROM sessions WHERE id=?
      UNION ALL SELECT 1 FROM cleanup_relocated WHERE session=? LIMIT 1`, id, id));
    return missingSessions.get(id);
  }
  // Known live workspaces can contain thousands of export files. Inspect their
  // owner marker, then skip their contents unless a retained receipt names them.
  const reviewed = await temporary.review((directory, marker) => {
    const key = pathKey(directory);
    return retainedPaths.has(key) || retainedParents.has(key) || missingSession(marker?.sessionId);
  });
  const workspaces = reviewed.filter(({ path: directory, files, sessionId }) => {
    if (retainedPaths.has(pathKey(directory)) || files.some(file => retainedPaths.has(pathKey(path.join(directory, file.name))))) return true;
    // Old workspaces can outlive their session even if no cleanup receipt was written.
    return files.length > 0 && missingSession(sessionId);
  });
  if (usageIfRetained && !workspaces.length) return { usage: null, workspaces, removedBytes: temporary.removedBytes };
  const seen = new Set(), usage = {};
  for (const [kind, location] of categories) {
    usage[kind] = await directoryUsage(store.root, path.join(store.root, location), seen);
  }
  return { usage, workspaces, removedBytes: temporary.removedBytes };
}

export async function reconcileTemporaryReceipts(store, temporary) {
  temporary.checkRoot();
  for (const {session, paths} of store.all('SELECT session,paths FROM cleanup_retained')) {
    let entries;
    try { entries = JSON.parse(paths); } catch { continue; }
    if (!Array.isArray(entries)) continue;
    const remaining = [];
    for (const entry of entries) {
      const file = entry?.path;
      if (!within(temporary.root, file) || pathKey(temporary.root) === pathKey(file)) {
        remaining.push(entry);
        continue;
      }
      try {
        // Keep replaced files and paths that cannot be safely read. Only a
        // verified missing path on the original data volume closes a receipt.
        const parent = path.dirname(file);
        temporary.checkRoot();
        if (pathKey(parent) !== pathKey(temporary.root) && !await checkedFile(temporary.root, parent, { directory: true, missing: true })) continue;
        await fs.lstat(file);
        remaining.push(entry);
      } catch (error) {
        if (error.code !== 'ENOENT') remaining.push(entry);
      }
    }
    if (remaining.length === entries.length) continue;
    temporary.checkRoot();
    if (remaining.length) store.run('UPDATE cleanup_retained SET paths=? WHERE session=? AND paths=?', JSON.stringify(remaining), session, paths);
    else store.run('DELETE FROM cleanup_retained WHERE session=? AND paths=?', session, paths);
  }
}

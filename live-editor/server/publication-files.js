import path from 'node:path';
import { exportedJobFile } from './output-names.js';
import { checkedFile, fingerprint, inside, pathKey } from './storage-files.js';

const modeTitles = { clean: '纯净版', danmaku: '弹幕版' };

export async function publicationFiles(store, row, data) {
  if (data.recoveryInvalid || !['clean', 'danmaku', 'dual'].includes(row.mode)) return new Map();
  const candidates = row.mode === 'dual' ? ['danmaku', 'clean'] : [row.mode];
  const files = new Map();
  for (const mode of candidates) {
    const file = exportedJobFile(row, mode === 'clean' ? 'video' : 'danmaku');
    if (!file || !path.isAbsolute(file) || !/\.mp4$/i.test(file) || /[\x00-\x1f\x7f]/.test(file) ||
      (process.platform === 'win32' && /^[\\/]{2}[.?][\\/]/.test(file))) continue;
    const directory = path.dirname(file);
    if (data.output?.dir && pathKey(directory) !== pathKey(data.output.dir)) continue;
    if (['originals', 'archives', 'chunks', 'temp', 'profile', 'runtime'].some(folder =>
      inside(path.join(store.root, folder), file))) continue;
    const stat = await checkedFile(data.outputRoot || directory, file).catch(() => null);
    if (!stat || stat.size === 0n) continue;
    // New exports carry a receipt. Old completed exports can still use their recorded video paths.
    if (data.publishedFiles !== undefined) {
      const receipt = Array.isArray(data.publishedFiles) && data.publishedFiles.find(value =>
        typeof value?.path === 'string' && pathKey(value.path) === pathKey(file));
      if (!receipt || ['dev', 'ino', 'size', 'mtimeNs'].some(field => String(stat[field]) !== receipt[field])) continue;
    }
    files.set(mode, { path: path.resolve(file), title: modeTitles[mode], identity: fingerprint(stat) });
  }
  if (files.size === 2 && pathKey(files.get('clean').path) === pathKey(files.get('danmaku').path)) {
    throw new Error('双版本成片路径冲突，请重新导出后再投稿。');
  }
  return files;
}

// Both publishers claim synchronously after the last async file check.
// A second full export of the same recording must not race that claim.
// Clips and exports without a publication remain independent.
export function hasFullPublication(store, session, uid, kind) {
  const table = kind === 'quick' ? 'quick_publish_jobs' : 'auto_post_jobs';
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",table)) return false;
  if (kind === 'quick') return !!store.get(`SELECT 1 FROM quick_publish_jobs q
    LEFT JOIN jobs j ON j.id=q.export_job AND j.session=q.session
    WHERE q.session=? AND q.uid=? AND (q.status IN ('submitting','uploading','submitted','uncertain')
      OR (q.status='failed' AND q.remote_task IS NOT NULL) OR q.aid<>'' OR q.bvid<>'')
      AND COALESCE(CASE WHEN json_valid(j.data) THEN json_extract(j.data,'$.scope') END,'full')='full' LIMIT 1`,
    session,uid);
  return !!store.get(`SELECT 1 FROM auto_post_jobs WHERE session=? AND json_extract(config,'$.uid')=?
    AND (status IN ('submitting','uploading','submitted','uncertain')
      OR (status='failed' AND json_extract(result,'$.taskId') IS NOT NULL))`,session,uid);
}

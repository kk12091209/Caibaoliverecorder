import {assertDeletable} from './deletion.js';

const publicationTables=['auto_post_jobs','quick_publish_jobs'];
const finished="status NOT IN ('submitted','cancelled','canceled')";
const automatic=new Set(['queued','exporting','submitting','uploading']);

export const missingAutoExport = '找不到原自动导出任务，本场投稿已暂停。如需投稿，请手动导出并发布。';

// Run inside the export cancellation/removal transaction. An interrupted
// enqueue may have written the child's marker but not the parent's export ID.
export function stopAutoPostExport(store, job, {cancelled}) {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auto_post_jobs'")) return;
  store.run(`UPDATE auto_post_jobs SET status=?,export_job=COALESCE(export_job,?),error=?
    WHERE session=? AND (export_job=? OR EXISTS (
      SELECT 1 FROM jobs WHERE id=auto_post_jobs.export_job AND session=auto_post_jobs.session
        AND CASE WHEN json_valid(data) THEN json_extract(data,'$.pairedCleanId') END=?)
      OR (export_job IS NULL AND EXISTS (
      SELECT 1 FROM jobs WHERE id=? AND session=auto_post_jobs.session
        AND CASE WHEN json_valid(data) THEN json_extract(data,'$.autoPost') END=auto_post_jobs.session)))
    AND (status IN ('queued','exporting','blocked') OR (status='failed'
      AND (result IS NULL OR (json_valid(result) AND json_extract(result,'$.taskId') IS NULL))))`,
    cancelled ? 'cancelled' : 'blocked', job.id, cancelled ? '' : missingAutoExport, job.session, job.id, job.id, job.id);
}

// Standalone material libraries do not necessarily have a publisher installed.
// Several exports can be posted from one recording; every active post must finish.
export function unfinishedPublications(store,id) {
  const existing=new Set(store.all("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('auto_post_jobs','quick_publish_jobs')").map(row=>row.name));
  const states=new Map();
  for (const table of publicationTables) {
    if (!existing.has(table)) continue;
    const rows=id===undefined ? store.all(`SELECT session,status FROM ${table} WHERE ${finished}`)
      : store.all(`SELECT session,status FROM ${table} WHERE session=? AND ${finished}`,id);
    for (const row of rows) {
      if (automatic.has(row.status)) states.set(row.session,'active');
      else if (!states.has(row.session)) states.set(row.session,'attention');
    }
  }
  return states;
}

export function cleanupOrigin(store) {
  return {storageRoot:store.root,storageIdentity:store.cleanupStorage,storageDatabase:store.cleanupDatabase,
    pending:true,files:[],directories:[]};
}

const stale=()=>Object.assign(new Error('投稿或清理状态已变化，请查看最新进度。'),{status:409});
export function cancelPublicationCleanup(store,id) {
  return store.transaction(()=>{
    if (!store.session(id)) throw stale();
    const removed=store.run('DELETE FROM publication_cleanup_waits WHERE session=?',id);
    return {cancelled:removed.changes===1};
  });
}

// A waiting request is durable without hiding its session or invalidating upload
// authorization. Move the original confirmation (including its storage identity)
// to the ordinary deletion journal in the same transaction that releases the wait.
export function requestPublicationCleanup(store,id,{onlyWaiting=false,abandonPublication=false}={}) {
  return store.transaction(()=>{
    const request=store.get('SELECT * FROM publication_cleanup_waits WHERE session=?',id);
    if (onlyWaiting && !request) return {alreadyFinished:true,pending:false};
    if (abandonPublication && !request) throw stale();
    const session=store.session(id);
    if (!session) return null;
    const state=unfinishedPublications(store,id).get(id);
    if (abandonPublication && state!=='attention') throw stale();
    if (state && !abandonPublication) {
      if (!request) {
        assertDeletable(store,id,{waitingForPublication:true});
        store.run('INSERT INTO publication_cleanup_waits(session,requested,origin) VALUES(?,?,?)',
          id,new Date().toISOString(),JSON.stringify(cleanupOrigin(store)));
      }
      return {pending:true,waitingForPublication:true,publicationNeedsAttention:state==='attention'};
    }
    if (request) {
      // Any independent export or unsaved result still has its ordinary veto.
      assertDeletable(store,id);
      store.run("UPDATE sessions SET deleted_at=?,purge_started_at=?,purge_plan=?,purge_error='' WHERE id=?",
        new Date().toISOString(),request.requested,request.origin,id);
      store.run('DELETE FROM publication_cleanup_waits WHERE session=?',id);
      store.invalidateMaterialList();
    }
    return null;
  });
}

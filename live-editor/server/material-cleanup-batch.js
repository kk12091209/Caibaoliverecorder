import {invalidCleanupReceipt,invalidReceiptMessage} from './retained-files.js';

// Register the whole selection before starting the first file operation. If
// the app exits halfway through, maintenance can resume the remaining rows.
export async function cleanPendingMaterials(store, deletion, input) {
  if (input?.confirmed !== true || !Array.isArray(input.ids) || !input.ids.length ||
      input.ids.some(id => typeof id !== 'string' || !/^[\w-]+$/.test(id))) {
    throw new Error('请确认要清理的素材记录。');
  }
  const ids = [...new Set(input.ids)];
  const pendingIds = new Set();
  const blocked = new Set();
  store.transaction(() => {
    for (const id of ids) {
      const row = store.get('SELECT deleted_at,purge_started_at,purged_at FROM sessions WHERE id=?', id);
      if (!row || row.purged_at) continue;
      if (!row.deleted_at || !row.purge_started_at) {
        throw Object.assign(new Error('所选记录包含尚未确认删除的素材，请刷新后重试。'), {status:409});
      }
      if (invalidCleanupReceipt(store,id)) {blocked.add(id);continue;}
      store.run('INSERT OR IGNORE INTO cleanup_batch_requests(session) VALUES(?)', id);
      pendingIds.add(id);
    }
  });
  const summary = {completed:0, pending:0, failed:0, freedBytes:0, deletedFiles:0, deferredFiles:0, retainedFiles:0, results:[]};
  for (const id of ids) {
    let result;
    if (blocked.has(id)) {
      result = {pending:true,failed:true,error:invalidReceiptMessage};
    } else if (!pendingIds.has(id)) {
      result = {alreadyFinished:true, pending:false};
    } else {
      try {
        const task = deletion.start(id, {batch:true, retry:true});
        result = await (task.control ? task.control.respond(task.done) : task.done);
      } catch (error) {
        result = {pending:true, failed:true, error:error.message, freedBytes:error.freedBytes, deletedFiles:error.deletedFiles};
      }
    }
    const {pending=false, freedBytes=0, deletedFiles=0, deferredFiles=0, failed=false} = result;
    summary[pending ? 'pending' : 'completed']++;
    if (failed) summary.failed++;
    summary.freedBytes += freedBytes;
    summary.deletedFiles += deletedFiles;
    summary.deferredFiles += deferredFiles;
    summary.retainedFiles += new Set((result.retained || []).map(entry=>entry.path)).size;
    summary.results.push({id, pending, freedBytes, deletedFiles, deferredFiles, ...(result.alreadyFinished && {alreadyFinished:true}),
      ...(failed && {failed:true, error:result.error})});
  }
  return summary;
}

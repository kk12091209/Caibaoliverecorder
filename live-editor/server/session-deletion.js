import { DeletionControl } from './deletion-control.js';
import {requestPublicationCleanup} from './publication-cleanup.js';
import {assertCleanupReceipts} from './retained-files.js';

// The confirmed request is durable before any await. Readers see deleted_at
// immediately; an OS operation keeps its task/locks until it actually settles.
export class SessionDeletion {
  constructor({ store, storage, waveform, media, density, idleMs = 30000, retryMs = 1000 }) {
    Object.assign(this, { store, storage, waveform, media, density, idleMs, retryMs });
    this.tasks = new Map(); this.closed = false;
  }
  get size() { return this.tasks.size; }
  has(id) { return this.tasks.has(id); }
  snapshot() {
    return [...this.tasks].map(([id, task]) => ({ id, updated: task.control.updated,
      phase: task.control.signal.aborted ? 'waiting' : task.control.phase,
      detail: task.control.signal.aborted ? `等待${task.control.detail || '文件操作'}结束后自动重试` : task.control.detail,
      completed: task.control.completed || 0, total: task.control.total || 0, attempt: task.attempt }));
  }
  start(id, { retry = false, keepRetained = false, finishWithoutFiles = false, batch = false,afterPublication=false,abandonPublication=false } = {}) {
    if (this.closed) throw new Error('后台正在退出，请稍后重试。');
    assertCleanupReceipts(this.store,id);
    if (!batch && !finishWithoutFiles && (afterPublication || abandonPublication || !retry ||
        this.store.get('SELECT 1 FROM publication_cleanup_waits WHERE session=?',id))) {
      const waiting=requestPublicationCleanup(this.store,id,{onlyWaiting:afterPublication,abandonPublication});
      if (waiting) {
        const accepted={accepted:true,id,...waiting};
        return {accepted,done:Promise.resolve({ok:true,...accepted})};
      }
    }
    if (batch) {
      const row=this.store.get('SELECT deleted_at,purge_started_at,purged_at FROM sessions WHERE id=?',id);
      if (!row || row.purged_at) return {accepted:{accepted:true,pending:false,id},done:Promise.resolve({ok:true,alreadyFinished:true,pending:false,id,deletedFiles:0,freedBytes:0,deferredFiles:0})};
      if (!row.deleted_at || !row.purge_started_at) throw new Error('仅能批量处理已确认删除的素材。');
      this.store.run('INSERT OR IGNORE INTO cleanup_batch_requests(session) VALUES(?)',id);
    }
    batch ||= !!this.store.get('SELECT 1 FROM cleanup_batch_requests WHERE session=?',id);
    if (batch && finishWithoutFiles) throw new Error('该任务已进入批量清理。');
    const running = this.tasks.get(id);
    if (running) {
      if (finishWithoutFiles || batch && running.finishWithoutFiles) throw Object.assign(new Error('这条清理任务正在运行，请等待本次操作结束。'), {status:409});
      if (batch) running.batch = true;
      if (retry) running.manualRetry = true;
      if (keepRetained) running.keepRetained = true;
      return running;
    }
    if (retry && !this.store.get("SELECT id FROM sessions WHERE id=? AND deleted_at<>'' AND purge_started_at<>''",id)) {
      return {accepted:{accepted:true,pending:false,id},done:Promise.resolve({ok:true,pending:false,id})};
    }
    const newlyConfirmed = !finishWithoutFiles && !batch && this.store.confirmDeletion(id);
    const task = { control: new DeletionControl({ idleMs: this.idleMs }), attempt: 1, batch, finishWithoutFiles,
      accepted: { accepted: true, pending: true, id }, keepRetained, manualRetry: retry, done: null };
    this.tasks.set(id, task);
    const work = finishWithoutFiles ? this.store.finishCleanupWithoutFiles(id, {control:task.control}) : this.run(id, task, newlyConfirmed);
    task.done = work.finally(() => { this.tasks.delete(id); task.control.close(); });
    // Background submissions have no waiting HTTP handler to observe failure.
    task.done.catch(() => {});
    return task;
  }
  async delete(id, { signal,...options } = {}) {
    const running=this.has(id);
    const task = this.start(id,options);
    if (running || !task.control) return task.accepted;
    const abort = () => task.control.stop();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try { return await task.control.respond(task.done); }
    finally { signal?.removeEventListener('abort', abort); }
  }
  async run(id, task, newlyConfirmed) {
    for (;;) {
      const { keepRetained, manualRetry, batch } = task;
      try {
        const result = await this.remove(id, task.control, keepRetained, manualRetry, newlyConfirmed, batch);
        if (result.pending && (task.keepRetained && !keepRetained || task.batch && !batch)) continue;
        return result;
      }
      catch (error) {
        if (error.code==='CLEANUP_BATCH' && !batch) {task.batch=true;continue;}
        if (task.batch && !batch && !task.control.signal.aborted) continue;
        if (error.code === 'CLEANUP_RELOCATED' && !manualRetry && task.manualRetry) continue;
        const phase = task.control.phase || 'resources';
        this.store.run('UPDATE sessions SET purge_error=? WHERE id=?', `${error.message}（${task.control.detail || phase}）`, id);
        this.store.diagnostics?.record('素材删除',`素材 ${id}；阶段 ${phase}；重试 ${task.attempt}；${error.code||'DELETE_FAILED'}：${error.message}`,{level:'警告'});
        // Only retry once promptly, after every issued operation has settled.
        // Further attempts use durable, rate-limited maintenance (also after restart).
        if (this.closed || error.code !== 'DELETION_STOPPED' || task.attempt >= 2) throw error;
        await new Promise(resolve => setTimeout(resolve, this.retryMs));
        if (this.closed) throw error;
        task.control.close(); task.control = new DeletionControl({ idleMs: this.idleMs }); task.attempt++;
      } finally { newlyConfirmed = false; }
    }
  }
  async remove(id, control, keepRetained, manualRetry, newlyConfirmed, batch) {
    const { store, storage, waveform, media, density } = this;
    const resources = [
      ['素材整理', storage, () => storage.blockSession(id)],
      ['音频波形', waveform, () => waveform.cancelSession(id)],
      ['视频预览与信息读取', media, () => media.cancelPreviews(id)],
      ['弹幕预处理', store.preparation, () => store.preparation.cancelSession(id)],
      ['缓存读取', store.renderCache, () => store.renderCache.cancelSession(id)]
    ].filter(([, owner]) => owner);
    const pending = new Set(resources.map(([name]) => name));
    const stopped = new Set();
    control.stage('resources', [...pending].join('、'));
    const checkLocation = store.cleanupNeedsLocationCheck(id,control);
    try {
      const stopping = resources.map(async ([name, owner, stop]) => {
        // A fresh confirmation stops its live readers immediately. Producers
        // that discard files, and all resources of an older task, wait for the disk check.
        if ((!newlyConfirmed || (owner !== waveform && owner !== media)) && await checkLocation) return;
        control.check();
        stopped.add(owner);
        try { await stop(); } finally {
          pending.delete(name);
          if (!control.signal.aborted) { control.detail = [...pending].join('、'); control.progress(); }
        }
      });
      const [location,...results] = await Promise.allSettled([checkLocation,...stopping]);
      control.check();
      if (location.status === 'rejected') throw location.reason;
      const failed = results.find(result => result.status === 'rejected'); if (failed) throw failed.reason;
      if (location.value) return await store.deleteSession(id, true, {control, keepRetained, manualRetry, locationCheckOnly:true,newlyConfirmed,batch});
      return await store.deleteSession(id, true, { control, resourcesStopped: true, keepRetained, manualRetry,newlyConfirmed,batch });
    } finally {
      density.drop(id);
      for (const owner of stopped) owner.allowSession(id);
    }
  }
  async close() {
    this.closed = true;
    const tasks = [...this.tasks.values()];
    for (const task of tasks) task.control.stop();
    await Promise.allSettled(tasks.map(task => task.done));
  }
}

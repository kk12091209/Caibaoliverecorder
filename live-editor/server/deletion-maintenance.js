import { retryDeferredCleanup } from './deferred-cleanup.js';
import { invalidCleanupReceipt } from './retained-files.js';

// Only resume deletions the user already confirmed. Never sweep unreferenced
// originals/chunks: missing database rows are not proof that footage is trash.
export class DeletionMaintenance {
  constructor(store, { remove, busy = () => false, now = Date.now, interval = 60000 } = {}) {
    this.store = store; this.remove = remove || ((id,options) => store.deleteSession(id, true, options));
    this.busy = busy; this.now = now; this.interval = interval; this.next = 0;
    this.running = null; this.closed = false; this.lastError = '';
  }
  tick() {
    if (this.running) return this.running;
    if (this.closed || this.busy() || this.now() < this.next) return Promise.resolve();
    this.next = this.now() + this.interval;
    this.running = this.sweep().finally(() => { this.running = null; });
    return this.running;
  }
  async sweep() {
    const pending = this.store.all(`SELECT s.id,b.session AS batch,0 AS publication,s.purge_started_at AS requested FROM sessions s
      LEFT JOIN cleanup_batch_requests b ON b.session=s.id WHERE s.deleted_at<>'' AND s.purge_started_at<>''
      UNION ALL SELECT session,NULL,1,requested FROM publication_cleanup_waits ORDER BY requested`);
    for (const { id, batch, publication } of pending) {
      if (this.closed || this.busy()) return;
      if (invalidCleanupReceipt(this.store,id)) continue;
      try { await this.remove(id,{batch:!!batch,...(publication && {afterPublication:true})}); }
      catch (error) {
        this.lastError = error.message;
        this.store.run('UPDATE sessions SET purge_error=? WHERE id=?',error.message,id);
      }
    }
    if (this.closed || this.busy()) return;
    const recovered=await retryDeferredCleanup(this.store,{shouldStop:()=>this.closed || this.busy()});
    if (recovered.deletedFiles || recovered.missingFiles || recovered.retained.length) {
      this.store.diagnostics?.record('素材删除',`原盘补清：删除 ${recovered.deletedFiles} 个文件，合计 ${recovered.freedBytes} 字节，已不存在 ${recovered.missingFiles} 个，保留 ${recovered.retained.length} 个。`);
    }
    if (!this.closed && !this.busy()) this.reclaimEmptyDatabase();
  }
  reclaimEmptyDatabase() {
    const store = this.store;
    if (store.deletions?.size || store.get('SELECT id FROM sessions LIMIT 1') || store.get("SELECT id FROM jobs WHERE status IN ('queued','running','finalizing','saving','save_failed','cancelling') LIMIT 1")) return;
    const free = store.get('PRAGMA freelist_count').freelist_count * store.get('PRAGMA page_size').page_size;
    // SQLite otherwise reuses freed pages without returning disk space. Only
    // compact an idle, completely empty material library, not on each deletion.
    if (free >= 1024 * 1024) store.db.exec('VACUUM');
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
  close() { this.closed = true; return this.running || Promise.resolve(); }
}

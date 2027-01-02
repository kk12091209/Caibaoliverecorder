import {recordingPlatform} from './recording-origins.js';
import {platformLabel} from '../shared/platforms.js';
import {PreparationReconciliation} from './preparation-reconciliation.js';
import {LivePreparationPolicy} from './live-preparation-policy.js';
import {LiveIdleCompletion} from './live-idle-completion.js';
import {within} from './live-system-resources.js';
import {liveWaitLabels, recoveryLabel, reportTrial, sampleLiveWait} from './live-preparation-report.js';
import {cacheWarningSnapshot} from './preparation-cache-warning.js';

const ACTIVE = new Set(['recording', 'waiting', 'finishing', 'importing']);
const checkedRange = range => range.selected !== false;
const interrupted = error => ['AbortError', 'PREP_CANCELLED', 'ABORT_ERR'].includes(error?.name) || ['PREP_CANCELLED', 'ABORT_ERR'].includes(error?.code);
const finite = (value, fallback = 0) => Number.isFinite(value) && value >= 0 ? value : fallback;

// A paced decoder may spend its first seconds seeking to the cut. Measure
// only actual output after that, and use the slower of the sustained and
// recent speeds. A transient burst cannot outrun the admitted input rate.
function liveFrameProgress(active,now){
  const rate=active.live?.pace?.mode==='software'?active.live.pace.readRate:0;
  const seconds=active.token?.blockSeconds;
  const samples=[];
  let first;
  return (frames,total)=>{
    const at=now(),elapsed=at-active.startedAt;
    active.nearEnd=null;
    if(!Number.isInteger(total)||!Number.isInteger(frames)||frames<=0||frames>total||elapsed<0){
      samples.length=0;first=null;return;
    }
    let cost=elapsed/frames;
    if(rate>0&&seconds>0&&!active.token.pressure){
      const last=samples.at(-1);
      if(last&&(at<last.at||at-last.at>1200||frames<=last.frames||total!==last.total)){
        samples.length=0;first=null;
      }
      const sample={at,frames,total};
      first??=sample;
      samples.push(sample);
      while(samples.length>24||samples.length>1&&at-samples[1].at>=1500)samples.shift();
      const recent=samples[0];
      if(samples.length>=3&&at-first.at>=2000&&at-recent.at>=1200){
        cost=Math.max((at-first.at)/(frames-first.frames),(at-recent.at)/(frames-recent.frames),
          seconds*1000/(total*rate));
      }
    }
    if(frames>=total*.8&&cost*(total-frames)<=1800)active.nearEnd=at;
  };
}

// Scheduling only: render plans, fingerprints, immutable files and disk limits
// belong to Media/RenderCache. User export jobs are never modified here.
export class BackgroundPreparation {
  constructor(store, media, { busyReason = () => '', now = Date.now, pollMs = 1000, idleGraceMs = 3000, enabled = true, reconciliationOptions, liveOptions = {} } = {}) {
    this.store = store; this.media = media; this.busyReason = busyReason; this.now = now;
    this.pollMs = Math.max(10, finite(pollMs, 1000)); this.idleGraceMs = finite(idleGraceMs, 3000);
    this.closed = false; this.started = false; this.timer = null; this.wakeTimer = null; this.active = null;
    this.blocked = new Map(); this.changing = new Map(); this.foregroundHolds = 0; this.idleSince = null; this.notBefore = 0;
    this.lastError = ''; this.closing = null;
    this.continuing = null; this.interruption = null;
    this.liveContext = liveOptions.context || (() => ({}));
    this.livePolicy = liveOptions.policy || new LivePreparationPolicy({now});
    const liveSaved = store.setting('livePreparationEnabled');
    this.liveEnabled = typeof liveSaved === 'boolean' ? liveSaved : liveOptions.enabled === true;
    this.liveFullWhenEmpty = store.setting('liveFullWhenEmpty') === true;
    this.liveReports=new Map();
    this.emptyLiveReasons=new Map();
    if (typeof liveSaved !== 'boolean') store.setting('livePreparationEnabled', this.liveEnabled);
    this.liveState = {active:false,reason:this.liveEnabled ? 'idle' : 'disabled',sessionId:null};
    store.db.exec(`CREATE TABLE IF NOT EXISTS preparation_seen(
      session TEXT PRIMARY KEY REFERENCES sessions(id),eligible INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS preparation_jobs(
      session TEXT PRIMARY KEY REFERENCES sessions(id),status TEXT NOT NULL DEFAULT 'queued',
      prepared_seconds REAL NOT NULL DEFAULT 0,total_seconds REAL NOT NULL DEFAULT 0,bytes REAL NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',error TEXT NOT NULL DEFAULT '',updated TEXT NOT NULL DEFAULT '',
      paused INTEGER NOT NULL DEFAULT 0,next_retry REAL NOT NULL DEFAULT 0,generation INTEGER NOT NULL DEFAULT 0,
      live_next_source_seconds REAL, scope TEXT NOT NULL DEFAULT 'selection', selection_revision INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS preparation_status_session ON preparation_jobs(status,session);`);
    // NULL is ordinary idle scheduling; zero is a live metadata wait; a
    // positive value is the media-time boundary of the next useful live check.
    const columns = new Set(store.all('PRAGMA table_info(preparation_jobs)').map(column => column.name));
    store.transaction(() => {
      if (!columns.has('live_next_source_seconds')) store.db.exec('ALTER TABLE preparation_jobs ADD COLUMN live_next_source_seconds REAL');
      if (!columns.has('live_auto')) store.db.exec('ALTER TABLE preparation_jobs ADD COLUMN live_auto INTEGER NOT NULL DEFAULT 0');
      if (!columns.has('scope')) store.db.exec("ALTER TABLE preparation_jobs ADD COLUMN scope TEXT NOT NULL DEFAULT 'selection'");
      // Legacy jobs have no persisted full-session opt-in. Re-evaluate their
      // saved selections once, without deleting any previously rendered blocks.
      if (!columns.has('selection_revision')) store.db.exec('ALTER TABLE preparation_jobs ADD COLUMN selection_revision INTEGER NOT NULL DEFAULT -1');
    });
    store.db.exec('CREATE INDEX IF NOT EXISTS preparation_auto_live_ids ON preparation_jobs(session) WHERE live_auto=1');
    const saved = store.setting('backgroundPreparationEnabled');
    this.enabled = typeof saved === 'boolean' ? saved : enabled !== false;
    if (typeof saved !== 'boolean') store.setting('backgroundPreparationEnabled', this.enabled);
    store.run("UPDATE preparation_jobs SET status=CASE WHEN paused=1 THEN 'paused' ELSE 'queued' END,reason=CASE WHEN paused=1 THEN 'user' ELSE '' END WHERE status='preparing'");
    // Retired quota waits must not strand old jobs after upgrading. Explicit
    // user pauses and real disk-space waits retain their existing behavior.
    // 0.3.7 used the generic 'space' reason with an infinite retry deadline
    // for quota waits. A real disk-space wait has a finite retry deadline.
    if (media.renderCache?.maxBytes === Infinity) store.run("UPDATE preparation_jobs SET status=?,reason=?,error='',next_retry=0,live_next_source_seconds=NULL WHERE paused=0 AND status IN ('waiting','queued') AND (reason='capacity' OR (reason='space' AND next_retry=?))", this.enabled ? 'queued' : 'waiting', this.enabled ? '' : 'disabled', Number.MAX_SAFE_INTEGER);
    const first = store.setting('backgroundPreparationBaselineEstablished') !== true;
    store.transaction(() => {
      this.discover(first);
      const staleSelections = store.all(`SELECT s.id,p.session AS job FROM sessions s
        LEFT JOIN preparation_jobs p ON p.session=s.id LEFT JOIN edits e ON e.session=s.id
        WHERE s.deleted_at='' AND ((p.session IS NULL AND CASE WHEN json_valid(e.data)
          THEN json_array_length(e.data,'$.ranges')>0 ELSE 0 END) OR
          (p.scope='selection' AND p.selection_revision!=COALESCE(e.revision,0)))`);
      for (const {id,job} of staleSelections) {
        const edit = store.edit(id);
        if (job || edit.ranges.some(checkedRange)) this.writeTarget(id, 'selection', {edit, reset:true});
      }
      if (first) store.setting('backgroundPreparationBaselineEstablished', true);
    });
    this.reconciliation=new PreparationReconciliation(this,reconciliationOptions);
    this.idleCompletion=new LiveIdleCompletion(this);
  }
  stamp() { return new Date(this.now()).toISOString(); }
  ensureOpen() { if (this.closed) throw new Error('后台预处理服务已关闭。'); }
  session(id) { const session = this.store.session(id); if (!session) throw new Error('素材不存在或已经删除。'); return session; }
  snapshot() { return this.status(); }
  // Reuse the scheduler's last writer reading. An optional timeline request
  // must not reset event-loop sampling or independently wake the encoder.
  canReadFrame(id){
    const sample=this.lastFrameWindow,now=this.now();
    return !!sample&&this.liveState.sessionId===id&&sample.id===id&&!this.closed&&this.enabled&&
      this.liveEnabled&&!this.active&&within(now-sample.at,1500);
  }
  status(id) {
    const columns = 'p.session,p.scope,p.status,p.prepared_seconds AS preparedSeconds,p.total_seconds AS totalSeconds,p.bytes,p.reason,p.error';
    if (id !== undefined) return this.store.get(`SELECT ${columns} FROM preparation_jobs p JOIN sessions s ON s.id=p.session WHERE p.session=? AND s.deleted_at=''`, id) || null;
    const items = this.store.all(`SELECT ${columns} FROM preparation_jobs p JOIN sessions s ON s.id=p.session WHERE s.deleted_at='' ORDER BY s.created DESC,p.session`);
    const item = items.find(row => row.session === this.continuing?.id && row.status === 'queued');
    if (item && this.now() < this.continuing.until) item.status = 'preparing';
    const writer=within(this.now()-this.writerAt,3500)?this.liveState.writer:undefined;
    const strip=this.liveState.sessionId?{frameReady:this.canReadFrame(this.liveState.sessionId)}:{};
    return {cache:cacheWarningSnapshot(this.store,this.media.renderCache?.snapshot()), enabled:this.enabled,
      liveEnabled:this.liveEnabled, liveFullWhenEmpty:this.liveFullWhenEmpty, live:{...this.liveState,...strip,...(this.liveState.writer?{writer}:{}),active:!!this.active?.live,...(this.active?.live?.catchUp?{catchUp:true}:{}),...(this.active?.live?.pace?{mode:this.active.live.pace.mode,readRate:this.active.live.pace.readRate}:{}),
        ...(this.active?.live&&this.active.token?.tempered?{tempered:true}:{})}, items};
  }
  discover(first = false) {
    if (this.closed) return;
    const sessions = this.store.all("SELECT s.id,s.status,s.duration,v.eligible FROM sessions s LEFT JOIN preparation_seen v ON v.session=s.id WHERE s.deleted_at='' AND (v.session IS NULL OR (v.eligible=0 AND s.status IN ('recording','waiting','finishing','importing')))");
    for (const session of sessions) {
      const seen = session.eligible !== null && session.eligible !== undefined;
      const eligible = ACTIVE.has(session.status) || (seen ? !!session.eligible : !first);
      if (session.eligible === null || session.eligible === undefined) this.store.run('INSERT OR IGNORE INTO preparation_seen(session,eligible) VALUES(?,?)', session.id, +eligible);
      else if (ACTIVE.has(session.status) && !session.eligible) this.store.run('UPDATE preparation_seen SET eligible=1 WHERE session=?', session.id);
      if (eligible && !this.row(session.id)) this.writeTarget(session.id, 'selection');
    }
  }
  // Emit once, before restoring the original selection. The export log
  // separately reports how many seconds actually passed its final checks.
  reportLiveTargets(sessions){
    const current=new Set(sessions.map(session=>session.id));
    for(const id of current)if(!this.liveReports.has(id)){
      this.liveReports.set(id,{});
      this.emptyLiveReasons.delete(id);
    }
    for(const [id,report] of this.liveReports){
      if(current.has(id))continue;
      this.liveReports.delete(id);
      const row=this.row(id),source=this.store.session(id);
      if(!row||!source)continue;
      const mode=report.mode==='software'?'软件限速':report.mode==='hardware'?'硬件限速':report.mode?'硬件':'未启动';
      const reason=row.reason==='selection'?'未选择片段':row.paused?'用户暂停':row.reason||row.status;
      // Keep a bounded hint for an immediate export with an empty cache.
      // A later inventory always takes precedence over recording telemetry.
      if(!row.prepared_seconds && this.enabled && this.liveEnabled){
        const hint=row.paused?'paused':row.reason==='selection'?'selection':report.disabledBy?'protected':
          ['space','capacity','disk'].includes(row.reason)?'space':null;
        if(hint)this.emptyLiveReasons.set(id,hint);
        while(this.emptyLiveReasons.size>64)this.emptyLiveReasons.delete(this.emptyLiveReasons.keys().next().value);
      }
      const progress=[
        '平台 '+platformLabel(recordingPlatform(this.store,source)),
        report.peakPending && `取样时待处理最多 ${Math.round(report.peakPending)} 秒`,
        report.catchUpSeconds && `加速任务累计处理 ${Math.round(report.catchUpSeconds)} 秒`,
        report.shorter && `其中缩短间歇的任务处理 ${Math.round(report.shorter)} 秒`,
        report.tempered && `降速续做累计处理 ${Math.round(report.tempered)} 秒`,
        report.temperStopped && '本场已因压力停止降速续做',
        report.pressureStops && `因压力让路 ${report.pressureStops} 次`,
        report.shorterPaused && '本场已因压力停止缩短间歇',
        report.pairedParts && '单段最多合并索引 '+report.pairedParts+' 次',
        report.maxPartSyncMs && '索引完整同步最长 '+Math.ceil(report.maxPartSyncMs)+'ms',
        report.longestWrite && '原片批次最长等待 '+Math.round(report.longestWrite)+'ms',
        report.peakQueued && '接收暂存峰值 '+Math.ceil(report.peakQueued/1024)+' KiB',
        ...Array.from(liveWaitLabels,([key,label])=>report[key]>=500&&`${label}约 ${Math.round(report[key]/1000)} 秒`),
        report.sharedRest>=500 && `编码间歇中约 ${Math.round(report.sharedRest/1000)} 秒与前次编码负载采样重叠`,
        report.disabledBy && `触发保护 ${liveWaitLabels.get(report.disabledBy)??report.disabledBy}`,
        report.incidents?.join('，'),report.startupTrial,report.loopTrial,report.writeTrial,
        report.haltedBy&&report.haltedBy!==report.disabledBy&&'后续停止原因 '+recoveryLabel(report.haltedBy),
        report.observing&&'恢复观察等待 '+recoveryLabel(report.observing),
        report.verifiedLoop&&`已复核空闲主线程延迟 ${report.verifiedLoop} 次`,
        report.loopSeconds&&`主线程恢复后新增处理 ${Math.round(report.loopSeconds)} 秒`,
        report.verifiedIdle&&`已复核空闲写入延迟 ${report.verifiedIdle} 次`,
        report.verifiedPending&&('其中等待后续写入和索引提交确认 '+report.verifiedPending+' 次'),
        report.writerConfirmed&&('已核实录制进程回报延迟 '+report.writerConfirmed+' 次'),
        report.verifiedRecovery&&('持续正常写入和编码后消退 '+report.verifiedRecovery+' 次'),
        report.resumedSeconds && `写入恢复后新增处理 ${Math.round(report.resumedSeconds)} 秒`
      ].filter(Boolean);
      this.store.diagnostics?.record('预处理',
        `录像 ${id}，录制时预处理${this.enabled&&this.liveEnabled?'结束':'关闭'}，${row.scope==='full'?'整场':'选段'}，${mode}，已提前处理 ${Math.round(row.prepared_seconds)} 秒，录像时长 ${Math.round(source.duration)} 秒，${[...progress,`末次状态 ${reason}`].join('，')}`,
        {important:true});
    }
  }
  // A temporary full recording needs an explicit opt-in, either here or in
  // automatic publication. Only a user opt-in can outlive the final flush.
  // A range, pause or manual scope still wins. Published blocks are immutable.
  syncLiveTargets(){
    const allow=this.enabled&&this.liveEnabled;
    const live=new Set(allow?this.media.automaticLiveTargets?.()??[]:[]);
    const sessions=allow&&(this.liveFullWhenEmpty||this.store.diagnostics)?
      this.store.all("SELECT id,status FROM sessions WHERE status IN ('recording','waiting') AND deleted_at=''"):[];
    if(this.store.diagnostics)this.reportLiveTargets(sessions);
    if(allow&&this.liveFullWhenEmpty){
      for(const {id,status} of sessions)if(status==='recording'||this.row(id)?.live_auto===1)live.add(id);
    }
    const previous=this.store.all(`SELECT * FROM preparation_jobs WHERE live_auto=1
      UNION ALL SELECT * FROM preparation_jobs WHERE live_auto=2`);
    for(const row of previous){
      const id=row.session;
      if(live.has(id)&&row.live_auto===1)continue;
      if(!this.available(id))continue;
      if(this.idleCompletion.retain(row))continue;
      if(this.active?.id===id){this.active.reason='source';this.active.controller.abort();}
      this.store.transaction(()=>{
        this.writeTarget(id,'selection',{reset:true});
        this.store.run('UPDATE preparation_jobs SET live_auto=0 WHERE session=?',id);
      });
    }
    this.idleCompletion.remember(sessions,allow&&this.liveFullWhenEmpty);
    for(const id of live){
      const row=this.row(id);
      if(!row||row.scope!=='selection'||row.reason!=='selection'||row.paused||row.live_auto===-1||!this.available(id))continue;
      this.store.transaction(()=>{
        this.writeTarget(id,'full',{reset:true});
        this.store.run('UPDATE preparation_jobs SET live_auto=1 WHERE session=?',id);
      });
    }
  }
  start() {
    if (this.closed || this.started) return;
    this.started = true;
    this.timer = setInterval(() => { void this.tick().catch(error => { this.lastError = error.message; }); }, this.pollMs);
    this.timer.unref?.(); this.wake();
  }
  wake() {
    if (!this.started || this.closed || this.wakeTimer) return;
    this.wakeTimer = setImmediate(() => {
      this.wakeTimer = null;
      if (!this.closed) void this.tick().catch(error => { this.lastError = error.message; });
    });
    this.wakeTimer.unref?.();
  }
  gate() {
    if (!this.enabled) return 'disabled';
    if (this.foregroundHolds) return 'foreground';
    const reason = this.busyReason();
    if (reason) return typeof reason === 'string' ? reason : 'foreground';
    if (this.media.hasForegroundWork?.({includeInteractive:false})) return 'foreground';
    return '';
  }
  row(id) { return this.store.get('SELECT * FROM preparation_jobs WHERE session=?', id); }
  prioritizeAutomaticExport(id = null) {
    if (!id) {
      this.automaticExportPriority = null;
      return false;
    }
    if (!this.started || !this.enabled || !this.available(id)) return false;
    const sources = this.store.sources(id);
    if (!sources.length || sources.some(source => source.error)) return false;
    const row = this.row(id);
    // Automatic publication can export directly. Only a full-session job
    // requested for this material can accelerate the entire export.
    if (row?.scope !== 'full' || row.live_auto || row.paused || !['queued', 'waiting', 'preparing'].includes(row.status) ||
      (row.next_retry > this.now() && row.live_next_source_seconds === null)) return false;
    this.automaticExportPriority = id;
    this.wake();
    return true;
  }
  reconcileExports() { return this.reconciliation.tick(); }
  available(id) { return !this.closed && !this.blocked.has(id) && !this.changing.has(id) && !this.store.deletions?.has(id) && !!this.store.session(id); }
  waitRows(reason, preserveActive = false) {
    this.store.run("UPDATE preparation_jobs SET status='waiting',reason=?,updated=? WHERE paused=0 AND status IN ('queued','preparing','waiting') AND reason NOT IN ('selection','capacity','disk','space','space-check') AND (status!='waiting' OR reason!=?) AND session!=?", reason, this.stamp(), reason, preserveActive ? this.active?.id || '' : '');
  }
  interrupt(reason, id) {
    const active = this.active;
    if (active && (id === undefined || active.id === id)) {
      if (!active.controller.signal.aborted) {
        active.reason = reason;
        this.continuing = null;
        this.interruption = {id:active.id, reason, at:this.now()};
        this.store.diagnostics?.record('预处理', `录像 ${active.id}；让位 ${reason}`, {important:true});
        active.controller.abort();
      }
      return active.done;
    }
    return Promise.resolve();
  }
  // During natural stop, an almost finished unit can settle alongside the
  // last index flush. No new unit starts. It may never hold a preview, an
  // unrelated export, an explicit stop request or another writer.
  finishLiveUnit(active,forExport=false) {
    if(!active?.live||active.controller.signal.aborted||this.closed||!this.enabled||!this.liveEnabled||
        !this.available(active.id)||this.media.isRecording?.()||
        this.store.get("SELECT 1 FROM sessions WHERE deleted_at='' AND status IN ('recording','waiting') LIMIT 1"))return false;
    if(!forExport&&!active.exportConsumers?.size){
      try{
        const gate=this.gate();
        if((gate&&gate!=='indexing')||this.media.hasForegroundWork?.({includeInteractive:true}))return false;
      }catch{return false;}
    }
    const at=this.now();
    if(active.finishTimer)return at<active.finishBy;
    if(!Number.isFinite(active.nearEnd)||at<active.nearEnd||at-active.nearEnd>1200)return false;
    active.finishBy=at+2000;
    active.finishTimer=setTimeout(()=>{
      if(this.active===active&&!active.controller.signal.aborted){
        active.reason='source';active.controller.abort();
      }
    },2000);
    active.finishTimer.unref?.();
    return true;
  }
  async tick() {
    if (this.closed) return;
    this.discover();
    if(this.active?.live&&['finishing','finished'].includes(this.store.session(this.active.id)?.status)){
      if(this.finishLiveUnit(this.active))return this.active.done;
      const stopped=this.interrupt('source');
      this.syncLiveTargets();return stopped;
    }
    this.syncLiveTargets();
    let reason;
    try { reason = this.gate(); }
    catch (error) { this.lastError = error.message; reason = 'foreground'; }
    // Only the selected, finalized automatic-post material can use this
    // admission path. Ordinary idle preparation retains its original gate.
    const automatic = ['recording', 'indexing'].includes(reason) && this.automaticExportPriority &&
      this.media.canStartAutomaticMedia?.() ? this.automaticExportPriority : null;
    if (reason === 'recording' && this.liveEnabled && !automatic &&
        this.store.get(`SELECT 1 FROM preparation_jobs p JOIN sessions s ON s.id=p.session
          WHERE s.status='recording' AND s.deleted_at='' AND p.paused=0 AND p.reason!='selection'
            AND p.status IN ('queued','waiting','preparing') LIMIT 1`)) return this.tickLive();
    if (automatic && this.active && (this.active.id !== automatic || this.active.parallelWhileIdle)) {
      return this.interrupt('recording');
    }
    if(!reason&&this.active?.completion&&!this.active.exportConsumers?.size){
      const active=this.active;
      reason=await this.idleCompletion.hold(active.id,true);
      if(this.closed||active!==this.active)return;
      reason=this.gate()||reason;
    }
    if (reason === 'compaction' && this.active && !this.active.live && !this.active.completion) {
      // Storage work already holding its source can settle while this batch finishes.
      this.waitRows(reason, true);
      return this.active.done;
    }
    if (reason && !automatic) {
      this.liveState = {active:false,sessionId:this.active?.live ? this.active.id : null,reason};
      // An explicit export consumer owns only this currently running batch.
      // Recording, invalidation, user pause and shutdown still cancel it.
      if(this.active?.exportConsumers?.size&&['foreground','export'].includes(reason)&&this.media.isRecording?.()!==true){
        this.waitRows(reason,true);return this.reconcileExports();
      }
      this.idleSince = null; this.waitRows(reason);
      // Recognition of an already saved export does no encoding and should
      // also settle stale errors while the user is previewing another video.
      return Promise.all([this.interrupt(reason),this.reconcileExports()]);
    }
    this.liveState = {active:!!this.active?.live,sessionId:this.active?.live ? this.active.id : null,reason:this.liveEnabled ? 'idle' : 'disabled'};
    await this.reconcileExports();
    if(this.closed)return;
    if (this.active) return this.active.done;
    const now = this.now();
    this.idleSince ??= now;
    if (now < this.notBefore || now - this.idleSince < this.idleGraceMs) { this.waitRows('idle'); return; }
    // Continue a partially prepared material before starting another one. The
    // preference survives restarts and avoids alternating large plans evicting
    // each other's blocks under the shared cache budget. Paused/backoff rows
    // remain excluded, so they never prevent other materials from progressing.
    const candidates = this.store.all(`SELECT * FROM preparation_jobs WHERE paused=0 AND reason!='selection' AND status IN ('queued','waiting')
      AND (next_retry<=? OR live_next_source_seconds IS NOT NULL)
      ORDER BY CASE WHEN session=? THEN 0 ELSE 1 END,prepared_seconds DESC,updated,session`,
    now, this.automaticExportPriority ?? '');
    for (const row of candidates) {
      if ((automatic && row.session !== automatic) || !this.available(row.session)) continue;
      const completion=row.live_auto===2;
      if(completion){
        const hold=await this.idleCompletion.hold(row.session);
        if(this.closed||this.active||this.gate())return this.active?.done;
        if(!this.available(row.session))continue;
        if(hold){
          this.store.run("UPDATE preparation_jobs SET status='waiting',reason=? WHERE session=? AND generation=? AND live_auto=2 AND paused=0 AND status IN ('queued','waiting') AND reason!=?",hold,row.session,row.generation,hold);
          continue;
        }
      }
      const session = this.store.session(row.session), sources = this.store.sources(row.session);
      if (session.status !== 'finished' || !sources.length || sources.some(source => source.closed !== 2 || source.error)) {
        this.store.run("UPDATE preparation_jobs SET status='waiting',reason='source' WHERE session=?", row.session); continue;
      }
      // A newly queued item must be checked even if history spans many batches.
      await this.reconciliation.check(row.session);
      const currentGate=this.gate();
      if(this.closed||this.active||currentGate&&!(automatic===this.automaticExportPriority&&
        ['recording','indexing'].includes(currentGate)&&this.media.canStartAutomaticMedia?.()))return this.active?.done;
      const current = this.row(row.session);
      if (!this.available(row.session) || current?.generation !== row.generation || current.reason === 'selection' ||
          current.paused||current.live_auto!==row.live_auto||!['queued','waiting'].includes(current.status)) continue;
      if(completion&&(this.idleCompletion.busy(row.session)||this.now()<this.notBefore||this.idleSince===null||
          !this.idleCompletion.retain(current)))continue;
      const active = { id: row.session, completion, automatic: row.session===this.automaticExportPriority, generation: row.generation, controller: new AbortController(), reason: '', done: null };
      if (this.interruption?.id === active.id) {
        const {reason,at} = this.interruption;
        this.store.diagnostics?.record('预处理', `录像 ${active.id}；从 ${reason} 恢复；等待 ${Math.max(0,this.now()-at)} ms`, {important:true});
        this.interruption = null;
      } else if (this.continuing?.id !== active.id) {
        this.store.diagnostics?.record('预处理', `录像 ${active.id}；开始处理；已经缓存 ${Math.round(row.prepared_seconds)} 秒`);
      }
      this.continuing = null;
      active.parallelWhileIdle = active.automatic && !this.media.isRecording?.() && !!this.media.idlePolicy;
      this.active = active;
      this.store.run("UPDATE preparation_jobs SET status='preparing',reason='',error='',live_next_source_seconds=NULL,updated=? WHERE session=?", this.stamp(), row.session);
      active.done = Promise.resolve().then(() => this.perform(active)).finally(() => {
        if (this.active === active) this.active = null;
        // A following block gets a new event-loop turn; foreground requests can
        // claim the service before another decoder is launched.
        this.wake();
      });
      return active.done;
    }
  }
  async tickLive() {
    const poll=this.livePoll={};
    let context, decision;
    try {
      context = await this.liveContext();
      if(this.closed||this.livePoll!==poll)return;
      context = {...context,recordingIdentity:context?.recordingIdentity || context?.sessionId,
        foreground:!!context?.foreground || this.foregroundHolds > 0 || !!this.media.hasForegroundWork?.({includeInteractive:true})};
      if(context.sessionId)context.generation=this.row(context.sessionId)?.generation;
      decision = await this.livePolicy.evaluate(context);
    } catch(error) {
      this.lastError=error.message;decision={allowed:false,urgent:true,reason:'resources-unknown'};
    }
    if(this.closed||this.livePoll!==poll)return;
    const currentGate=this.gate();
    if(currentGate!=='recording'||!this.liveEnabled){
      if(currentGate)return Promise.all([this.interrupt(currentGate),this.reconcileExports()]);
      return;
    }
    const id=context?.sessionId, session=id && this.store.session(id);
    const valid=!!id && session?.status==='recording' && context.recordingCount===1 && this.available(id);
    if(!valid)decision={allowed:false,urgent:true,reason:'recording'};
    if(valid)sampleLiveWait(this.liveReports.get(id),decision,this.now(),context.ioProgress);
    const reason=decision.reason || (decision.allowed ? '' : 'recording');
    const recovery=this.active?.token?.writeTrial?'trial':decision.writeRecovery;
    const writer=valid&&context.recordingHealthy===true&&context.recordingState==='healthy'&&
      typeof context.recordingWriteHealthy==='boolean'
      ? context.recordingWriteHealthy===true?'healthy':context.writeLatencyMs<=500&&context.indexWriteLatencyMs>500?'index':'slow'
      : 'observing';
    this.writerAt=valid?context.writerCheckedAt:undefined;
    if(this.liveState.sessionId!==id)this.liveBlock=null;
    if(decision.blockSeconds)this.liveBlock=decision.blockSeconds;
    this.lastFrameWindow=writer==='healthy'&&context.sourceReady===true&&context.writerAdvancedAt!=null&&
      within(context.writerCheckedAt-context.writerAdvancedAt,1000)&&within(context.writeLatencyMs,80)&&
      within(context.indexWriteLatencyMs,100)&&within(context.loopDelayMs,75)&&context.indexPending===false&&
      !decision.disabledBy&&!recovery&&['ready','work-budget','tail','source-not-ready'].includes(reason)
      ? {id,at:context.writerCheckedAt} : null;
    this.liveState={active:!!this.active?.live,sessionId:id || null,reason,budgetMs:decision.budgetMs,usedMs:decision.usedMs,
      retryAfterMs:decision.retryAfterMs,writer,blockSeconds:this.liveBlock,tailSeconds:decision.tailSeconds,
      ...(recovery?{writeRecovery:recovery}:{})};
    this.idleSince=null;
    // Admission belongs to this exact live session. It never opens an idle
    // material, or an ordinary background process, while recording is active.
    if(this.active && (!this.active.live || this.active.id!==id)) {
      this.waitRows('recording');return Promise.all([this.interrupt('recording'),this.reconcileExports()]);
    }
    if(!decision.allowed) {
      this.waitRows(reason,!decision.urgent);
      if(decision.urgent)return Promise.all([this.interrupt(reason),this.reconcileExports()]);
      await this.reconcileExports();
      return this.active?.done;
    }
    await this.reconcileExports();
    if(this.closed||this.livePoll!==poll||!this.liveEnabled||this.gate()!=='recording')return;
    if(this.active)return this.active.done;
    if(this.now()<this.notBefore||this.media.hasForegroundWork?.({includeInteractive:true})){
      this.liveState.reason='foreground';this.waitRows('foreground');return;
    }
    const row=this.row(id);
    const currentSession=this.store.session(id);
    if(!this.available(id)||currentSession?.status!=='recording'||!row||row.paused||row.reason==='selection'||!['queued','waiting'].includes(row.status))return;
    if(row.next_retry>this.now()||finite(row.live_next_source_seconds)>finite(currentSession.duration)){
      this.liveState.reason=finite(row.live_next_source_seconds)>finite(currentSession.duration)?'tail':row.reason||'metadata';
      return;
    }
    // Reconciliation and resource reads may both yield. Check for a new
    // room, changed edit or reconnected writer immediately before launch.
    if(context.generation!==row.generation||currentSession.error)return;
    if(this.store.get("SELECT 1 FROM sessions WHERE id!=? AND deleted_at='' AND status IN ('recording','waiting') LIMIT 1",id)){
      this.liveState.reason='single-recording-required';return;
    }
    if(context.writerSource!==undefined){
      const open=this.store.all('SELECT id,error FROM sources WHERE session=? AND closed=0 LIMIT 2',id);
      if(open.length!==1||open[0].id!==context.writerSource||open[0].error){
        this.liveState.reason='recording-observation';return;
      }
    }
    const token=this.livePolicy.start(context.recordingIdentity);
    if(!token)return;
    const report=this.liveReports.get(id);
    if(report)report.mode=decision.pace?.mode??'normal';
    const active={id,generation:row.generation,controller:new AbortController(),reason:'',done:null,
      live:{tailSeconds:finite(decision.tailSeconds,90),...(decision.pace?{pace:decision.pace}:{}),
        ...(decision.catchUp?{catchUp:true}:{}),...(decision.blockSeconds===30?{blockSeconds:30}:{})},token,startedAt:this.now()};
    this.active=active;
    if(token.writeTrial)this.liveState.writeRecovery='trial';
    this.store.run("UPDATE preparation_jobs SET status='preparing',reason='',error='',live_next_source_seconds=NULL,updated=? WHERE session=?",this.stamp(),id);
    active.done=Promise.resolve().then(()=>this.perform(active)).finally(()=>{
      clearTimeout(active.finishTimer);
      if(this.active===active)this.active=null;
      this.wake();
    });
    return active.done;
  }
  current(active) {
    if (!this.available(active.id)) return null;
    const row = this.row(active.id);
    return row && row.generation === active.generation ? row : null;
  }
  progress(active, result) {
    const row = this.current(active);
    if (!row || row.paused || active.controller.signal.aborted) return;
    const total = finite(result?.totalSeconds, row.total_seconds);
    const prepared = Math.min(total, finite(result?.preparedSeconds, row.prepared_seconds));
    this.store.run('UPDATE preparation_jobs SET prepared_seconds=?,total_seconds=?,bytes=?,updated=? WHERE session=? AND generation=?',
      prepared, total, finite(result?.bytes, row.bytes), this.stamp(), active.id, active.generation);
  }
  async perform(active) {
    let outcome='interrupted',feedback;
    try {
      const target = this.current(active);
      if (active.controller.signal.aborted || !target) return;
      const ranges = target.scope === 'full' ? undefined : this.store.edit(active.id).ranges.filter(checkedRange).map(({start,end}) => ({start,end}));
      if (ranges?.length === 0) {
        this.writeTarget(active.id, 'selection', {reset:true});
        return;
      }
      const onLiveFrames=liveFrameProgress(active,this.now);
      const result = await this.media.prepareNext(active.id, { signal: active.controller.signal, automatic: active.automatic, ranges,
        ...(active.live ? {live:active.live,onLiveFrames} : {}), onProgress: value => this.progress(active, value) });
      if (active.controller.signal.aborted) throw Object.assign(new Error('后台预处理已让出资源。'), { code: 'PREP_CANCELLED' });
      const row = this.current(active); if (!row || row.paused) return;
      if (!result || typeof result.done !== 'boolean') throw new Error('后台预处理没有返回有效状态。');
      // Waiting for a chat/index watermark tells us nothing new about the
      // previously confirmed prefix. A real edit resets its generation.
      if(!(active.live&&!result.stale&&['metadata','layout-budget'].includes(result.waiting)&&!result.preparedSeconds))
        this.progress(active, result);
      if(result.patchCount>0)this.store.diagnostics?.record('预处理',
        `录像 ${active.id}，局部更新 ${result.patchCount} 块弹幕，本批重画 ${Math.round(result.patchSeconds*1000)/1000} 秒`,{important:true});
      // Only a published render counts. Cache hits, tail checks and an
      // interrupted generation must never unlock a higher work allowance.
      if(active.live&&result.performance?.stages?.render?.count>0&&result.completedSeconds>0){
        feedback={completedSeconds:result.completedSeconds,pendingSeconds:result.pendingSeconds};
        const report=this.liveReports.get(active.id);
        if(report){
          report.peakPending=Math.max(report.peakPending||0,finite(result.pendingSeconds));
          if(active.live.catchUp)report.catchUpSeconds=(report.catchUpSeconds||0)+result.completedSeconds;
          if(active.token.shortened)report.shorter=(report.shorter||0)+result.completedSeconds;
          if(active.token.tempered)report.tempered=(report.tempered||0)+result.completedSeconds;
          if(report.resumedSeconds!=null)report.resumedSeconds+=result.completedSeconds;
          if(report.loopSeconds!=null)report.loopSeconds+=result.completedSeconds;
        }
      }
      if(active.live&&!feedback&&(active.token.loopTrial||active.token.writeTrial||active.token.startupTrial))
        active.token.noBlock=result.stale?'source':result.waiting||'cache-hit';
      outcome='success';
      if (!active.live) {
        if (result.done) {
          const phase=active.completion?'停录后空闲补处理完成':'已完成';
          this.store.diagnostics?.record('预处理', `录像 ${active.id}；${phase}；缓存 ${Math.round(result.preparedSeconds || 0)} 秒`, {important:true});
        } else this.continuing = {id:active.id, until:this.now()+Math.max(1000,this.pollMs)};
      }
      // Live completion is only a stable-prefix checkpoint, never a finished
      // material. The idle path still verifies and prepares the final tail.
      const waiting=active.live && result.waiting;
      const waitReason=waiting ? result.reason || (typeof result.waiting==='string' ? result.waiting : 'source') : '';
      // Tail deadlines are computed when the plan is sampled, before the
      // render. Do not add a second wait for time spent encoding the block.
      // The source watermark, duty cycle and metadata checks still apply.
      const spent=waitReason==='tail'&&result.nextEligibleAt>0?Math.max(0,this.now()-active.startedAt):0;
      const retryMs=waiting ? Math.min(30000,Math.max(1000,finite(result.retryAfterMs,waitReason==='tail'?30000:10000)-spent)) : 0;
      this.store.run('UPDATE preparation_jobs SET status=?,reason=?,error=?,next_retry=?,live_next_source_seconds=?,updated=? WHERE session=? AND generation=?', waiting ? 'waiting' : !active.live && result.done ? 'ready' : 'queued', waitReason, '', waiting ? this.now()+retryMs : 0, waiting ? waitReason==='tail' ? finite(result.nextEligibleAt) : 0 : null, this.stamp(), active.id, active.generation);
    } catch (error) {
      const row = this.current(active); if (!row || row.paused) return;
      if (active.controller.signal.aborted || interrupted(error)) {
        this.idleSince = null;
        this.store.run("UPDATE preparation_jobs SET status='waiting',reason=?,updated=? WHERE session=? AND generation=?", active.reason || 'foreground', this.stamp(), active.id, active.generation);
      } else if (error?.code === 'PREP_SPACE') {
        outcome='failure';
        // A plan larger than the cache budget cannot recover by waiting. Keep
        // it parked until an explicit retry, otherwise another material can
        // evict its blocks and start an endless overnight rebuild cycle.
        const retry = error.capacity === true ? Number.MAX_SAFE_INTEGER : this.now() + 30000;
        this.store.run("UPDATE preparation_jobs SET status='waiting',reason=?,error=?,next_retry=?,updated=? WHERE session=? AND generation=?", error.spaceReason || (error.capacity?'capacity':'space'), error.message || '磁盘空间不足，后台预处理已暂停。', retry, this.stamp(), active.id, active.generation);
      } else {
        outcome='failure';
        // Unexpected renderer/storage errors require an explicit retry or a
        // changed edit. Do not repeatedly re-encode a broken input in a loop.
        if(active.live)this.store.run("UPDATE preparation_jobs SET status='waiting',reason='live-error',error=?,next_retry=?,live_next_source_seconds=0,updated=? WHERE session=? AND generation=?",error.message || '录制时提前处理已暂停。',this.now()+60000,this.stamp(),active.id,active.generation);
        else this.store.run("UPDATE preparation_jobs SET status='error',reason='',error=?,updated=? WHERE session=? AND generation=?", error.message || '后台预处理失败。', this.stamp(), active.id, active.generation);
      }
    } finally {
      if (outcome === 'failure') this.store.diagnostics?.record('预处理',
        `录像 ${active.id}；未完成；原因 ${this.row(active.id)?.reason || 'encoding'}`, {level:'警告',important:true});
      if(active.live){
        const report=this.liveReports.get(active.id);
        if(report&&outcome==='interrupted'&&(active.token.pressure||active.token.safetyStop)){
          report.pressureStops=(report.pressureStops||0)+1;
          if(active.token.shortened)report.shorterPaused=true;
          if(active.token.tempered)report.temperStopped=true;
        }
        const elapsedMs=Math.max(0,this.now()-active.startedAt);
        this.livePolicy.finish(active.token,{outcome,...feedback,elapsedMs,...(active.reason?{reason:active.reason}:{})});
        if(report&&active.token.verifiedRecovery)report.verifiedRecovery=(report.verifiedRecovery||0)+1;
        if(active.token.writeTrial&&this.liveState.sessionId===active.id)delete this.liveState.writeRecovery;
        if(active.token.startupTrial||active.token.loopTrial||active.token.writeTrial)
          reportTrial(this.store.diagnostics,report,active,elapsedMs);
      }
    }
  }
  writeTarget(id, scope, {resume=false, reset=false, preserveCapacity=false, edit}={}) {
    const session = this.session(id), row = this.row(id);
    const selection = scope === 'selection' ? edit || this.store.edit(id) : null;
    const paused = !resume && !!row?.paused;
    const empty = selection && !selection.ranges.some(checkedRange);
    const capacity = preserveCapacity && row?.next_retry === Number.MAX_SAFE_INTEGER &&
      (!selection || selection.revision === row.selection_revision);
    let reason = '';
    if (paused) reason = 'user';
    else if (empty) reason = 'selection';
    else if (capacity) reason = 'capacity';
    else if (!this.enabled) reason = 'disabled';
    else if (session.status !== 'finished') reason = 'source';
    const status = paused ? 'paused' : reason ? 'waiting' : 'queued';
    const keepProgress = row && !reset && !empty;
    this.store.run(`INSERT INTO preparation_jobs(session,scope,selection_revision,paused,status,reason,error,
        prepared_seconds,total_seconds,bytes,next_retry,live_next_source_seconds,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?)
      ON CONFLICT(session) DO UPDATE SET scope=excluded.scope,selection_revision=excluded.selection_revision,
        paused=excluded.paused,status=excluded.status,reason=excluded.reason,error=excluded.error,prepared_seconds=excluded.prepared_seconds,
        total_seconds=excluded.total_seconds,bytes=excluded.bytes,next_retry=excluded.next_retry,
        live_next_source_seconds=NULL,updated=excluded.updated,generation=generation+1`,
    id,scope,selection?.revision ?? 0,+paused,status,reason,capacity ? row.error : '',
    keepProgress ? row.prepared_seconds : 0,keepProgress ? row.total_seconds : scope==='full' ? finite(session.duration) : 0,
    keepProgress ? row.bytes : 0,capacity && !empty ? Number.MAX_SAFE_INTEGER : 0,this.stamp());
  }
  enqueue(id, scope='full') {
    this.ensureOpen(); this.session(id);
    const row = this.row(id);
    if (row && row.scope !== scope) return this.resetTarget(id, scope, {resume:true});
    if (this.active?.id === id && !row?.paused) return this.status(id);
    this.writeTarget(id,scope,{resume:true});
    this.reconciliation.mark(id);this.wake();return this.status(id);
  }
  async setScope(id, scope) {
    this.ensureOpen();this.session(id);
    if (scope !== 'selection' && scope !== 'full') throw new Error('预处理范围无效。');
    // -1 remembers an explicit selection. Re-enabling a system switch must
    // not override it, while a transient off/on cycle may restore auto scope.
    this.store.run('UPDATE preparation_jobs SET live_auto=? WHERE session=?',scope==='selection'?-1:0,id);
    const target=this.row(id);
    if(target?.scope===scope&&target.reason!=='edited')return this.status(id);
    return this.resetTarget(id,scope,{resume:target?.reason==='edited'});
  }
  async selectionChanged(id) {
    if(this.closed||!this.store.session(id))return;
    const row=this.row(id);
    if(row?.scope==='full'&&!row.live_auto)return;
    this.store.run('UPDATE preparation_jobs SET live_auto=-1 WHERE session=?',id);
    return this.resetTarget(id,'selection');
  }
  async pause(id) {
    this.ensureOpen(); this.session(id);
    if (!this.row(id)) this.writeTarget(id,'selection');
    this.store.run("UPDATE preparation_jobs SET paused=1,status='paused',reason='user',updated=? WHERE session=?", this.stamp(), id);
    await this.interrupt('user', id); await this.media.discardPendingPreparation?.(id); return this.status(id);
  }
  resume(id) { return this.enqueue(id, this.row(id)?.scope || 'selection'); }
  async setEnabled(value) {
    this.ensureOpen(); if (typeof value !== 'boolean') throw new Error('后台预处理开关必须为布尔值。');
    this.enabled = value; this.store.setting('backgroundPreparationEnabled', value); this.idleSince = null;
    if (!value) { this.waitRows('disabled'); await this.interrupt('disabled'); await this.media.discardPendingPreparation?.(); }
    else { this.store.run("UPDATE preparation_jobs SET status='queued',reason='' WHERE paused=0 AND status='waiting' AND reason='disabled'"); this.wake(); }
    return this.snapshot();
  }
  async setLiveEnabled(value) {
    this.ensureOpen();if(typeof value!=='boolean')throw new Error('录制时提前处理开关必须为布尔值。');
    this.liveEnabled=value;this.store.setting('livePreparationEnabled',value);
    this.liveState={active:!!this.active?.live,sessionId:this.active?.live ? this.active.id : null,reason:value ? 'idle' : 'disabled'};
    if(!value && (this.active?.live||this.active?.completion))await this.interrupt('disabled');
    if(!value)await this.media.discardPendingPreparation?.();
    if(value)this.wake();
    return this.snapshot();
  }
  async setLiveFullWhenEmpty(value) {
    this.ensureOpen();
    if(typeof value!=='boolean')throw new Error('录制时整场处理开关必须为布尔值。');
    this.liveFullWhenEmpty=value;
    this.store.setting('liveFullWhenEmpty',value);
    const active=this.active;
    this.syncLiveTargets();
    if(active?.controller.signal.aborted)await active.done;
    this.wake();
    return this.snapshot();
  }
  async yieldForForeground(work) {
    if (this.closed) return;
    this.foregroundHolds++; this.idleSince = null; this.notBefore = this.now() + this.idleGraceMs;
    try {
      await this.interrupt('foreground');
      if (work) return await work();
    }
    finally { this.foregroundHolds--; this.idleSince = null; this.notBefore = this.now() + this.idleGraceMs; }
  }
  async yieldForExport(id,jobs){
    const active=this.active;
    if(active&&active.id===id&&this.store.session(id)?.status==='finished'&&this.store.sources(id).every(s=>s.closed===2)&&!active.controller.signal.aborted&&this.media.isRecording?.()!==true&&
       (!active.live||this.finishLiveUnit(active,true))){
      this.foregroundHolds++;
      try{
        let matches=false;
        try{matches=await this.media.renderer.matchesPreparation(jobs);}catch{ /* A transfer miss retains the ordinary safe export. */ }
        if(matches&&this.active===active&&!active.controller.signal.aborted){
          const users=active.exportConsumers??=new Set();for(const job of jobs)users.add(job.id);
          return {done:active.done,release:async jobId=>{
            users.delete(jobId);
            if(!users.size&&this.active===active){active.reason='foreground';active.controller.abort();await active.done;}
          }};
        }
      }finally{this.foregroundHolds--;}
    }
    await this.yieldForForeground();return null;
  }
  async invalidateTargets() {
    const rows = this.store.all("SELECT session FROM preparation_jobs WHERE reason!='selection'");
    for (const {session} of rows) await this.invalidate(session);
  }
  invalidate(id,{keepLayout=false,previous,saved}={}) {
    if (this.closed || !this.store.session(id)) return;
    const row = this.row(id);
    if (!row && !this.store.edit(id).ranges.some(checkedRange)) return;
    return this.resetTarget(id,row?.scope || 'selection',{preserveCapacity:true,keepLayout,previous,saved});
  }
  async resetTarget(id, scope, options={}) {
    this.changing.set(id, (this.changing.get(id) || 0) + 1);
    try {
      // Saving a chat edit after export creates a new draft, not an order
      // to rebuild the entire past recording. Reconciliation checks the old
      // file and its render settings, including after an app restart.
      const hold=scope==='full'&&options.keepLayout&&this.store.get(`SELECT 1 FROM jobs
        WHERE session=? AND status='done' AND mode IN ('danmaku','dual')
        AND CASE WHEN json_valid(data) THEN json_extract(data,'$.scope') END='full' LIMIT 1`,id);
      if(hold)this.store.run(`UPDATE preparation_jobs SET status='exported',reason='edited',error='',next_retry=0,
        live_next_source_seconds=NULL,updated=?,generation=generation+1 WHERE session=?`,this.stamp(),id);
      else this.writeTarget(id,scope,{...options,reset:true});
      if(scope==='selection')this.store.run('UPDATE preparation_jobs SET live_auto=-1 WHERE session=?',id);
      if (scope === 'full') this.reconciliation.mark(id);
      if (scope === 'selection' && this.automaticExportPriority === id) this.automaticExportPriority = null;
      const disjoint=!hold&&options.keepLayout&&this.active?.id===id&&!this.active.live&&
        this.media.renderer?.canFinishAfterEdit?.(id,options.previous,options.saved);
      if(!disjoint)await this.interrupt('foreground',id);
      if (!this.closed && this.store.session(id)) {
        await this.media.invalidatePreparation?.(id,{keepLayout:options.keepLayout});
        await this.media.discardPendingPreparation?.(id);
      }
    } finally {
      const count = this.changing.get(id) || 0; if (count > 1) this.changing.set(id, count - 1); else this.changing.delete(id);
      this.wake();
    }
    return this.status(id);
  }
  async cancelSession(id) {
    this.blocked.set(id, (this.blocked.get(id) || 0) + 1);
    await this.interrupt('source', id);
    await this.media.discardPendingPreparation?.(id);
  }
  allowSession(id) {
    const count = this.blocked.get(id) || 0; if (count > 1) this.blocked.set(id, count - 1); else this.blocked.delete(id);
    if (!this.closed) {
      this.store.run("UPDATE preparation_jobs SET status='queued',reason='' WHERE session=? AND paused=0 AND status='preparing'", id);
      this.wake();
    }
  }
  async forgetSession(id, { alreadyStopped=false }={}) {
    if(!alreadyStopped)await this.interrupt('source', id);
    this.store.run('DELETE FROM preparation_jobs WHERE session=?', id);
    this.store.run('DELETE FROM preparation_seen WHERE session=?', id);
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true; this.started = false;
    clearInterval(this.timer); clearImmediate(this.wakeTimer); this.timer = null; this.wakeTimer = null;
    this.closing = Promise.all([this.interrupt('closed'),this.reconciliation.close()]).then(()=>this.media.discardPendingPreparation?.());
    return this.closing;
  }
}

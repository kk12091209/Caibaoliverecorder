import {installBiliChatSync} from './bili-chat-sync.js';
import {newSourceId} from './chat-xml.js';
import {cursorFilter,literalSearchPattern} from './feed-cursor.js';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertDeletable, prepareDeletion, removeDeletionFiles, deletionStorageIdentity, matchesDeletionLocation, canSettleRelocatedPlan, savedDataRoot } from './deletion.js';
import { checkedFile, sourceReaderCount } from './storage-files.js';
import {verifySavedMaterialInventory,reconcileFirstInventory,legacyBatchFiles} from './material-file-ownership.js';
import {recoverInterruptedFiles} from './interrupted-recording-receipts.js';
import {initRecordingFileReceipts} from './recording-file-receipts.js';
import {cancelPublicationCleanup,cleanupOrigin,requestPublicationCleanup,unfinishedPublications} from './publication-cleanup.js';
import {recordRetainedLocations} from './storage-cleanup.js';
import {assertCleanupReceipts, invalidReceiptMessage, parseRetainedPaths} from './retained-files.js';
import {inspectRelocatedFiles,saveDeferredCleanup,ensureDeferredCleanupSchema} from './deferred-cleanup.js';
import {readCleanupVolume} from './cleanup-volume.js';
import { isStickerPlaceholder } from './chat-filter.js';
import { ChatRuleIndex } from './chat-rules.js';
import { installLayoutTracking } from './layout-tracking.js';
import {installGifts} from './gifts.js';
import {installSenders} from './senders.js';
import {validateSenderFilter} from '../shared/sender-filter.js';
import { validateCustomMessages, customMessageId } from '../shared/custom-messages.js';
import { mergeCustomRows } from './custom-message-feed.js';
import {validateMessageEdits} from '../shared/message-edits.js';
import {indexRecordingSeams} from './recording-seams.js';
import {installLotteryRecords} from './lottery-records.js';
import {installExportJobSummaries} from './export-job-summary.js';
const sourcePathKey = file => process.platform==='win32'?path.resolve(file).toLowerCase():path.resolve(file);
const unverifiedCleanupLocation='无法核实原存储位置，等待原磁盘连接';
// Existing releases persisted this error alone or with the checking phase.
const canFinishWithoutFiles=error=>error===unverifiedCleanupLocation || error===unverifiedCleanupLocation+'（正在核对素材文件）';
function checkCleanupReaders(store,id) {
  if (store.storage?.currentSession===id || store.sourceRows(id).some(source=>sourceReaderCount(store,source.id))) {
    throw new Error('素材仍在读取或整理，请等待结束后再删除。');
  }
}
function cleanupVolume(store,directory,control) {
  control?.progress();
  const signal=control && AbortSignal.any([control.signal,AbortSignal.timeout(Math.max(1,Math.floor(control.idleMs/3)))]);
  return store.readCleanupVolume(directory,{signal});
}
async function ownsCleanupLocation(store,plan,current,control) {
  if (!matchesDeletionLocation(plan,store.root,current)) return false;
  if (plan?.storageDatabase) {
    await store.checkCleanupDatabase();
    if (plan.storageDatabase[1]!==store.cleanupDatabase[1]) return false;
  }
  return !plan?.storageVolume || await cleanupVolume(store,store.root,control)===plan.storageVolume;
}

export class Store {
  readCleanupVolume = readCleanupVolume;

  constructor(root) {
    this.root = path.resolve(root);
    this.materialListVersion = randomUUID();
    fs.mkdirSync(this.root, { recursive: true });
    const rootStat=fs.statSync(this.root,{bigint:true});
    this.cleanupStorage=[String(rootStat.dev),String(rootStat.ino)];
    try {
    this.db = new DatabaseSync(path.join(this.root, 'editor.sqlite'));
    const databaseStat = fs.statSync(path.join(this.root, 'editor.sqlite'), {bigint:true});
    this.cleanupDatabase = [String(databaseStat.dev), String(databaseStat.ino)];
    this.db.function('is_sticker_placeholder', { deterministic: true }, text => Number(isStickerPlaceholder(text)));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, title TEXT, room INTEGER, created TEXT, status TEXT,
        duration REAL DEFAULT 0, error TEXT DEFAULT '', archive TEXT DEFAULT '', archive_status TEXT DEFAULT 'pending');
      CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id), path TEXT UNIQUE,
        xml TEXT, start REAL, wall TEXT, closed INTEGER DEFAULT 0, pos INTEGER DEFAULT 13, xmlpos INTEGER DEFAULT 0,
        header TEXT DEFAULT '{}', duration REAL DEFAULT 0, error TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS recording_seams(
        previous TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,next TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        previous_pos INTEGER NOT NULL,next_pos INTEGER NOT NULL,proof TEXT CHECK(proof IS NULL OR json_valid(proof)));
      CREATE INDEX IF NOT EXISTS recording_seams_next ON recording_seams(next);
      CREATE INDEX IF NOT EXISTS recording_seams_confirmed ON recording_seams(previous) WHERE proof IS NOT NULL;
      CREATE TABLE IF NOT EXISTS chunks(source TEXT REFERENCES sources(id), seq INTEGER, start REAL, end REAL,
        path TEXT, bytes INTEGER, PRIMARY KEY(source, seq));
      CREATE INDEX IF NOT EXISTS chunk_time ON chunks(source,start);
      CREATE TABLE IF NOT EXISTS chunk_identities(source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,sha256 TEXT NOT NULL,fingerprint TEXT NOT NULL,header TEXT NOT NULL,keys_hash TEXT NOT NULL,
        PRIMARY KEY(source,seq));
      CREATE TABLE IF NOT EXISTS keyframes(source TEXT, time REAL, seq INTEGER, offset INTEGER,
        PRIMARY KEY(source,seq,offset));
      CREATE INDEX IF NOT EXISTS key_time ON keyframes(source,time);
      CREATE TABLE IF NOT EXISTS source_storage(source TEXT PRIMARY KEY REFERENCES sources(id),mode TEXT NOT NULL DEFAULT 'chunks',status TEXT NOT NULL DEFAULT 'new',reason TEXT NOT NULL DEFAULT '',fingerprint TEXT NOT NULL DEFAULT '',verified_bytes INTEGER NOT NULL DEFAULT 0,freed_bytes INTEGER NOT NULL DEFAULT 0,next_retry INTEGER NOT NULL DEFAULT 0,updated TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS direct_keyframes(source TEXT REFERENCES sources(id),seq INTEGER,chunk_offset INTEGER,time REAL,raw_offset INTEGER,PRIMARY KEY(source,seq,chunk_offset));
      CREATE TABLE IF NOT EXISTS compact_chunks(source TEXT REFERENCES sources(id),seq INTEGER,path TEXT,fingerprint TEXT,sha256 TEXT,deleted INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(source,seq));
      CREATE TABLE IF NOT EXISTS danmaku(id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id), source TEXT,
        time REAL, user TEXT, text TEXT, type TEXT, color TEXT);
      CREATE INDEX IF NOT EXISTS dm_time ON danmaku(session,time);
      CREATE INDEX IF NOT EXISTS dm_page ON danmaku(session,time,id);
      CREATE INDEX IF NOT EXISTS dm_session ON danmaku(session);
      CREATE TABLE IF NOT EXISTS danmaku_filters(message TEXT PRIMARY KEY REFERENCES danmaku(id), reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS danmaku_density(session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,time REAL NOT NULL,extra INTEGER NOT NULL,
        PRIMARY KEY(source,time));
      CREATE INDEX IF NOT EXISTS density_session ON danmaku_density(session);
      CREATE TABLE IF NOT EXISTS camera_frames(source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        time REAL NOT NULL,end REAL NOT NULL,data TEXT NOT NULL,PRIMARY KEY(source,time));
      CREATE TABLE IF NOT EXISTS linkmic_frames(source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        time REAL NOT NULL,end REAL NOT NULL,data TEXT NOT NULL,PRIMARY KEY(source,time));
      CREATE TABLE IF NOT EXISTS radio_subtitles(source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        time REAL NOT NULL,end REAL NOT NULL,data TEXT NOT NULL,PRIMARY KEY(source,time));
      CREATE TABLE IF NOT EXISTS radio_rosters(source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        time REAL NOT NULL,end REAL NOT NULL,data TEXT NOT NULL,PRIMARY KEY(source,time));
      CREATE TABLE IF NOT EXISTS linkmic_people(source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,link_id TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(source,channel,link_id));
      CREATE TABLE IF NOT EXISTS linkmic_identity_conflicts(source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,link_id TEXT NOT NULL,time REAL NOT NULL,PRIMARY KEY(source,channel,link_id));
      CREATE TABLE IF NOT EXISTS linkmic_avatars(source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        hash TEXT NOT NULL,png BLOB NOT NULL,PRIMARY KEY(source,hash));
      CREATE TABLE IF NOT EXISTS edits(session TEXT PRIMARY KEY REFERENCES sessions(id), revision INTEGER,
        data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id), created TEXT,
        status TEXT, progress REAL DEFAULT 0, data TEXT, file TEXT DEFAULT '', error TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS cleanup_completed(session TEXT REFERENCES sessions(id) ON DELETE CASCADE, path TEXT, PRIMARY KEY(session,path));
      CREATE TABLE IF NOT EXISTS cleanup_batch_requests(session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS publication_cleanup_waits(session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        requested TEXT NOT NULL,origin TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cleanup_retained(session TEXT PRIMARY KEY, title TEXT NOT NULL, paths TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cleanup_relocated(session TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS deleted_source_paths(path TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE IF NOT EXISTS recovery_records(id TEXT PRIMARY KEY,kind TEXT,record_key TEXT,original TEXT,created TEXT);
    `);
    if (!this.all('PRAGMA table_info(sessions)').some(c => c.name === 'deleted_at')) this.db.exec("ALTER TABLE sessions ADD COLUMN deleted_at TEXT NOT NULL DEFAULT ''");
    for (const name of ['purged_at','purge_started_at','purge_error','purge_plan','purge_retained']) if (!this.all('PRAGMA table_info(sessions)').some(c => c.name === name)) this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`);
    if (!this.all('PRAGMA table_info(jobs)').some(c => c.name === 'mode')) this.db.exec("ALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'clean'");
    installExportJobSummaries(this.db);
    if (!this.all('PRAGMA table_info(source_storage)').some(c => c.name === 'eligible')) this.db.exec('ALTER TABLE source_storage ADD COLUMN eligible INTEGER NOT NULL DEFAULT 0');
    // Older Bilibili sources only acquired eligibility on an observed live opening.
    if (!this.all('PRAGMA table_info(sources)').some(c => c.name === 'live_opened')) this.transaction(()=>{
      this.db.exec(`ALTER TABLE sources ADD COLUMN live_opened INTEGER NOT NULL DEFAULT 0;
        UPDATE sources SET live_opened=1 WHERE closed=0 AND session IN (SELECT id FROM sessions WHERE room>0)
        AND id IN (SELECT source FROM source_storage WHERE eligible=1)`);
    });
    if (!this.all('PRAGMA table_info(compact_chunks)').some(c => c.name === 'keys_hash')) this.db.exec("ALTER TABLE compact_chunks ADD COLUMN keys_hash TEXT NOT NULL DEFAULT ''");
    for(const name of ['avatar','avatar_key'])if(!this.all('PRAGMA table_info(linkmic_people)').some(c=>c.name===name))this.db.exec(`ALTER TABLE linkmic_people ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS jobs_session_status_created ON jobs(session,status,created);
      CREATE INDEX IF NOT EXISTS sessions_recent_visible ON sessions(created DESC,id DESC) WHERE deleted_at='';
      CREATE INDEX IF NOT EXISTS sources_ingest_active ON sources(closed) WHERE closed<2 AND error='';
      CREATE INDEX IF NOT EXISTS sources_ingest_history ON sources(session,id) WHERE closed=2 AND error='';
      CREATE INDEX IF NOT EXISTS sources_session_start ON sources(session,start);`);
    this.seamSessions=new Set(this.all(`SELECT DISTINCT s.session FROM recording_seams r JOIN sources s ON s.id=r.previous
      WHERE r.proof IS NOT NULL`).map(row=>row.session));
    initRecordingFileReceipts(this.db);
    ensureDeferredCleanupSchema(this);
    installLayoutTracking(this);
    installGifts(this);
    installSenders(this);
    installBiliChatSync(this);
    installLotteryRecords(this);
    this.recoveryCount=0;
    this.repairRecords();
    this.db.prepare("UPDATE jobs SET status='failed',error='上次导出被中断，可重新导出。' WHERE status IN ('running','queued')").run();
    this.db.prepare("UPDATE jobs SET status='cancelled',error='' WHERE status='cancelling'").run();
    this.db.prepare("UPDATE sessions SET archive_status='pending' WHERE archive_status='running'").run();
    this.chatRules = new ChatRuleIndex(this);
    } catch (error) { try { this.db?.close(); } catch {} throw error; }
  }
  // Reuse synchronous writes within one atomic batch only. No statement,
  // binding or temporary schema assumption escapes the transaction.
  #batchWrites;
  run(sql, ...args) {
    const cache=this.#batchWrites;
    if (!cache) return this.db.prepare(sql).run(...args);
    let statement=cache.get(sql);
    if (!statement) {
      statement=this.db.prepare(sql);
      if (cache.size<32) cache.set(sql,statement);
    }
    return statement.run(...args);
  }
  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  transaction(fn) {
    const start=performance.now();
    this.db.exec('BEGIN IMMEDIATE');
    const entered=performance.now();
    this.#batchWrites=new Map();
    try {
      const result=fn(),commit=performance.now();
      this.db.exec('COMMIT');
      const done=performance.now();
      // Only a successful transaction can explain a delayed health
      // sample. Keep one timing, never SQL, file names or message text.
      if(done-start>=150){
        const waits=[entered-start,commit-entered,done-commit];
        const ms=Math.max(...waits);
        this.lastTransactionWait={at:Date.now(),ms,step:['begin','work','commit'][waits.indexOf(ms)]};
      }
      return result;
    }
    catch (error) {
      // SQLITE_FULL can roll back the transaction itself.
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally { this.#batchWrites=undefined; }
  }
  createSession({ id = randomUUID(), title = '未命名录像', room = 0, created = new Date().toISOString(), status = 'recording' } = {}) {
    this.run('INSERT OR IGNORE INTO sessions(id,title,room,created,status) VALUES(?,?,?,?,?)', id, title, room, created, status);
    return this.session(id);
  }
  session(id) { return this.get("SELECT * FROM sessions WHERE id=? AND deleted_at=''", id); }
  sessions(before) {
    const rows=before ? this.all("SELECT * FROM sessions WHERE deleted_at='' AND (created,id)<(?,?) ORDER BY created DESC,id DESC LIMIT 200",before.created,before.id)
      : this.all("SELECT * FROM sessions WHERE deleted_at='' ORDER BY created DESC,id DESC LIMIT 200");
    const states=unfinishedPublications(this);
    for (const row of rows) if (states.has(row.id)) row.publicationCleanupEligible=true;
    return rows;
  }
  pendingCleanup() {
    const regular=this.all(`SELECT s.id,s.title,s.created,s.status,s.duration,s.purge_started_at,s.purge_error,s.purge_retained,k.paths
      FROM sessions s LEFT JOIN cleanup_retained k ON k.session=s.id
      WHERE s.deleted_at!='' AND s.purge_started_at!='' AND s.purged_at='' ORDER BY s.purge_started_at DESC`)
      .map(({purge_retained,paths,...item})=>{
        const retained=purge_retained==='' ? [] : parseRetainedPaths(purge_retained);
        if (!retained || (paths!==null && !parseRetainedPaths(paths))) {
          return {...item,canKeep:false,canFinishWithoutFiles:false,retained:[],invalidReceipt:true,purge_error:invalidReceiptMessage};
        }
        return {...item,canKeep:!!purge_retained,canFinishWithoutFiles:canFinishWithoutFiles(item.purge_error),retained};
      });
    const waiting=this.all(`SELECT s.id,s.title,s.created,s.status,s.duration,s.purge_error,w.requested AS purge_started_at
      FROM publication_cleanup_waits w JOIN sessions s ON s.id=w.session ORDER BY w.requested DESC`);
    if (!waiting.length) return regular;
    const states=unfinishedPublications(this);
    return regular.concat(waiting.map(item=>{
      const state=states.get(item.id);
      const message=state==='active'?'投稿结束后自动清理素材。':state==='attention'?'投稿需要处理，素材已保留。':item.purge_error || '投稿已结束，空闲后自动清理素材。';
      return {...item,purge_error:message,waitingForPublication:true,publicationNeedsAttention:state==='attention'};
    }));
  }
  cancelPublicationCleanup(id) { return cancelPublicationCleanup(this,id); }
  invalidateMaterialList() { this.materialListVersion=randomUUID(); }
  retainedCleanup() {
    return this.all('SELECT session,title,paths FROM cleanup_retained ORDER BY rowid DESC')
      .map(({paths,...item})=>{
        const entries=parseRetainedPaths(paths);
        return entries ? {...item,retained:entries.map(({path,reason})=>({path,reason}))} :
          {...item,retained:[],invalidReceipt:true,purge_error:invalidReceiptMessage};
      });
  }
  confirmDeletion(id) {
    const session = assertDeletable(this, id);
    if (session.purge_started_at) return false;
    const now = new Date().toISOString();
    // Capture the root with the confirmation, even if the process exits
    // before it can inventory the files. Older clients can read an empty list.
    const origin = cleanupOrigin(this);
    this.run("UPDATE sessions SET deleted_at=?,purge_started_at=?,purge_plan=?,purge_error='' WHERE id=?",now,now,JSON.stringify(origin),id);
    this.invalidateMaterialList();
    return true;
  }
  async cleanupNeedsLocationCheck(id,control) {
    const row=this.get('SELECT purge_started_at,purge_plan FROM sessions WHERE id=?',id);
    if (!row?.purge_started_at) return false;
    if (!row.purge_plan || row.purge_plan==='new') return true;
    try {
      const current=await deletionStorageIdentity(this.root);
      return JSON.stringify(current)!==JSON.stringify(this.cleanupStorage) ||
        !await ownsCleanupLocation(this,JSON.parse(row.purge_plan),current,control);
    } catch {return true;}
  }
  async deleteSession(id, confirmed, { control, resourcesStopped = false, keepRetained = false, manualRetry = false, locationCheckOnly = false, newlyConfirmed = false, batch = false,afterPublication=false }={}) {
    if (confirmed !== true) throw new Error('请先确认是否删除这份素材。');
    if (afterPublication || (!batch && this.session(id))) {
      const waiting=requestPublicationCleanup(this,id,{onlyWaiting:afterPublication});
      if (waiting) return {ok:true,id,...waiting};
    }
    this.deletions??=new Set();
    if(this.deletions.has(id))throw new Error('这份素材正在删除，请稍候。');
    this.deletions.add(id);
    let started=false, preparationBlocked=false, cacheBlocked=false;
    const reclaimed={deletedFiles:0,freedBytes:0};
    batch ||= !!this.get('SELECT 1 FROM cleanup_batch_requests WHERE session=?',id);
    const wait=operation=>control?control.drain(operation):operation;
    try {
      control?.check();
      const session=assertDeletable(this,id);
      if (batch && (!session.deleted_at || !session.purge_started_at)) throw new Error('仅能批量处理已确认删除的素材。');
      control?.stage('checking', '正在核对素材文件');
      const storageIdentity=await wait(deletionStorageIdentity(this.root));
      const origin=session.purge_plan && session.purge_plan!=='new' ? JSON.parse(session.purge_plan) : null;
      if (JSON.stringify(storageIdentity) !== JSON.stringify(this.cleanupStorage)) {
        throw Object.assign(new Error('当前素材库连接已变化，请接回原盘。已迁移资料库时，请重新打开软件。'), {code:'CLEANUP_STORAGE'});
      }
      const local=await wait(ownsCleanupLocation(this,origin,storageIdentity,control));
      if (!origin && session.purge_started_at || batch && !local) {
        return await this.cleanFromRecordedFiles(session,origin,control,reclaimed);
      }
      keepRetained ||= batch;
      if (!local) {
        if (matchesDeletionLocation(origin,this.root,storageIdentity) ||
            !await wait(canSettleRelocatedPlan(origin, this.root, storageIdentity))) {
          throw Object.assign(new Error(unverifiedCleanupLocation), {code:'CLEANUP_STORAGE'});
        }
        if (!manualRetry || !session.deleted_at || !session.purge_started_at) {
          throw Object.assign(new Error('原存储位置已变化，点击「重试清理」可结束这条任务。'), {code:'CLEANUP_RELOCATED'});
        }
        // Settle a copied queue only in the readable database opened at startup.
        // Never follow the old plan into either directory on this path.
        await wait(this.checkCleanupDatabase());
        await this.finishDeletionRecords(session, [], control, true);
        const message = '原存储位置已变化，清理任务已结束。';
        this.diagnostics?.record('素材删除', `素材 ${id}；${message} 本次释放 0 字节。`);
        return {ok:true, pending:false, storageChanged:true, deletedFiles:0, freedBytes:0, retained:[], preserved:[], externalFilesPreserved:0, message};
      }
      if (locationCheckOnly) throw new Error('原存储位置已恢复，请重试清理。');
      if(this.preparation&&!resourcesStopped){preparationBlocked=true;await wait(this.preparation.cancelSession(id));}
      if(this.renderCache&&!resourcesStopped){cacheBlocked=true;this.renderCache.blockSession(id);await wait(this.renderCache.cancelSession(id));}
      checkCleanupReaders(this,id);
      const savedPlan = origin?.pending ? null : origin;
      const plan=await wait(prepareDeletion(this,id,{control}));
      const fileWarnings=savedPlan ? [...(savedPlan.fileWarnings??[])] :
        await wait(reconcileFirstInventory(this,session,plan,!!session.purge_started_at && !newlyConfirmed,
          await wait(recoverInterruptedFiles(this,session,plan,control)),control));
      if (savedPlan) {
        const originalPaths=new Set(savedPlan.files.map(({file})=>sourcePathKey(file)));
        fileWarnings.push(...plan.files.filter(entry=>!originalPaths.has(sourcePathKey(entry.file)))
          .map(({file})=>({path:file,reason:'首次清理后出现的文件，已保留'})));
        const {verified,retained}=verifySavedMaterialInventory(this,session,this.root,savedPlan.files);
        const observed=new Set(plan.files.map(({file})=>sourcePathKey(file)));
        fileWarnings.push(...retained.filter(({path})=>observed.has(sourcePathKey(path))));
        plan.files=verified;
        plan.directories=savedPlan.directories;
      }
      let serialized=session.purge_plan;
      if (!savedPlan) {
        const storageVolume=await wait(cleanupVolume(this,this.root,control));
        const mountedVolumes=new Map();
        for (const entry of plan.files) {
          // Strings here came from an earlier recording/volume. Never attach
          // the identity of the device currently occupying its old pathname.
          if (typeof entry.dev==='string' || String(entry.dev)===storageIdentity[0]) continue;
          if (!mountedVolumes.has(entry.dev)) {
            const volume=await wait(cleanupVolume(this,path.dirname(entry.file),control));
            const stat=await wait(checkedFile(entry.root,entry.file,{missing:true}));
            if (stat && stat.dev===entry.dev && stat.ino===entry.ino) mountedVolumes.set(entry.dev,volume);
          }
          if (mountedVolumes.get(entry.dev)) entry.volume=mountedVolumes.get(entry.dev);
        }
        if (JSON.stringify(await wait(deletionStorageIdentity(this.root)))!==JSON.stringify(storageIdentity)) {
          throw Object.assign(new Error('原存储位置已变化，等待原磁盘连接'),{code:'CLEANUP_STORAGE'});
        }
        serialized=JSON.stringify({storageRoot:this.root,storageIdentity,storageDatabase:this.cleanupDatabase,...(storageVolume && {storageVolume}),
          files:plan.files,directories:plan.directories,...(fileWarnings.length && {fileWarnings})},(_,value)=>typeof value==='bigint'?String(value):value);
      }
      this.transaction(()=>{
        control?.check();
        assertDeletable(this,id);
        if(JSON.stringify(this.sourceRows(id))!==plan.sourcesSnapshot)throw new Error('素材信息刚发生变化，请稍后重试删除。');
        if(JSON.stringify(this.all('SELECT chunks.* FROM chunks JOIN sources ON sources.id=chunks.source WHERE sources.session=? ORDER BY chunks.source,chunks.seq',id))!==plan.chunksSnapshot||this.get('SELECT archive FROM sessions WHERE id=?',id).archive!==plan.archive)throw new Error('素材文件清单刚发生变化，请稍后重试删除。');
        const now=new Date().toISOString();
        // Retain the manifest until physical cleanup succeeds, so partial
        // deletion remains retryable but cannot restore a damaged recording.
        this.run("UPDATE sessions SET deleted_at=CASE WHEN deleted_at='' THEN ? ELSE deleted_at END,purge_started_at=CASE WHEN purge_started_at='' THEN ? ELSE purge_started_at END,purge_error='',purge_retained='',purge_plan=? WHERE id=?",now,now,serialized,id);
      });
      if (!session.deleted_at) this.materialListVersion = randomUUID();
      started=true;
      control?.stage('files', '正在清理原片与分片');
      // The SQLite library may be online while its originals/chunks are on
      // another mount. ENOENT there is not proof the user removed the file.
      let mounted;
      if (plan.files.some(entry=>String(entry.dev)!==storageIdentity[0])) {
        const inventory=savedPlan ?? JSON.parse(serialized);
        const external=plan.files.filter(entry=>String(entry.dev)!==storageIdentity[0]);
        session.purge_started_at=this.get('SELECT purge_started_at FROM sessions WHERE id=?',id).purge_started_at;
        mounted=await inspectRelocatedFiles(this,session,{...inventory,storageRoot:this.root,storageIdentity,files:external},{control});
        reclaimed.deletedFiles+=mounted.deletedFiles;reclaimed.freedBytes+=mounted.freedBytes;
        fileWarnings.push(...mounted.retained);
        plan.files=plan.files.filter(entry=>String(entry.dev)===storageIdentity[0]);
        plan.directories=plan.directories.filter(entry=>String(entry.dev)===storageIdentity[0]);
      }
      const completedPaths=new Set(this.all('SELECT path FROM cleanup_completed WHERE session=?',id).map(x=>x.path));
      const result=await removeDeletionFiles(this,id,plan,{control,completedPaths,fileWarnings,
        markComplete:(file,stat)=>{
          if (stat) { reclaimed.deletedFiles++;if (stat.nlink<=1n) reclaimed.freedBytes+=Number(stat.size); }
          const {n}=this.get('SELECT total_changes() AS n');
          const {changes}=this.run('INSERT OR IGNORE INTO cleanup_completed VALUES(?,?)',id,file);
          // Updating our journal leaves file references unchanged.
          if(plan.protectionCache.revision===n)plan.protectionCache.revision=n+Number(changes);
        }});
      if (mounted) {result.freedBytes+=mounted.freedBytes;result.deletedFiles+=mounted.deletedFiles;}
      const retryable=[...(mounted?.waiting ?? [])];
      if(this.renderCache){
        control?.stage('cache', '正在清理预处理缓存');
        const cache=await this.renderCache.removeSession(id,{control});
        reclaimed.freedBytes+=cache.freedBytes;reclaimed.deletedFiles+=cache.deletedFiles;
        result.freedBytes+=cache.freedBytes;result.deletedFiles+=cache.deletedFiles;
        result.preserved.push(...cache.preserved.map(entry=>({...entry,cache:true})));
        retryable.push(...cache.preserved.filter(entry=>entry.retryable));
        result.retained.push(...cache.preserved.filter(entry=>!entry.retryable));
      }
      if(this.temporaryWorkspaces){
        control?.stage('temporary', '正在清理临时文件');
        const temporary=await this.temporaryWorkspaces.removeSession(id,{control,keepRetained:keepRetained&&!retryable.length});
        reclaimed.freedBytes+=temporary.freedBytes;reclaimed.deletedFiles+=temporary.deletedFiles;
        result.freedBytes+=temporary.freedBytes;result.deletedFiles+=temporary.deletedFiles;
        result.retained.push(...temporary.retained);
        retryable.push(...temporary.waiting);
      }
      const remaining=[...new Map(result.retained.map(entry=>[entry.path,entry])).values()];
      if (retryable.length || (remaining.length && !keepRetained)) {
        const reason=retryable[0]?.reason || remaining[0].reason;
        this.run('UPDATE sessions SET purge_error=?,purge_retained=? WHERE id=?',reason,
          retryable.length?'':JSON.stringify(remaining),id);
        return {...result,ok:false,pending:true,message:`素材清理未完成。${reason}`};
      }
      if (JSON.stringify(await wait(deletionStorageIdentity(this.root)))!==JSON.stringify(storageIdentity)) {
        throw Object.assign(new Error('原存储位置已变化，等待原磁盘连接'), {code:'CLEANUP_STORAGE'});
      }
      const known=new Set(remaining.map(entry=>sourcePathKey(entry.path)));
      for (const entry of fileWarnings) {
        const key=sourcePathKey(entry.path);
        if (!known.has(key)) {remaining.push(entry);known.add(key);}
      }
      result.retained=remaining;
      await this.finishDeletionRecords(session, remaining, control,false,mounted?.deferred);
      const message=remaining.length ? (result.externalFilesPreserved ? result.message+' 另有需核对的文件已保留。'
        : '素材清理已结束，已保留需核对的文件。') : result.message;
      return {...result,ok:true,pending:false,deferredFiles:mounted?.deferred.length ?? 0,message};
    } catch(error) {
      if (batch) {
        error.deletedFiles=(error.deletedFiles??0)+reclaimed.deletedFiles;
        error.freedBytes=(error.freedBytes??0)+reclaimed.freedBytes;
      }
      if(error.code!=='INVALID_CLEANUP_RECEIPT' && (started||this.get('SELECT purge_started_at FROM sessions WHERE id=?',id)?.purge_started_at))this.run("UPDATE sessions SET purge_error=?,purge_retained='' WHERE id=?",error.message,id);
      throw error;
    } finally {
      if(cacheBlocked)this.renderCache.allowSession(id);
      if(preparationBlocked)this.preparation.allowSession(id);
      this.deletions.delete(id);
    }
  }
  async cleanFromRecordedFiles(session,origin,control,reclaimed) {
    const id=session.id;
    await this.checkCleanupDatabase();
    checkCleanupReaders(this,id);
    let plan=origin, missingFiles=0;
    const retained=[...(origin?.fileWarnings??[])];
    if (!origin || origin.pending) {
      const legacy=await legacyBatchFiles(this,session,control,origin && savedDataRoot(origin) || this.root);
      plan=origin ? {...origin,files:legacy.plan.files} : legacy.plan;
      missingFiles+=legacy.missingFiles;retained.push(...legacy.retained);
    } else {
      const {verified,retained:unverified}=verifySavedMaterialInventory(this,session,savedDataRoot(origin)||this.root,origin.files??[]);
      plan={...origin,files:verified};
      retained.push(...unverified);
    }
    const files=await inspectRelocatedFiles(this,session,plan,{control});
    reclaimed.deletedFiles+=files.deletedFiles;reclaimed.freedBytes+=files.freedBytes;
    missingFiles+=files.missingFiles;
    retained.push(...files.retained);
    const waiting=[...files.waiting];
    if (this.temporaryWorkspaces) {
      const temporary=await this.temporaryWorkspaces.removeJournaledSession(id,{control,startedAt:session.purge_started_at});
      reclaimed.deletedFiles+=temporary.deletedFiles;reclaimed.freedBytes+=temporary.freedBytes;
      retained.push(...temporary.retained);waiting.push(...temporary.waiting);
    }
    if (this.renderCache) {
      const location=await this.renderCache.retainedSessionLocation(id,{control});
      if (location?.retryable) waiting.push(location);
      else if (location) retained.push(location);
    }
    const remaining=[...new Map(retained.map(item=>[sourcePathKey(item.path),item])).values()];
    const result={...reclaimed,missingFiles,retained:remaining,preserved:remaining,deferredFiles:0};
    if (waiting.length) {
      this.run("UPDATE sessions SET purge_error=?,purge_retained='' WHERE id=?",waiting[0].reason,id);
      return {...result,ok:false,pending:true,message:waiting[0].reason};
    }
    await this.checkCleanupDatabase();
    await this.finishDeletionRecords(session,remaining,control,true,files.deferred);
    return {...result,ok:true,pending:false,deferredFiles:files.deferred.length};
  }
  async checkCleanupDatabase() {
    await fs.promises.access(this.root, fs.constants.R_OK | fs.constants.X_OK);
    const databaseFile = path.join(this.root, 'editor.sqlite');
    const dbStat = await checkedFile(this.root, databaseFile, {missing:true});
    if (dbStat) await fs.promises.access(databaseFile, fs.constants.R_OK | fs.constants.W_OK);
    const currentRoot = await deletionStorageIdentity(this.root);
    if (!dbStat || String(dbStat.dev) !== this.cleanupDatabase[0] || String(dbStat.ino) !== this.cleanupDatabase[1] ||
        JSON.stringify(currentRoot) !== JSON.stringify(this.cleanupStorage)) {
      throw Object.assign(new Error('当前素材库暂时不可用，等待原磁盘连接'), {code:'CLEANUP_STORAGE'});
    }
  }
  async finishCleanupWithoutFiles(id,{control}={}) {
    this.deletions??=new Set();
    if (this.deletions.has(id)) throw new Error('素材正在清理，请稍后重试。');
    this.deletions.add(id);
    try {
      control?.stage('checking','正在核对当前素材库');
      // This action reads only the active database location. Even if the old
      // disk was reconnected while the dialog was open, no cleanup runs on it.
      await this.checkCleanupDatabase();
      control?.check();
      assertCleanupReceipts(this,id);
      const receipt=this.get('SELECT paths FROM cleanup_retained JOIN cleanup_relocated USING(session) WHERE session=?',id);
      let retained;
      if (receipt) {
        retained=parseRetainedPaths(receipt.paths);
      } else {
        const session=assertDeletable(this,id);
        if (!session.deleted_at || !session.purge_started_at || !canFinishWithoutFiles(session.purge_error) ||
            !session.purge_plan || session.purge_plan==='new') throw new Error('当前任务不可仅结束记录，请刷新后重试。');
        const root=savedDataRoot(JSON.parse(session.purge_plan));
        retained=[{path:root || '原数据目录未记录',reason:'已手动结束任务，原位置的文件保留。'}];
        await this.finishDeletionRecords(session,retained,control,true);
        this.diagnostics?.record('素材删除',`素材 ${id}；手动结束清理任务，原位置的文件保留。本次释放 0 字节。`);
      }
      return {ok:true,pending:false,filesPreserved:true,deletedFiles:0,freedBytes:0,retained,message:'清理任务已结束，原位置的文件保留。'};
    } finally {this.deletions.delete(id);}
  }
  async finishDeletionRecords(session, remaining, control, storageChanged = false, deferred) {
    const id = session.id;
    if (!storageChanged && remaining.length) {
      remaining=await recordRetainedLocations(this.root,remaining);
      await this.checkCleanupDatabase();
    }
    control?.stage('records', '正在清理编辑记录');
    this.transaction(()=>{
      control?.check();
      assertCleanupReceipts(this,id);
      if (storageChanged) {
        if (!deferred && this.get('SELECT 1 FROM cleanup_batch_requests WHERE session=?',id)) {
          throw Object.assign(new Error('该任务已进入批量清理。'),{code:'CLEANUP_BATCH'});
        }
        const pending = assertDeletable(this, id);
        checkCleanupReaders(this,id);
        if (!pending.deleted_at || !pending.purge_started_at || pending.purge_plan !== session.purge_plan ||
            pending.purge_error !== session.purge_error) throw new Error('清理任务已变化，请重新检查。');
        this.run('INSERT INTO cleanup_relocated(session) VALUES(?)', id);
      }
      if (deferred?.length) saveDeferredCleanup(this,id,deferred);
      if (remaining.length) this.run('INSERT OR REPLACE INTO cleanup_retained VALUES(?,?,?)',id,session.title,JSON.stringify(remaining));
      for(const source of this.sources(id)) {
        control?.check();
        // A tiny path receipt prevents delayed webhooks/recovery scans from
        // resurrecting deleted files without retaining session/source rows.
        if (!storageChanged) this.run('INSERT OR IGNORE INTO deleted_source_paths VALUES(?)',sourcePathKey(source.path));
        this.run('DELETE FROM chunks WHERE source=?',source.id);
        this.run('DELETE FROM keyframes WHERE source=?',source.id);
        this.run('DELETE FROM direct_keyframes WHERE source=?',source.id);
        this.run('DELETE FROM compact_chunks WHERE source=?',source.id);
        this.run('DELETE FROM source_storage WHERE source=?',source.id);
        if(this.get("SELECT name FROM sqlite_master WHERE type='table' AND name='waveform_blocks'"))this.run('DELETE FROM waveform_blocks WHERE source=?',source.id);
        this.run('DELETE FROM settings WHERE key IN (?,?)','metadata:'+source.id,'export-scan:'+source.id);
        this.run('DELETE FROM settings WHERE key IN (?,?,?,?,?)','linkmic-index:'+source.id,'linkmic-owner:'+source.id,'recording-camera:'+source.id,'recording-radio:'+source.id,'recording-writer:'+source.id);
      }
      this.run('DELETE FROM danmaku_filters WHERE message IN (SELECT id FROM danmaku WHERE session=?)',id);
      this.run('DELETE FROM danmaku WHERE session=?',id);
      this.run('DELETE FROM edits WHERE session=?',id);
      for(const table of ['preparation_jobs','preparation_seen'])if(this.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?",table))this.run(`DELETE FROM ${table} WHERE session=?`,id);
      this.run('UPDATE jobs SET session=NULL WHERE session=?',id);
      this.run('DELETE FROM sources WHERE session=?',id);
      this.run('DELETE FROM sessions WHERE id=?',id);
      this.run('DELETE FROM settings WHERE key=?','douyin-session:'+id);
      this.run('DELETE FROM settings WHERE key=?','xiaohongshu-session:'+id);
    });
    this.seamSessions.delete(id);
    // cancelSession already stopped this producer before physical deletion.
    await this.preparation?.forgetSession(id,{alreadyStopped:true});
    this.density?.drop(id);
    this.chatRules.drop(id);
  }
  indexRecordingSeams(id,changedSource) { return indexRecordingSeams(this,id,changedSource); }
  // Publication health needs the active writer and any failed sources, even
  // failed closed segments. Avoid rebuilding every historical playback seam.
  writerSources(sessionIds) {
    const rows=this.all(`SELECT id,session,closed,error,header,duration FROM sources
      WHERE session IN (SELECT value FROM json_each(?)) AND (closed=0 OR error<>'')`,JSON.stringify(sessionIds));
    return Map.groupBy(rows,row=>row.session);
  }
  sourceRows(id) { return this.all('SELECT * FROM sources WHERE session=? ORDER BY start,wall,id',id); }
  sources(id) {
    const rows=this.sourceRows(id);
    if(!this.seamSessions.has(id))return rows;
    const receipts=this.all(`SELECT r.* FROM sources s JOIN recording_seams r ON r.previous=s.id
      WHERE s.session=? AND r.proof IS NOT NULL`,id);
    const byId=new Map(receipts.map(r=>[r.previous,r]));
    for(let i=0;i<rows.length-1;i++){
      const old=rows[i],next=rows[i+1],receipt=byId.get(old.id);
      if(receipt?.next!==next.id||old.closed!==2||next.closed!==2||old.error||next.error||
        old.pos!==receipt.previous_pos||next.pos!==receipt.next_pos)continue;
      const proof=JSON.parse(receipt.proof);
      if(next.start<old.start+proof.videoCut/1000||Math.abs(next.start-old.start-old.duration)>30)continue;
      old.seamToNext={next:next.id,videoCut:old.start+proof.videoCut/1000,audioCut:old.start+proof.audioCut/1000,
        nextVideoStart:next.start+proof.nextVideoStart/1000,nextAudioStart:next.start+proof.nextAudioStart/1000,
        videoPackets:proof.videoPackets,audioPackets:proof.audioPackets,compositionMs:proof.compositionMs};
    }
    return rows;
  }
  wasSourceDeleted(file) { return !!this.get('SELECT path FROM deleted_source_paths WHERE path=?',sourcePathKey(file)); }
  addSource(session, file, start = 0, wall = new Date().toISOString(), closed = false) {
    file = path.resolve(file);
    if(this.wasSourceDeleted(file))throw new Error('这份原始素材已经删除。');
    const existing = this.get('SELECT * FROM sources WHERE path=?', file);
    if (existing) { if (closed) this.run('UPDATE sources SET closed=1 WHERE id=?', existing.id); return existing; }
    const id = newSourceId();
    this.run('INSERT INTO sources(id,session,path,xml,start,wall,closed) VALUES(?,?,?,?,?,?,?)', id, session, file, file.replace(/\.flv$/i, '.xml'), start, wall, +closed);
    return this.get('SELECT * FROM sources WHERE id=?', id);
  }
  edit(id) {
    const row=this.get('SELECT * FROM edits WHERE session=?',id);
    if(row)try {
      const data=JSON.parse(row.data);
      if(data&&typeof data==='object'&&!Array.isArray(data)){data.ranges??=[];data.excluded??=[];data.undo??=[];}
      if(!data||!Array.isArray(data.ranges)||!Array.isArray(data.excluded)||!Array.isArray(data.undo))throw new SyntaxError('Invalid edit');
      // A malformed interval in an old edit must not hide its other clips or
      // prevent the background queue from reopening the library.
      data.ranges = data.ranges.filter(range =>
        Number.isFinite(range?.start) && Number.isFinite(range.end) && range.start >= 0 && range.end > range.start);
      return {revision:row.revision,...data,filterLottery:true};
    }catch(error){if(!(error instanceof SyntaxError))throw error;this.recoverRecord('edits',id,row,()=>this.run('DELETE FROM edits WHERE session=?',id));}
    return {revision:0,ranges:[],excluded:[],undo:[],filterLottery:true};
  }
  saveEdit(id, input) {
    if (!this.session(id)) throw new Error('找不到录像。');
    const current = this.edit(id);
    if (Number(input.revision) !== current.revision) { const e = new Error('剪辑已被另一个窗口更新，请刷新后重试。'); e.status = 409; throw e; }
    const ranges = validateRanges(input.ranges || [], this.session(id).duration, true).map((r,i)=>({...r,selected:input.ranges[i].selected!==false}));
    const excluded = [...new Set(input.excluded || [])];
    if (excluded.length > 200000 || excluded.some(x => typeof x !== 'string' || x.length > 100)) throw new Error('弹幕编辑数据无效。');
    const undo = (input.undo || []).slice(-100).map(x => String(x).slice(0, 100));
    if (input.filterLottery !== undefined && typeof input.filterLottery !== 'boolean') throw new Error('抽奖弹幕设置无效。');
    if(input.highlighted!==undefined&&!Array.isArray(input.highlighted))throw new Error('突出弹幕编辑数据无效。');
    const highlighted=[...new Set(input.highlighted??current.highlighted??[])];
    if(highlighted.length>200000||highlighted.some(x=>typeof x!=='string'||x.length>100))throw new Error('突出弹幕编辑数据无效。');
    const messageEdits=validateMessageEdits(input.messageEdits===undefined?current.messageEdits||{}:input.messageEdits);
    for(const [message,patch] of Object.entries(messageEdits)){
      if(current.messageEdits?.[message]?.user===patch.user&&current.messageEdits?.[message]?.text===patch.text)continue;
      const original=this.get("SELECT user,text FROM danmaku WHERE session=? AND id=? AND type='d'",id,message);
      if(!original)throw new Error('只能编辑这份素材中存在的普通弹幕。');
      if(original.user===patch.user&&original.text===patch.text)delete messageEdits[message];
    }
    const customMessages=validateCustomMessages(input.customMessages===undefined?current.customMessages??[]:input.customMessages,this.session(id).duration);
    const validIds=new Set(customMessages.map(row=>row.id));
    const keep=key=>!customMessageId(key)||validIds.has(key);
    const marks=highlighted.filter(keep);
    const data = { ranges, excluded:excluded.filter(keep), undo:undo.filter(keep), filterLottery: true,...(marks.length?{highlighted:marks}:{}),...(Object.keys(messageEdits).length?{messageEdits}:{}),...(customMessages.length?{customMessages}:{}) };
    this.run('INSERT INTO edits VALUES(?,?,?) ON CONFLICT(session) DO UPDATE SET revision=excluded.revision,data=excluded.data', id, current.revision + 1, JSON.stringify(data));
    return { revision: current.revision + 1, ...data };
  }
  messages(id, from = 0, to = Number.MAX_SAFE_INTEGER, search = '', limit = 300, filterLottery = this.edit(id).filterLottery !== false, at, sender, page) {
    this.chatRules.sync(id);
    const lottery = filterLottery ? " AND NOT EXISTS (SELECT 1 FROM danmaku_filters f WHERE f.message=danmaku.id AND f.reason='lottery')" : '';
    const edit=this.edit(id),patches=edit.messageEdits||{},hasPatches=Object.keys(patches).length>0;
    const read=(sql,...params)=>mergeCustomRows(this.all(sql,...params),edit.customMessages,{from,to,search,limit,at,page,sender});
    const prefix=hasPatches?"WITH message_patches AS MATERIALIZED (SELECT key AS id,json_extract(value,'$.user') AS user,json_extract(value,'$.text') AS text FROM json_each(?)) ":'';
    const user=hasPatches?'COALESCE(p.user,danmaku.user)':'danmaku.user',text=hasPatches?'COALESCE(p.text,danmaku.text)':'danmaku.text';
    sender=validateSenderFilter(sender);
    const pattern=literalSearchPattern(search);
    const args=[...(hasPatches?[JSON.stringify(patches)]:[]),id,from,to,pattern,pattern];
    const uidMatch=/^[1-9]\d{0,30}$/.test(search)?' OR EXISTS(SELECT 1 FROM danmaku_senders s WHERE s.message=danmaku.id AND s.uid=?)':'';
    if(uidMatch)args.push(search);
    let filter='';
    if(sender?.mode==='uid'){filter=' AND EXISTS(SELECT 1 FROM danmaku_senders s WHERE s.message=danmaku.id AND s.platform=? AND s.uid=?)';args.push(sender.platform,sender.uid);}
    if(sender?.mode==='name'){filter=' AND danmaku.user=?';args.push(sender.name);}
    if(sender?.mode==='approx'){filter=' AND substr(danmaku.user,1,length(?))=? AND substr(danmaku.user,-length(?))=?';args.push(sender.prefix,sender.prefix,sender.suffix,sender.suffix);}
    const fields=hasPatches?`danmaku.id,danmaku.session,danmaku.source,danmaku.time,${user} AS user,${text} AS text,danmaku.type,danmaku.color,danmaku.user AS originalUser,danmaku.text AS originalText,(p.id IS NOT NULL) AS edited`:'danmaku.*';
    const query=`SELECT ${fields},(SELECT uid FROM danmaku_senders s WHERE s.message=danmaku.id) AS senderId,(SELECT platform FROM danmaku_senders s WHERE s.message=danmaku.id) AS senderPlatform FROM danmaku ${hasPatches?'LEFT JOIN message_patches p ON p.id=danmaku.id ':''}WHERE danmaku.session=? AND danmaku.type='d' AND danmaku.time>=? AND danmaku.time<=? AND (${text} LIKE ? ESCAPE '!' OR ${user} LIKE ? ESCAPE '!'${uidMatch}) AND NOT is_sticker_placeholder(danmaku.text) AND NOT EXISTS (SELECT 1 FROM danmaku_filters f WHERE f.message=danmaku.id AND f.reason IN ('length','repeat','rate'))` + lottery+filter+cursorFilter('d',page,args,'danmaku');
    // Keep the current playback position inside a dense list, then restore
    // chronological order. Search and non-following callers keep their order.
    if(page)return read(prefix+query+` ORDER BY danmaku.time ${page.direction==='before'?'DESC':'ASC'},danmaku.id ${page.direction==='before'?'DESC':'ASC'} LIMIT ?`,...args,limit);
    if(Number.isFinite(at))return read(prefix+'SELECT * FROM ('+query+' ORDER BY ABS(danmaku.time-?),danmaku.time,danmaku.id LIMIT ?) ORDER BY time,id',...args,at,limit);
    return read(prefix+query+' ORDER BY danmaku.time,danmaku.id LIMIT ?',...args,limit);
  }
  setting(key, value) {
    if (value !== undefined) this.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
    const row=this.get('SELECT value FROM settings WHERE key=?',key);
    return row ? this.readSettingValue(key, row) : undefined;
  }
  settingsByKey(keys) {
    if (!keys.length) return new Map();
    const rows = this.all('SELECT key,value FROM settings WHERE key IN (SELECT value FROM json_each(?))', JSON.stringify(keys));
    return new Map(rows.map(({key,value}) => [key, this.readSettingValue(key, {value})]));
  }
  readSettingValue(key, row) {
    try {const value=JSON.parse(row.value);if(!validSetting(key,value))throw new SyntaxError('Invalid setting');return value;}
    catch(error){if(!(error instanceof SyntaxError))throw error;this.recoverRecord('settings',key,row,()=>this.run('DELETE FROM settings WHERE key=?',key));return undefined;}
  }
  recoverRecord(kind,key,row,change) {
    // SAVEPOINT also works inside an existing edit/settings transaction.
    this.db.exec('SAVEPOINT caibo_record_recovery');
    try {this.quarantine(kind,key,row);change();this.db.exec('RELEASE caibo_record_recovery');}
    catch(error){this.db.exec('ROLLBACK TO caibo_record_recovery; RELEASE caibo_record_recovery');throw error;}
  }
  quarantine(kind,key,row) {
    // Raw values can contain credentials. Keep them in the private database,
    // never in diagnostic text or the public state response.
    this.run('INSERT INTO recovery_records VALUES(?,?,?,?,?)',randomUUID(),kind,key,JSON.stringify(row),new Date().toISOString());
    this.recoveryCount++;
    this.diagnostics?.record('数据恢复',`已隔离异常${kind==='settings'?'设置':kind==='jobs'?'导出任务':'剪辑记录'}`,{level:'警告',important:true});
  }
  jobDetails(row) {
    try {const job=JSON.parse(row.data||'{}');if(!job||typeof job!=='object'||Array.isArray(job)||job.id!==undefined&&job.id!==row.id)throw new SyntaxError('Invalid job');return job;}
    catch(error){if(!(error instanceof SyntaxError))throw error;const original=this.get('SELECT * FROM jobs WHERE id=?',row.id)||row,job={id:row.id,session:original.session,recoveryInvalid:true};
      this.recoverRecord('jobs',row.id,original,()=>this.run("UPDATE jobs SET status='failed',data=?,error='旧任务记录异常，原记录已保留；请重新导出。' WHERE id=?",JSON.stringify(job),row.id));return job;}
  }
  repairRecords() {
    // SQLite identifies invalid JSON without loading the complete media index.
    for(const row of this.all('SELECT key FROM settings WHERE NOT json_valid(value)'))this.setting(row.key);
    for(const row of this.all('SELECT jobs.* FROM export_job_summaries summary JOIN jobs ON jobs.id=summary.job WHERE summary.details IS NULL'))this.jobDetails(row);
  }
  close() { this.closed=true;this.giftIcons?.close(); this.chatRules?.close(); this.db.close(); }
}

export function validateRanges(ranges, duration, allowEmpty = false) {
  if (!Array.isArray(ranges) || ranges.length > 100 || (!allowEmpty && !ranges.length)) throw new Error('请选择 1 至 100 个片段。');
  return ranges.map(r => {
    const start = Number(r.start), end = Number(r.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > duration + 0.05) throw new Error('选段范围超出已录制内容。');
    return { start, end: Math.min(duration, end) };
  });
}

function validSetting(key,value) {
  if(value===null)return true;
  if(key==='bili-capture-secret')return typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
  if(['recorder-secret','webhook-secret'].includes(key))return typeof value==='string'&&/^[a-f0-9]{48}$/.test(value);
  if(key==='export-directory')return typeof value==='string'&&path.isAbsolute(value)&&!/[\x00-\x1f]/.test(value);
  if(key==='douyin-rooms'||key==='recorder-resume-rooms')return Array.isArray(value);
  if(['backgroundPreparationEnabled','update-enabled'].includes(key))return typeof value==='boolean';
  if(key==='danmaku-per-second')return Number.isInteger(value)&&value>=1&&value<=50;
  return true;
}

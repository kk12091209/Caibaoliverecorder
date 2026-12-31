import fs from 'node:fs/promises';
import {normalizedDanmakuStyle,savedDanmakuStyle} from '../shared/danmaku-style.js';
import {normalizedHighlightStyle,savedHighlightStyle} from '../shared/highlight-style.js';
import {normalizedRecordingStyle,originalRecordingStyle,savedRecordingStyle} from '../shared/recording-style.js';
import {chatRate} from './chat-rules.js';
import {savedGiftStyle} from '../shared/gifts.js';
import {savedAppearance} from './gift-appearance.js';
import {giftSettingsKey} from './gift-export.js';
import {exportedJobFile} from './output-names.js';
import {messageEditsKey} from '../shared/message-edits.js';
import {recordingSeamKey} from './recording-seams.js';

function renderingKey(edit) {
  const highlighted=[...new Set(edit.highlighted||[])].sort();
  const recordingStyle=normalizedRecordingStyle(edit.recordingStyle??originalRecordingStyle());
  const cameraEvents=recordingStyle.cameraPosition==='original'?[]:edit.cameraEvents||[];
  return JSON.stringify([
    [...new Set(edit.excluded||[])].sort(),edit.filterLottery!==false,highlighted,edit.font?.id||null,
    normalizedDanmakuStyle(edit.danmakuStyle),edit.danmakuPerSecond??50,messageEditsKey(edit.messageEdits),edit.customMessages||[],
    highlighted.length?normalizedHighlightStyle(edit.highlightStyle):null,
    cameraEvents.length?[recordingStyle,cameraEvents]:null,edit.recordingSeamKey??null,edit.giftSettingsKey??null
  ]);
}

// Connection-local change tracking also sees SQL issued by deletion/recovery.
// It stores no extra user data on disk and is rebuilt when the service starts.
export class PreparationReconciliation {
  constructor(owner,{batchSize=25,sweepMs=30000}={}) {
    this.owner=owner;this.store=owner.store;this.batchSize=batchSize;this.sweepMs=sweepMs;
    this.nextSweep=owner.now()+sweepMs;this.cursor=null;this.running=null;
    const db=this.store.db;
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS preparation_export_dirty(session TEXT PRIMARY KEY,generation INTEGER NOT NULL DEFAULT 0,priority INTEGER NOT NULL DEFAULT 1);
      CREATE INDEX IF NOT EXISTS temp.preparation_export_priority ON preparation_export_dirty(priority DESC);
      DELETE FROM preparation_export_dirty;
      INSERT INTO preparation_export_dirty(session,priority) SELECT session,0 FROM preparation_jobs WHERE scope='full';`);
    const mark=value=>`INSERT INTO preparation_export_dirty(session) SELECT ${value} WHERE EXISTS(SELECT 1 FROM main.preparation_jobs WHERE session=${value} AND scope='full') ON CONFLICT(session) DO UPDATE SET generation=generation+1,priority=1;`;
    const done=value=>`${value}.status='done' AND ${value}.mode IN ('danmaku','dual')`;
    const seamSession='(SELECT session FROM sources WHERE id=NEW.previous)';
    const triggers={
      job_insert:`AFTER INSERT ON main.jobs WHEN ${done('NEW')} BEGIN ${mark('NEW.session')} END`,
      job_update:`AFTER UPDATE OF session,status,mode,file,data ON main.jobs WHEN (${done('NEW')}) OR (${done('OLD')}) BEGIN ${mark('OLD.session')} ${mark('NEW.session')} END`,
      job_delete:`AFTER DELETE ON main.jobs WHEN ${done('OLD')} BEGIN ${mark('OLD.session')} END`,
      edit_insert:`AFTER INSERT ON main.edits BEGIN ${mark('NEW.session')} END`,
      edit_update:`AFTER UPDATE ON main.edits BEGIN ${mark('NEW.session')} END`,
      edit_delete:`AFTER DELETE ON main.edits BEGIN ${mark('OLD.session')} END`,
      // Receipt replacement is the first point at which a historical export's
      // timeline can change. Reuse all blocks whose render keys still match.
      seam_insert:`BEFORE INSERT ON main.recording_seams WHEN NEW.proof IS NOT NULL OR
        EXISTS(SELECT 1 FROM recording_seams WHERE previous=NEW.previous AND proof IS NOT NULL)
        BEGIN UPDATE preparation_jobs SET status='queued',reason='',error='',prepared_seconds=0,total_seconds=0,
          bytes=0,next_retry=0,live_next_source_seconds=NULL,generation=generation+1
          WHERE session=${seamSession} AND paused=0 AND status IN ('ready','exported','preparing');
          ${mark(seamSession)} END`,
      session_update:`AFTER UPDATE OF status,duration,deleted_at ON main.sessions WHEN NEW.status='finished' OR OLD.status='finished' BEGIN ${mark('NEW.id')} END`,
      preparation_insert:`AFTER INSERT ON main.preparation_jobs BEGIN ${mark('NEW.session')} END`,
    };
    for(const [name,definition]of Object.entries(triggers))db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS prep_reconcile_${name} ${definition}`);
    this.triggers=Object.keys(triggers);
    this.styleKey=JSON.stringify(this.currentSettings());
  }
  currentSettings(){
    const font=this.owner.media.fonts?.selected();
    return {font:font?.id?{id:font.id}:null,danmakuStyle:savedDanmakuStyle(this.store),danmakuPerSecond:chatRate(this.store),
      highlightStyle:savedHighlightStyle(this.store),recordingStyle:savedRecordingStyle(this.store),
      giftSettingsKey:giftSettingsKey(savedGiftStyle(this.store),savedAppearance(this.store))};
  }
  currentKey(id,duration){
    const settings=this.currentSettings();
    const cameraEvents=settings.recordingStyle.cameraPosition==='original'?[]:this.store.linkmic?.cameraEvents?.(id,0,duration);
    const seamKey=this.store.seamSessions.has(id)?recordingSeamKey(this.store.sources(id)):null;
    return renderingKey({...this.store.edit(id),...settings,cameraEvents,recordingSeamKey:seamKey});
  }
  mark(id,priority=1){this.store.run('INSERT INTO preparation_export_dirty(session,priority) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET generation=generation+1,priority=MAX(priority,excluded.priority)',id,priority);}
  tick(){
    if(this.owner.closed)return Promise.resolve();
    return this.running??=(this.drain().finally(()=>{this.running=null;}));
  }
  async drain(){
    const key=JSON.stringify(this.currentSettings());
    if(key!==this.styleKey){this.styleKey=key;this.store.run("INSERT OR IGNORE INTO preparation_export_dirty(session) SELECT session FROM preparation_jobs WHERE scope='full'");}
    // External deletion of an exported file has no database event. Recheck a
    // bounded page per tick, with a quiet interval between complete passes.
    if(this.cursor!==null||this.owner.now()>=this.nextSweep){
      const rows=this.store.all("SELECT session FROM preparation_jobs WHERE status='exported' AND session>? ORDER BY session LIMIT ?",this.cursor??'',this.batchSize);
      for(const row of rows)this.mark(row.session,0);
      this.cursor=rows.length===this.batchSize?rows.at(-1).session:null;
      if(this.cursor===null)this.nextSweep=this.owner.now()+this.sweepMs;
    }
    const rows=this.store.all('SELECT session,generation FROM preparation_export_dirty ORDER BY priority DESC,rowid LIMIT ?',this.batchSize);
    for(const row of rows){
      if(this.owner.closed)return;
      this.store.run('DELETE FROM preparation_export_dirty WHERE session=? AND generation=?',row.session,row.generation);
      try{await this.check(row.session);}catch(error){this.mark(row.session);throw error;}
    }
  }
  async check(id) {
    // A finished full baked export fulfils the user's need, even when its
    // missing parts were rendered directly rather than added to render-cache.
    const owner=this.owner;
    const target=owner.row(id);
    if(owner.closed||target?.scope!=='full')return;
    if(!owner.available(id)){if(this.store.session(id))this.mark(id);return;}
    if(this.store.session(id).status!=='finished')return;
    {
      const session=this.store.session(id);
      let currentKey;
      let matched=false,kept=false;
      const draft=target.status==='exported'?this.store.edit(id):null;
      for(const job of this.store.all("SELECT * FROM jobs WHERE session=? AND status='done' AND mode IN ('danmaku','dual') ORDER BY created DESC",id)) {
        let data;try{data=JSON.parse(job.data);}catch{continue;}
        if(data.scope!=='full'||data.ranges?.length!==1||data.ranges[0].start!==0||Math.abs(data.ranges[0].end-session.duration)>.001)continue;
        currentKey??=this.currentKey(id,session.duration);
        const exact=renderingKey(data)===currentKey;
        if(!exact&&(!draft||kept||renderingKey({...data,excluded:draft.excluded,filterLottery:draft.filterLottery,
          highlighted:draft.highlighted,messageEdits:draft.messageEdits,customMessages:draft.customMessages})!==currentKey))continue;
        const file=exportedJobFile(job,'danmaku');if(!file)continue;
        try {const stat=await fs.stat(file);if(!stat.isFile()||stat.size<=0)continue;} catch {continue;}
        if(this.owner.closed||!this.owner.available(id)||this.owner.row(id)?.generation!==target.generation)return;
        // Recheck after I/O: deletion/editing may have changed the evidence.
        const currentJob=this.store.get('SELECT status,data FROM jobs WHERE id=?',job.id);
        if(currentJob?.status!=='done'||currentJob.data!==job.data||this.currentKey(id,session.duration)!==currentKey)continue;
        // Keep looking for an exact match, e.g. the user just undid an edit.
        if(!exact){kept=true;continue;}
        await this.owner.interrupt('exported',id);
        if(this.owner.closed||!this.owner.available(id)||this.owner.row(id)?.generation!==target.generation||this.currentKey(id,session.duration)!==currentKey)return;
        this.store.run("UPDATE preparation_jobs SET status='exported',reason='',error='',next_retry=0,updated=? WHERE session=? AND (status!='exported' OR reason!='')",this.owner.stamp(),id);
        matched=true;break;
      }
      // An editor crash between saving a draft and notifying the scheduler
      // must not turn that edit into a full render on the next startup.
      if(kept&&!matched&&target.reason!=='edited')this.store.run(
        "UPDATE preparation_jobs SET reason='edited',updated=? WHERE session=? AND status='exported' AND generation=?",
        this.owner.stamp(),id,target.generation);
      if(!matched&&!kept)this.store.run(`UPDATE preparation_jobs SET status=CASE WHEN paused=1 THEN 'paused' ELSE 'queued' END,
        reason=CASE WHEN paused=1 THEN 'user' ELSE '' END,updated=? WHERE session=? AND status='exported' AND generation=?`,
        this.owner.stamp(),id,target.generation);
    }
  }
  async close(){
    await this.running;
    for(const name of this.triggers)this.store.db.exec(`DROP TRIGGER IF EXISTS temp.prep_reconcile_${name}`);
    // A cursor on any table of this connection can block DROP TABLE during
    // shutdown. Unhook the triggers first, then discard just our pending rows.
    // SQLite releases the empty TEMP table and its index with the connection.
    this.store.db.exec('DELETE FROM temp.preparation_export_dirty');
  }
}

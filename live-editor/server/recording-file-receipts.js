import path from 'node:path';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {checkedFile, fingerprint, inside} from './storage-files.js';
import {readCleanupVolume} from './cleanup-volume.js';
import {recordingAnchor as anchor,sealRecordingContent} from './recording-content.js';
import {matchesIndexedChat} from './interrupted-recording-receipts.js';

export function initRecordingFileReceipts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS interrupted_xml_ranges(
    source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, start INTEGER NOT NULL, end INTEGER NOT NULL,
    sha256 TEXT NOT NULL, PRIMARY KEY(source,start));
    CREATE TABLE IF NOT EXISTS interrupted_file_snapshot(
    source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, path TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(source,path))`);

  db.exec(`CREATE TABLE IF NOT EXISTS source_file_receipts(
    source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, path TEXT NOT NULL,
    opening TEXT NOT NULL DEFAULT '', anchor TEXT NOT NULL DEFAULT '',
    fingerprint TEXT NOT NULL DEFAULT '', volume TEXT, PRIMARY KEY(source,path))`);
}

export function recordingFileReceipts(store,session) {
  return store.all(`SELECT r.source,r.path,r.fingerprint,r.volume,
    CASE WHEN r.opening LIKE 'diagnostic:%' THEN substr(r.opening,12) END AS recordingLogToken FROM source_file_receipts r
    JOIN sources s ON s.id=r.source WHERE s.session=? AND r.fingerprint<>''`,session);
}

const usable = stat => stat?.isFile() && stat.ino>0n && stat.nlink===1n;

export async function recordingLogMatches(file,stat,token) {
  if (typeof token!=='string' || !/^[0-9a-f]{32}$/.test(token) || !usable(stat)) return false;
  const header=Buffer.from('Caibo-Recorder-Log: '+token+'\n','ascii');
  const handle=await fs.open(file,'r');
  try {
    const opened=await handle.stat({bigint:true});
    if (anchor(opened)!==anchor(stat) || fingerprint(opened)!==fingerprint(stat)) return false;
    const bytes=Buffer.alloc(header.length);
    const {bytesRead}=await handle.read(bytes,0,bytes.length,0);
    return bytesRead===header.length && bytes.equals(header);
  } finally {await handle.close();}
}

// Each output has its own proof. A locked or replaced sidecar cannot prevent
// the recorder from preserving ownership of the rest of a large recording.
async function tryReceipt(store,work) {
  try {return await work();}
  catch (error) {store.diagnostics?.record('素材文件登记',error,{level:'警告'});return false;}
}

async function seal(store,source,file,stat,volumes,opening='',reader) {
  const root=path.join(store.root,'originals');
  if (!usable(stat) || !inside(root,file)) return false;
  const current=await checkedFile(root,file,{missing:true});
  if (!usable(current) || fingerprint(current)!==fingerprint(stat) || anchor(current)!==anchor(stat)) return false;
  let volume=null;
  if (String(stat.dev)!==store.cleanupStorage[0]) {
    const directory=path.dirname(file);
    if (!volumes.has(directory)) {
      // Windows needs time to start PowerShell and query the Storage provider.
      const signal=process.platform==='win32' ? undefined : AbortSignal.timeout(1200);
      volumes.set(directory,await (store.readCleanupVolume ?? readCleanupVolume)(directory,{signal}));
    }
    volume=volumes.get(directory);
    const checked=await checkedFile(root,file,{missing:true});
    if (!usable(checked) || anchor(checked)!==anchor(stat) || fingerprint(checked)!==fingerprint(stat)) return false;
  }
  let identity=fingerprint(stat);
  if (file===source.path && /\.flv$/i.test(file) || file===source.xml && /\.xml$/i.test(file)) {
    const proof=await tryReceipt(store,()=>sealRecordingContent(store,source,stat,{filePath:file,reader}));
    if (proof) identity=JSON.stringify({...JSON.parse(identity),contentProof:{...proof,anchor:anchor(stat)}});
    const latest=await checkedFile(root,file,{missing:true});
    if (!usable(latest) || fingerprint(latest)!==fingerprint(stat) || anchor(latest)!==anchor(stat)) return false;
  }
  // A delayed writer callback cannot authorize cleanup after the confirmation,
  // or update the identity of a replacement after the first successful seal.
  const result=store.run(`INSERT INTO source_file_receipts(source,path,opening,anchor,fingerprint,volume)
    SELECT ?,?,?,?,?,? FROM sources s JOIN sessions a ON a.id=s.session
    WHERE s.id=? AND a.deleted_at='' AND s.path=? AND s.xml=?
    ON CONFLICT(source,path) DO UPDATE SET fingerprint=excluded.fingerprint,volume=excluded.volume
    WHERE source_file_receipts.fingerprint='' AND source_file_receipts.anchor=excluded.anchor
    AND source_file_receipts.opening=excluded.opening`,
    source.id,file,opening,anchor(stat),identity,volume,source.id,source.path,source.xml);
  return Number(result.changes)>0;
}

// Both writers flush a small XML header before notifying the editor. Keep
// these exact bytes so even a room without any chat can be identified later.
async function recordOpeningXml(store,source,stat,writer) {
  if (stat.size<=0n || stat.size>16384n) return;
  const handle=writer ?? await fs.open(source.xml,'r');
  try {
    const identity=fingerprint(stat),size=Number(stat.size);
    if (fingerprint(await handle.stat({bigint:true}))!==identity) return;
    const buffer=Buffer.alloc(size);
    if ((await handle.read(buffer,0,size,0)).bytesRead!==size || fingerprint(await handle.stat({bigint:true}))!==identity) return;
    store.run(`INSERT OR IGNORE INTO interrupted_xml_ranges(source,start,end,sha256)
      SELECT source,-1,?,? FROM source_file_receipts WHERE source=? AND path=? AND anchor=? AND fingerprint=''`,
      size,createHash('sha256').update(buffer).digest('hex'),source.id,source.xml,anchor(stat));
  } finally {if (!writer) await handle.close();}
}

// Keep the identity of exclusive writer handles before any video is written.
// A killed Node process may never reach the normal seal.
export async function observeWrittenRecordingFiles(store,source,[flv,xml]) {
  for (const [file,handle] of [[source.path,flv],[source.xml,xml]]) {
    if (handle && file) await tryReceipt(store,async()=>{
      const stat=await handle.stat({bigint:true});
      if (!usable(stat)) return;
      const inserted=store.run(`INSERT OR IGNORE INTO source_file_receipts(source,path,anchor)
        SELECT id,?,? FROM sources WHERE id=? AND closed=0`,file,anchor(stat),source.id);
      if (inserted.changes && file===source.xml) await recordOpeningXml(store,source,stat,handle);
    });
  }
}

function releaseXmlRecoveryEvidence(store,source) {
  // A normal XML receipt supersedes any temporarily retained crash evidence.
  if (!store.get("SELECT 1 FROM source_file_receipts WHERE source=? AND path=? AND fingerprint<>''",source.id,source.xml)) return;
  store.transaction(()=>{
    store.run('DELETE FROM interrupted_xml_ranges WHERE source=?',source.id);
    store.run('DELETE FROM interrupted_file_snapshot WHERE source=? AND path=?',source.id,source.xml);
  });
}

// Douyin and Xiaohongshu own these exclusive-create writer handles through
// sync and close. Never claim a different file that now occupies the path.
export async function sealWrittenRecordingFiles(store,source,[flv,xml]) {
  const volumes=new Map();
  for (const [file,handle] of [[source.path,flv],[source.xml,xml]]) {
    if (handle) await tryReceipt(store,async()=>seal(store,source,file,await handle.stat({bigint:true}),volumes,'',
      file===source.xml?handle:undefined));
  }
  releaseXmlRecoveryEvidence(store,source);
}

// FileClosed is a video event. With bridged chat the XML is still owned by
// the core until its final </i>. Remember the matched callback across restarts
// without giving an incomplete file a cleanup fingerprint.
async function deferClockedXml(store,source,stat,opening) {
  const file=await fs.open(source.xml,'r');
  try {
    const initial=store.get('SELECT end,sha256 FROM interrupted_xml_ranges WHERE source=? AND start=-1',source.id);
    const head=Buffer.alloc(Number(stat.size<16384n?stat.size:16384n));
    const {bytesRead}=await file.read(head,0,head.length,0);
    const current=await file.stat({bigint:true});
    if (!usable(current) || anchor(current)!==anchor(stat) || bytesRead!==head.length) return true;
    if (initial && (initial.end>bytesRead || createHash('sha256').update(head.subarray(0,initial.end)).digest('hex')!==initial.sha256)) return true;
    if (!/<BililiveRecorderRecordInfo\s+[^>]*\bcbclock="1"/.test(head.toString('utf8'))) return false;
    const changed=store.run(`UPDATE source_file_receipts SET opening='clock-closed:'||opening
      WHERE source=? AND path=? AND anchor=? AND opening=? AND fingerprint=''`,
      source.id,source.xml,anchor(stat),opening);
    // A scan or StreamEnded webhook may have reached EOF before FileClosed.
    const state=store.ingestor?.xmlStates?.get(source.id);
    if (changed.changes && state?.complete) {
      state.complete=false;state.nextCheck=0;
      store.ingestor.queueXml(source.id);
    }
    return true;
  } finally {await file.close();}
}

// Called once the ingestor has committed all complete records up to EOF.
// Reuse its open handle and XML range hashes; never adopt an imported file,
// a same-path replacement, or an edit to already indexed chat.
export async function sealDeferredRecordingXml(store,source,stat,reader) {
  return tryReceipt(store,async()=>{
    const row=store.get(`SELECT r.opening,r.anchor,s.xmlpos FROM source_file_receipts r
      JOIN sources s ON s.id=r.source
      WHERE r.source=? AND r.path=? AND r.opening LIKE 'clock-closed:%'
      AND r.fingerprint='' AND r.path=s.xml AND s.closed=2`,source.id,source.xml);
    if (!row || !usable(stat) || row.anchor!==anchor(stat)) return false;
    const session=store.session(source.session);
    if (!session || !await matchesIndexedChat(store,{...source,xmlpos:row.xmlpos},reader,stat,session,null,{requireClock:true})) return false;
    if (!await seal(store,source,source.xml,stat,new Map(),row.opening,reader)) return false;
    releaseXmlRecoveryEvidence(store,source);
    return true;
  });
}

// The Bilibili core runs out of process. Bind a live opening observation to
// its matching close. Historical scans, disabled XML and optional text logs
// without exclusive creation evidence never create ownership records.
export async function observeCoreRecordingFiles(store,source,type,event) {
  const opened=Date.parse(event.FileOpenTime);
  if (!Number.isFinite(opened) || !event.SessionId || !source) return;
  const opening=JSON.stringify([event.SessionId,event.FileOpenTime]);
  const root=path.join(store.root,'originals');
  if (type==='FileOpening') {
    if (source.closed!==0) return;
    for (const [file,created] of [[source.path,event.FileCreatedUnixMs],[source.xml,event.DanmakuCreatedUnixMs]]) {
      if (!Number.isSafeInteger(created) || created<=0) continue;
      await tryReceipt(store,async()=>{
        const stat=await checkedFile(root,file,{missing:true});
        if (!usable(stat) || stat.birthtimeNs/1000000n!==BigInt(created)) return;
        const inserted=store.run(`INSERT OR IGNORE INTO source_file_receipts(source,path,opening,anchor)
          SELECT ?,?,?,? FROM sources s JOIN sessions a ON s.session=a.id
          WHERE s.id=? AND s.closed=0 AND a.deleted_at=''`,source.id,file,opening,anchor(stat),source.id);
        if (inserted.changes && file===source.xml) await recordOpeningXml(store,source,stat);
      });
    }
  } else if (type==='FileClosed') {
    const volumes=new Map();
    let sealedVideo=false;
    for (const row of store.all("SELECT path,anchor FROM source_file_receipts WHERE source=? AND opening=? AND fingerprint=''",source.id,opening)) {
      const sealed=await tryReceipt(store,async()=>{
        const stat=await checkedFile(root,row.path,{missing:true});
        if (!usable(stat) || anchor(stat)!==row.anchor) return false;
        if (row.path===source.path && (!Number.isSafeInteger(event.FileSize) || BigInt(event.FileSize)!==stat.size)) return false;
        if (row.path===source.xml && await deferClockedXml(store,source,stat,opening)) return false;
        return seal(store,source,row.path,stat,volumes,opening);
      });
      if (sealed && row.path===source.path) sealedVideo=true;
    }
    releaseXmlRecoveryEvidence(store,source);
    const log=event.DiagnosticLog;
    if (log && sealedVideo && /\.flv$/i.test(source.path) &&
        Number.isSafeInteger(log.FileCreatedUnixMs) && log.FileCreatedUnixMs>0 && Number.isSafeInteger(log.FileSize)) {
      const file=source.path.replace(/\.flv$/i,'.txt');
      await tryReceipt(store,async()=>{
        const stat=await checkedFile(root,file,{missing:true});
        if (usable(stat) && stat.size===BigInt(log.FileSize) && stat.birthtimeNs/1000000n===BigInt(log.FileCreatedUnixMs) &&
            await recordingLogMatches(file,stat,log.Token)) await seal(store,source,file,stat,volumes,'diagnostic:'+log.Token);
      });
    }
  }
}

import path from 'node:path';
import fs from 'node:fs/promises';
import {checkedFile, fingerprint, inside} from './storage-files.js';
import {readCleanupVolume} from './cleanup-volume.js';

export function initRecordingFileReceipts(db) {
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

const anchor = stat => [stat.dev,stat.ino,stat.birthtimeNs].map(String).join('/');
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

async function seal(store,source,file,stat,volumes,opening='') {
  const root=path.join(store.root,'originals');
  if (!usable(stat) || !inside(root,file)) return false;
  const current=await checkedFile(root,file,{missing:true});
  if (!usable(current) || fingerprint(current)!==fingerprint(stat) || anchor(current)!==anchor(stat)) return false;
  let volume=null;
  if (String(stat.dev)!==store.cleanupStorage[0]) {
    const directory=path.dirname(file);
    if (!volumes.has(directory)) {
      volumes.set(directory,await readCleanupVolume(directory,{signal:AbortSignal.timeout(1200)}));
    }
    volume=volumes.get(directory);
    const checked=await checkedFile(root,file,{missing:true});
    if (!usable(checked) || anchor(checked)!==anchor(stat) || fingerprint(checked)!==fingerprint(stat)) return false;
  }
  // A delayed writer callback cannot authorize cleanup after the confirmation,
  // or update the identity of a replacement after the first successful seal.
  const result=store.run(`INSERT INTO source_file_receipts(source,path,opening,anchor,fingerprint,volume)
    SELECT ?,?,?,?,?,? FROM sources s JOIN sessions a ON a.id=s.session
    WHERE s.id=? AND a.deleted_at='' AND s.path=? AND s.xml=?
    ON CONFLICT(source,path) DO UPDATE SET fingerprint=excluded.fingerprint,volume=excluded.volume
    WHERE source_file_receipts.fingerprint='' AND source_file_receipts.anchor=excluded.anchor
    AND source_file_receipts.opening=excluded.opening`,
    source.id,file,opening,anchor(stat),fingerprint(stat),volume,source.id,source.path,source.xml);
  return Number(result.changes)>0;
}

// Douyin and Xiaohongshu own these exclusive-create writer handles through
// sync and close. Never claim a different file that now occupies the path.
export async function sealWrittenRecordingFiles(store,source,[flv,xml]) {
  const volumes=new Map();
  for (const [file,handle] of [[source.path,flv],[source.xml,xml]]) {
    if (handle) await tryReceipt(store,async()=>seal(store,source,file,await handle.stat({bigint:true}),volumes));
  }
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
        store.run(`INSERT OR IGNORE INTO source_file_receipts(source,path,opening,anchor)
          SELECT ?,?,?,? FROM sources s JOIN sessions a ON s.session=a.id
          WHERE s.id=? AND s.closed=0 AND a.deleted_at=''`,source.id,file,opening,anchor(stat),source.id);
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
        return seal(store,source,row.path,stat,volumes,opening);
      });
      if (sealed && row.path===source.path) sealedVideo=true;
    }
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

import path from 'node:path';
import {matchesRecordingContent} from './recording-content.js';
import { checkedFile, inside, pathKey as sourcePathKey } from './storage-files.js';
import { recordingFileReceipts } from './recording-file-receipts.js';

// Some legacy confirmations predate deletion inventories. Use identities
// written by ingest/compaction; an existing pathname alone proves nothing.
function registeredMedia(store,session,dataRoot=store.root,recovered) {
  const originals=path.join(dataRoot,'originals'), archives=path.join(dataRoot,'archives');
  const registered=new Map();
  function add(file,root,identity,{primary=false,volume,recordingLogToken}={}) {
    if (typeof file!=='string' || !path.isAbsolute(file)) return;
    const key=sourcePathKey(file);
    if (!registered.has(key)) registered.set(key,{file,root,identity,primary,volume,recordingLogToken});
  }
  const hasReceipts=store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_file_receipts'");
  const receipts=new Map((hasReceipts ? recordingFileReceipts(store,session.id) : []).map(row=>[sourcePathKey(row.path),row]));
  // A compactor can verify an identical copy at the old pathname. When the
  // producer saw a specific file open, that observation also has to match.
  const pending=new Set((hasReceipts ? store.all(`SELECT r.path FROM source_file_receipts r JOIN sources s
    ON s.id=r.source WHERE s.session=? AND r.fingerprint=''`,session.id) : []).map(row=>sourcePathKey(row.path)));
  const sources=store.all('SELECT s.id,s.path,s.xml,st.fingerprint FROM sources s LEFT JOIN source_storage st ON st.source=s.id WHERE s.session=?',session.id);
  for (const source of sources) {
    const sourceKey=sourcePathKey(source.path), original=receipts.get(sourceKey) ?? recovered?.get(sourceKey);
    const xml=source.xml && (receipts.get(sourcePathKey(source.xml)) ?? recovered?.get(sourcePathKey(source.xml)));
    add(source.path,originals,original?.fingerprint || (!pending.has(sourceKey) && source.fingerprint),{primary:true,volume:original?.volume});
    if (/\.flv$/i.test(source.path)) {
      const file=source.path.replace(/\.flv$/i,'.txt'),log=receipts.get(sourcePathKey(file));
      if (log?.source===source.id && validLogToken(log.recordingLogToken)) add(file,originals,log.fingerprint,log);
    }
    if (source.xml && sourcePathKey(source.xml)===sourcePathKey(source.path.replace(/\.flv$/i,'.xml'))) {
      add(source.xml,originals,xml?.fingerprint,{volume:xml?.volume});
    }
  }
  add(session.archive,archives);
  const chunks=store.all(`SELECT c.path,c.seq,c.source,i.fingerprint FROM chunks c JOIN sources s ON s.id=c.source
    LEFT JOIN chunk_identities i ON i.source=c.source AND i.seq=c.seq WHERE s.session=?
    UNION ALL SELECT c.path,c.seq,c.source,c.fingerprint FROM compact_chunks c JOIN sources s ON s.id=c.source
    WHERE s.session=? AND c.deleted=0`,session.id,session.id);
  for (const chunk of chunks) {
    const folder=path.join(dataRoot,'chunks',chunk.source);
    const expected=path.join(folder,String(chunk.seq).padStart(8,'0')+'.flvpart');
    if (/^[\w-]+$/.test(chunk.source) && typeof chunk.path==='string' && sourcePathKey(chunk.path)===sourcePathKey(expected)) {
      const existing=registered.get(sourcePathKey(expected));
      if (existing && !existing.identity) existing.identity=chunk.fingerprint;
      else add(chunk.path,folder,chunk.fingerprint);
    } else add(chunk.path,null);
  }
  return registered;
}

const receiptFields=['dev','ino','size','mtimeNs','ctimeNs'];
const validLogToken=token=>typeof token==='string' && /^[a-f0-9]{32}$/.test(token);
const unchecked='缺少可核对的文件凭据，已保留。';
const matchesReceipt=(entry,record)=>record && receiptFields.every(key=>String(entry[key])===record[key]);
const sameFile=(a,b)=>['dev','ino','size','mtimeNs','ctimeNs','birthtimeNs'].every(key=>String(a[key])===String(b[key]));

// Previous versions allowed chunks and archives into the inventory based on
// their paths alone. An old snapshot of a filename cannot authorize a retry.
export function verifySavedMaterialInventory(store,session,root,files) {
  const receipts=new Map(sealedInventory(store,session,root).map(receipt=>[sourcePathKey(receipt.file),receipt]));
  const originals=path.join(root,'originals'),verified=[],retained=[];
  const archive=files.find(entry=>session.archive && sourcePathKey(entry.file)===sourcePathKey(session.archive));
  const source=archive && files.find(entry=>inside(originals,entry.file) && sameFile(entry,archive) &&
    (entry.ownershipVerified===true || matchesReceipt(entry,receipts.get(sourcePathKey(entry.file)))));
  for (const entry of files) {
    const receipt=receipts.get(sourcePathKey(entry.file));
    const contentProof=entry.contentProof ?? receipt?.contentProof ?? (entry===archive && source
      ? receipts.get(sourcePathKey(source.file))?.contentProof : undefined);
    if (unownedRecorderNote(root,entry,receipts)) {
      retained.push({path:entry.file,reason:'同名文本缺少录制器创建凭据，已保留。'});
    } else if (entry.ownershipVerified===true || inside(originals,entry.file) || matchesReceipt(entry,receipt) ||
        entry===archive && source && contentProof) {
      verified.push({...entry,...(contentProof && {contentProof}),ownershipVerified:true});
    } else {
      retained.push({path:entry.file,reason:unchecked});
    }
  }
  return {verified,retained};
}

function recordedEntry(row,started) {
  if (!row?.identity || !row.root || !inside(row.root,row.file) || started!==null && !Number.isFinite(started)) return null;
  let fields;
  try {fields=JSON.parse(row.identity);} catch {return null;}
  if (!receiptFields.every(key=>typeof fields?.[key]==='string' && /^-?\d+$/.test(fields[key])) ||
      BigInt(fields.ino)<=0n) return null;
  // The producer commits ownership while the session is visible. The
  // filesystem timestamp and the application's confirmation clock can
  // have different precision. Keep ctime in the exact identity instead.
  return {file:row.file,root:row.root,...Object.fromEntries(receiptFields.map(key=>[key,fields[key]])),
    ...((row.primary || /\.xml$/i.test(row.file)) && fields.contentProof && {contentProof:fields.contentProof}),
    ...(row.volume && {volume:row.volume}),
    ...(validLogToken(row.recordingLogToken) && {recordingLog:true,recordingLogToken:row.recordingLogToken})};
}

export function sealedInventory(store,session,dataRoot) {
  const started=Date.parse(session.purge_started_at);
  if (!Number.isFinite(started)) return [];
  const files=[];
  for (const row of registeredMedia(store,session,dataRoot).values()) {
    const record=recordedEntry(row,started);
    if (record) files.push({...record,ownershipVerified:true});
  }
  return files;
}

export function unownedRecorderNote(root,entry,logs) {
  if (!inside(path.join(root,'originals'),entry.file) || !/\.txt$/i.test(entry.file)) return false;
  const record=logs?.get(sourcePathKey(entry.file));
  return !record || record.recordingLogToken!==entry.recordingLogToken || !receiptFields.every(k=>record[k]===String(entry[k]));
}

// An observed file has a pathname and today's metadata. Only a producer
// receipt can bind it to a confirmation whose inventory never completed.
export async function reconcileFirstInventory(store,session,plan,requireReceipt,recovered,control) {
  const rows=registeredMedia(store,session,store.root,recovered),retained=[], files=[],observed=new Set(plan.preserved.keys());
  const started=session.purge_started_at ? Date.parse(session.purge_started_at) : null;
  const archive=session.archive && inside(path.join(store.root,'archives'),session.archive)
    ? plan.files.find(entry=>sourcePathKey(entry.file)===sourcePathKey(session.archive)) : null;
  let archiveProof;
  for (const entry of plan.files) {
    const key=sourcePathKey(entry.file),row=rows.get(key),record=recordedEntry(row,started);
    observed.add(key);
    const archivedOriginal=archive && row?.primary && entry.dev===archive.dev && entry.ino===archive.ino &&
      entry.birthtimeNs===archive.birthtimeNs;
    let sameReceipt=matchesReceipt(entry,record);
    if (record?.contentProof && record.dev===store.cleanupStorage[0]) {
      entry.contentProof=record.contentProof;
      if (!sameReceipt) sameReceipt=await matchesRecordingContent(record,entry,control);
      if (archivedOriginal && sameReceipt) archiveProof=record.contentProof;
    }
    if (unownedRecorderNote(store.root,entry) && !record?.recordingLogToken) {
      retained.push({path:entry.file,reason:'同名文本缺少录制器创建凭据，已保留。'});
    } else if (record && record.dev!==store.cleanupStorage[0]) {
      // The original volume might already be detached with an unrelated
      // same-name file visible under its mount point. Keep the old identity.
      files.push({...record,ownershipVerified:true});
    } else if (sameReceipt || entry===archive && archiveProof) {
      if (entry===archive) entry.contentProof=archiveProof;
      if (record?.recordingLogToken) {entry.recordingLog=true;entry.recordingLogToken=record.recordingLogToken;}
      files.push({...entry,ownershipVerified:true});
    } else {
      retained.push({path:entry.file,reason:record?'文件与录制时的记录不符，已保留。':unchecked});
    }
  }
  for (const [key,row] of rows) {
    if (observed.has(key) || !row.root || !inside(row.root,row.file)) continue;
    const receipt=recordedEntry(row,started);
    if (receipt && receipt.dev!==store.cleanupStorage[0]) files.push({...receipt,ownershipVerified:true});
    else if (row.primary && !receipt) retained.push({path:row.file,reason:'原位置未找到文件，缺少原盘凭据，无法核实。'});
  }
  plan.files=files;
  if (requireReceipt) plan.directories=[]; // A later directory at this path is not part of the old confirmation.
  return retained;
}

export async function legacyBatchFiles(store,session,control,dataRoot) {
  const files=[],retained=[];
  let missingFiles=0;
  const started=Date.parse(session.purge_started_at);
  for (const row of registeredMedia(store,session,dataRoot).values()) {
    control?.progress();
    const record=recordedEntry(row,started);
    if (record) {
      if (record.contentProof && dataRoot===store.root && record.dev===store.cleanupStorage[0]) {
        const current=await checkedFile(row.root,row.file,{missing:true});
        if (current && record.ctimeNs!==String(current.ctimeNs) && await matchesRecordingContent(record,current,control)) {
          record.ctimeNs=String(current.ctimeNs);
        }
      }
      files.push({...record,ownershipVerified:true});continue;
    }
    if (row.root && inside(row.root,row.file)) {
      try {
        if (!await checkedFile(row.root,row.file,{missing:true}) && !row.primary) {missingFiles++;continue;}
      } catch (error) {if (error.code) throw error;}
    }
    retained.push({path:row.file,reason:unchecked});
  }
  return {plan:{storageRoot:store.root,storageIdentity:store.cleanupStorage,files,directories:[]},missingFiles,retained};
}

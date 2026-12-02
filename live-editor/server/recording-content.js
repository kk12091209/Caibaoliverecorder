// A Bilibili FLV writer may rewrite its first metadata tag before closing.
// Hash everything after that tag as ingest reads it. Seal the mutable prefix
// and remaining tail from the final file, without a second scan of a long show.
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {checkedFile,fingerprint} from './storage-files.js';

const hash=()=>createHash('sha256');
export const recordingAnchor=stat=>[stat.dev,stat.ino,stat.birthtimeNs].map(String).join('/');
const sealReadLimit=32*1024*1024;
const blockBytes=1024*1024;

export function collectRecordingContent(state,stat,start,bytes) {
  if (start===13) {
    // The ingestor passes only full, validated FLV tags.
    const prefix=bytes[0]===18 ? 13+15+bytes.readUIntBE(1,3) : 13;
    state.rawContent={anchor:recordingAnchor(stat),prefix,end:start,body:hash()};
  }
  const raw=state.rawContent;
  if (!raw) return;
  if (raw.end!==start || raw.anchor!==recordingAnchor(stat)) {delete state.rawContent;return;}
  raw.body.update(bytes.subarray(Math.max(0,raw.prefix-start)));
  raw.end+=bytes.length;
}

async function readRange(file,start,end,digest,buffer,control) {
  for(let pos=start;pos<end;) {
    control?.check();
    const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,end-pos),pos);
    if (!bytesRead) throw new Error('读取期间原片长度发生变化。');
    digest.update(buffer.subarray(0,bytesRead));
    pos+=bytesRead;control?.progress();
  }
}

// Store two SHA-256 components as one digest, SHA256(prefix || SHA256(body)).
// Inclusive coverage of headers, script tags and media also protects user edits
// which preserve video bytes, file size and modification time.
async function fileDigest(file,size,prefix,indexed,control) {
  const buffer=Buffer.allocUnsafe(Math.min(blockBytes,Math.max(1,size)));
  const body=indexed?.body??hash();
  await readRange(file,indexed?.end??prefix,size,body,buffer,control);
  const full=hash();
  await readRange(file,0,prefix,full,buffer,control);
  return full.update(body.digest()).digest('hex');
}

export async function sealRecordingContent(store,source,stat,{filePath=source.path,reader}={}) {
  const size=Number(stat.size);
  let indexed=filePath===source.path?store.ingestor?.states.get(source.id)?.rawContent:null;
  if (indexed && (indexed.anchor!==recordingAnchor(stat)||indexed.end>size)) indexed=null;
  if (!Number.isSafeInteger(size) || size-(indexed?.end??0)>sealReadLimit) return null;
  // Copy the hash state and offsets together before ingest can resume.
  if (indexed) indexed={...indexed,body:indexed.body.copy()};
  const prefix=indexed?.prefix??0;
  const file=reader??await fs.open(filePath,'r');
  try {
    const matches=async()=>fingerprint(await file.stat({bigint:true}))===fingerprint(stat);
    if (!await matches()) return null;
    const sha256=await fileDigest(file,size,prefix,indexed);
    return await matches() ? {prefix,sha256} : null;
  } finally {if (!reader) await file.close();}
}

export async function matchesRecordingContent(entry,stat,control) {
  const proof=entry.contentProof, size=Number(stat.size);
  if (!proof || !Number.isSafeInteger(size) || !Number.isSafeInteger(proof.prefix) || proof.prefix<0 ||
      proof.prefix>size || !/^[0-9a-f]{64}$/.test(proof.sha256??'') ||
      recordingAnchor(stat)!==proof.anchor || !['dev','ino','size','mtimeNs'].every(k=>String(stat[k])===String(entry[k]))) return false;
  const observed=fingerprint(stat);
  const file=await fs.open(entry.file,'r');
  try {
    if (fingerprint(await file.stat({bigint:true}))!==observed) return false;
    if (await fileDigest(file,size,proof.prefix,null,control)!==proof.sha256) return false;
    const latest=await checkedFile(entry.root,entry.file,{missing:true});
    return !!latest && fingerprint(latest)===observed && recordingAnchor(latest)===proof.anchor;
  } finally {await file.close();}
}

// Two bounded fast paths, neither of which grants ownership or unlinks a
// file. Existing chunks and interrupted/unknown recordings keep their reader.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {checkedFile,chunkReaderCount,fingerprint,inside} from './storage-files.js';
import {recordingAnchor} from './recording-content.js';
import {directKeyframesDigest,keyframesDigest,mediaDigest} from './source-range-identity.js';

const MAX_SEALED_BYTES=32*1024*1024;
const MAX_RANGES=8192;

function ownership(store,source) {
  return store.get(`SELECT r.anchor,r.fingerprint FROM source_file_receipts r
    JOIN sources s ON s.id=r.source AND s.path=r.path
    JOIN source_storage t ON t.source=s.id
    JOIN sessions a ON a.id=s.session
    WHERE s.id=? AND s.session=? AND s.path=? AND s.start=? AND s.error='' AND a.deleted_at=''
      AND t.eligible=1 AND t.mode='chunks' AND t.status='new' AND a.room>0 AND s.live_opened=1`,
    source.id,source.session,source.path,source.start);
}

// Only observations of *new* active app recordings participate. Addresses
// expire along with the writer. The normal physical copy is still available
// if the original is moved, truncated, rewritten, offline or replaced.
export function liveRangeIndex(store,source,stat) {
  if (source.closed!==0 || !source.live_opened || !inside(path.join(store.root,'originals'),source.path)) return;
  const anchor=recordingAnchor(stat);
  if (stat.nlink===1n && ownership(store,source)?.anchor===anchor) return {anchor,offsets:new Map()};
}

export function rememberRange(state) {
  const live=state.live;
  if (!live || state.rawStart===null) return;
  // Only map runs with no intervening metadata or sequence headers.
  if (state.rawStart+state.bytes!==state.pos) return;
  if (live.offsets.size>=MAX_RANGES) live.offsets.delete(live.offsets.keys().next().value);
  live.offsets.set(state.seq,state.rawStart);
}

export function liveRangeReader(store,source) {
  const state=store.ingestor?.states.get(source.id);
  const live=state?.live;
  if (!live || source.closed!==0 || state.seq<2) return;
  let handle,unavailable=false;
  return {
    async read(chunk,identity) {
      if (unavailable || !identity || chunk.seq+1>=state.seq || store.ingestor?.states.get(source.id)!==state) return;
      const offset=live.offsets.get(chunk.seq);
      if (!Number.isSafeInteger(offset) || offset<13 || chunk.bytes<=0 ||
          chunk.bytes>64*1024*1024 || offset+chunk.bytes>state.pos) return;
      try {
        if (!handle) {
          const stat=await checkedFile(path.join(store.root,'originals'),source.path);
          if (recordingAnchor(stat)!==live.anchor || stat.nlink!==1n) {unavailable=true;return;}
          handle=await fs.open(source.path,'r');
          if (recordingAnchor(await handle.stat({bigint:true}))!==live.anchor) {unavailable=true;return;}
        }
        const data=Buffer.allocUnsafe(chunk.bytes);
        const {bytesRead}=await handle.read(data,0,data.length,offset);
        // The file is growing. Verify every sealed interval against its
        // immutable digest instead of trusting length, mtime or the offset.
        if (bytesRead===data.length && mediaDigest(data)===identity.sha256) return data;
      } catch { /* The verified chunk reader remains authoritative. */ }
      unavailable=true;
    },
    async close() { await handle?.close(); }
  };
}

// A producer may finish a complete file before the workbench sees its first
// tag. Reuse the existing direct-storage representation, but only after
// checking the producer's full content receipt and the exact bytes indexed.
function candidate(store,source) {
  if (chunkReaderCount(store,source.id) || store.deletions?.has(source.session)) return;
  const received=ownership(store,source);
  if (!received?.fingerprint) return;
  const current=store.get(`SELECT 1 FROM sources WHERE id=? AND closed=1 AND pos=13 AND duration=0 AND header='{}'
    AND NOT EXISTS (SELECT 1 FROM chunks WHERE source=sources.id)
    AND NOT EXISTS (SELECT 1 FROM keyframes WHERE source=sources.id)
    AND NOT EXISTS (SELECT 1 FROM compact_chunks WHERE source=sources.id)
    AND NOT EXISTS (SELECT 1 FROM direct_keyframes WHERE source=sources.id)`,source.id);
  if (current) return received;
}

// Accumulate the producer's exact SHA256(prefix || SHA256(body)) proof
// from complete tags, including metadata and codec headers. Only offsets,
// hashes and keyframes survive a read. No tag view escapes the current batch.
class SealedDraft {
  parts=[];
  keyCount=0;
  mediaBytes=0;
  tagCount=0;
  #prefix=createHash('sha256');
  #body=createHash('sha256');
  #media=createHash('sha256');
  #window;
  #start=0;
  #end=0;

  constructor(stat,receipt,proof,head) {
    this.size=Number(stat.size);
    this.receipt=receipt.fingerprint;
    this.seal=fingerprint(stat);
    this.proof=proof;
    this.#window=Buffer.allocUnsafe(Math.min(this.size,1024*1024));
    this.observe(0,head);
  }

  async read(file,pos) {
    const offset=pos-this.#start;
    if (pos+15<=this.#end && pos+15+this.#window.readUIntBE(offset+1,3)<=this.#end)
      return this.#window.subarray(offset,this.#end-this.#start);
    const remaining=this.size-pos;
    const fill=async()=>{
      const {bytesRead}=await file.read(this.#window,0,Math.min(this.#window.length,remaining),pos);
      this.#start=pos;
      this.#end=pos+bytesRead;
      return this.#window.subarray(0,bytesRead);
    };
    const bytes=await fill();
    if (bytes.length<15) return bytes;
    const first=bytes.readUIntBE(1,3)+15;
    if (first<=bytes.length || first>remaining || first>16*1024*1024) return bytes;
    // The regular parser still validates the full packet and trailing size.
    if (first>this.#window.length) this.#window=Buffer.allocUnsafe(first);
    return fill();
  }

  observe(pos,bytes) {
    const split=Math.max(0,this.proof.prefix-pos);
    if (split) this.#prefix.update(bytes.subarray(0,split));
    if (split<bytes.length) this.#body.update(bytes.subarray(split));
  }
  verified() {
    return this.#prefix.update(this.#body.digest()).digest('hex')===this.proof.sha256;
  }
  append(tag) {
    this.#media.update(tag);
    this.tagCount++;
  }
  finishPart() {
    const hash=this.#media.digest('hex');
    this.tagCount=0;
    this.#media=createHash('sha256');
    return hash;
  }
}

export function sealedDraft(store,source,stat,head) {
  if (!source.live_opened || !stat.isFile() || stat.nlink!==1n || stat.size>BigInt(MAX_SEALED_BYTES) ||
      stat.size<524288n || !/\.flv$/i.test(source.path) || !inside(path.join(store.root,'originals'),source.path) ||
      !/^[\w-]+$/.test(source.id)) return;
  const receipt=candidate(store,source);
  if (!receipt || receipt.anchor!==recordingAnchor(stat)) return;
  try {
    const saved=JSON.parse(receipt.fingerprint),proof=saved.contentProof;
    if (proof?.anchor!==receipt.anchor || !Number.isSafeInteger(proof.prefix) ||
        proof.prefix<0 || proof.prefix>stat.size || fingerprint(saved)!==fingerprint(stat)) return;
    if (head.readUInt32BE(9)!==0 || !/^[0-9a-f]{64}$/.test(proof.sha256)) return;
    return new SealedDraft(stat,receipt,proof,head);
  } catch { /* Ignore an unreadable receipt and use ordinary indexing. */ }
}

// Both physical chunks and verified source ranges use the same playback
// index. The caller owns the transaction and the file-specific receipts.
export function insertChunkIndex(store,id,{seq,start,end,target,bytes,sha,header,keys},stamp) {
  store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)',id,seq,start,end,target,bytes);
  store.run('INSERT INTO chunk_identities VALUES(?,?,?,?,?,?)',id,seq,sha,stamp,header,keyframesDigest(keys));
  for (const key of keys) store.run('INSERT INTO keyframes VALUES(?,?,?,?)',id,key.time,seq,key.offset);
}

export async function commitSealedDraft(store,source,state,file) {
  const draft=state.draft;
  if (!draft.keyCount || !state.header.video || draft.size!==state.pos || draft.unsupported || !draft.verified()) return false;
  try {
    // No physical chunks should exist for a never-indexed source.
    const directory=await checkedFile(path.join(store.root,'chunks'),path.join(store.root,'chunks',source.id),
      {directory:true,missing:true});
    if (directory) return false;
    const stat=await checkedFile(path.join(store.root,'originals'),source.path);
    if (fingerprint(stat)!==draft.seal || fingerprint(await file.stat({bigint:true}))!==draft.seal) return false;
  } catch { return false; }
  if (store.closed || store.ingestor?.states.get(source.id)!==state) return false;
  return store.transaction(()=>{
    if (candidate(store,source)?.fingerprint!==draft.receipt) return false;
    // These are seek ranges only. A file receipt belongs to source_storage,
    // never to a hypothetical .flvpart path. Old deletion inventories also
    // interpret an empty fingerprint as no authority over a physical file.
    const noFile='';
    for (const part of draft.parts) {
      const {seq,target,sha,keys}=part;
      insertChunkIndex(store,source.id,part,noFile);
      for (const key of keys) {
        store.run('INSERT INTO direct_keyframes VALUES(?,?,?,?,?)',source.id,seq,key.offset,key.time,key.raw_offset);
      }
      const hash=directKeyframesDigest(keys.map(k=>({time:k.time,chunk_offset:k.offset,raw_offset:k.raw_offset})));
      store.run(`INSERT INTO compact_chunks(source,seq,path,fingerprint,sha256,keys_hash,deleted)
        VALUES(?,?,?,?,?,?,1)`,source.id,seq,target,noFile,sha,hash);
    }
    store.run('UPDATE sources SET closed=2,pos=?,duration=?,header=? WHERE id=?',
      state.pos,state.end,JSON.stringify(state.header),source.id);
    store.run('UPDATE sessions SET duration=MAX(duration,?) WHERE id=?',source.start+state.end,source.session);
    store.run(`UPDATE source_storage SET mode='direct',status='done',fingerprint=?,verified_bytes=?,updated=?
      WHERE source=?`,draft.seal,draft.mediaBytes,new Date().toISOString(),source.id);
    return true;
  });
}

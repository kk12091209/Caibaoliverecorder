import {isUtf8} from 'node:buffer';
import {liveRangeIndex,rememberRange,liveRangeReader,sealedDraft,commitSealedDraft} from './original-index.js';
import {cleanFinishedBiliChat} from './bili-chat-cleanup.js';
import {biliProjectionWindow,clockPoint,indexBiliChat,isClockedChat} from './bili-chat-sync.js';
import {sealDeferredRecordingXml} from './recording-file-receipts.js';
import {recordIndexedXml,observeClosedRecording,truncatedRecordingTail} from './interrupted-recording-receipts.js';
import { CHAT_BATCH_SIZE, decodeXML, chatBatches, chatEventPattern, chatEventTime, chatMessageId, xmlAttributes } from './chat-xml.js';
import fs from 'node:fs/promises';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import path from 'node:path';
import {collectRecordingContent,recordingAnchor} from './recording-content.js';
import { acquireReader, checkedFile, fingerprint, originalTags, isMedia, isCodecHeader, tags } from './storage-files.js';
import { chatRate, isLongChat } from './chat-rules.js';
import {mediaDigest,keyframesDigest,codecHeaderSignature,readSealedChunk,verifyDirectKeyframes,metadataOnlyChange,verifiedDirectChunks} from './source-range-identity.js';
import {timestamp, RecordingClock} from './flv-clock.js';
import {giftFromXml,retractSuperChat,saveGift} from './gifts.js';
import {advanceSenderIndexes,senderFromXml,saveSender} from './senders.js';
import {hasRecordingSpace,isRecordingSpaceError} from './recording-disk-space.js';
export {tags} from './storage-files.js';
export {timestamp} from './flv-clock.js';

export const FLV_HEADER = Buffer.from([70,76,86,1,5,0,0,0,9,0,0,0,0]);
function writeTimestamp(tag, ms) { const value = Math.max(0, Math.round(ms)) >>> 0; tag.writeUIntBE(value & 0xffffff, 4, 3); tag[7] = value >>> 24; }
export function retime(tag, ms) { const b = Buffer.from(tag); writeTimestamp(b, ms); return b; }
const STREAM_BATCH_BYTES = 256 * 1024;
const ARCHIVE_XML_BATCH = 4;
const DRAFT_TAG_BATCH = 8192;
const XML_READ_LIMIT = 4 * 1024 * 1024;
const XML_ROOM_QUANTUM = 64 * 1024;
const XML_BATCH_BUDGET_MS = 16;
const MAX_OBSERVED_ENDS = 2 * XML_READ_LIMIT / XML_ROOM_QUANTUM;
const INGEST_INTERVAL_MS = 250;
const SPACE_RECHECK_MS = 30000;
const VISIBLE_SOURCE = "EXISTS (SELECT 1 FROM sessions WHERE id=s.session AND deleted_at='')";
function videoData(b) { return b[0] === 9 && b.length > 16 && b[12] === 1; }
function keyframe(b) { return videoData(b) && b[11] >> 4 === 1; }

// Preserve the observed groups of later receipts while an earlier XML read
// yields to other rooms. Merging them can change which receipts occupy a
// nearly full wait queue. Bound bookkeeping even if the writer outruns us.
function observedXmlEnd(state,stat,current,verifiedGrowth) {
  const size=Number(stat.size);
  if (verifiedGrowth && current.closed===0)
    state.growth??={anchor:recordingAnchor(stat),ends:[]};
  const growth=state.growth;
  if (!growth) return;
  const ends=growth.ends;
  if (current.closed!==0 || growth.anchor!==recordingAnchor(stat) || size<ends.at(-1)) {
    state.growth=undefined;
    return;
  }
  if (size!==ends.at(-1)) {
    if (ends.length>=MAX_OBSERVED_ENDS) ends.pop();
    ends.push(size);
  }
  while (ends.length && ends[0]<=current.xmlpos) ends.shift();
  return ends[0];
}

// A read just over a batch boundary adds a separate SQLite commit for a
// very short tail. Estimate from the first full batch of this XML window.
// Keep the existing limit if rounding down would lose over 20% of a turn.
// Allow 1/32 of a batch for variation in the following records' lengths.
function xmlTurnBytes(batchBytes) {
  const fit=Math.floor(XML_ROOM_QUANTUM/batchBytes)*batchBytes;
  return fit>=XML_ROOM_QUANTUM*.8 ? Math.floor(fit*31/32) : XML_ROOM_QUANTUM;
}

async function readXmlRange(file,offset,cap,backlog,turn=XML_ROOM_QUANTUM) {
  let limit=backlog?Math.min(cap,turn):cap;
  while (true) {
    const data=Buffer.allocUnsafe(limit);
    const {bytesRead}=await file.read(data,0,limit,offset);
    const buffer=data.subarray(0,bytesRead), text=buffer.toString('utf8');
    // Do not strand a record larger than the normal room quantum.
    if (limit>=cap || bytesRead<limit || chatEventPattern().test(text)) return {buffer,text};
    limit=Math.min(cap,limit*2);
  }
}

// A whole second often occupies a single consecutive span in the current
// read. Do not duplicate that span merely to send it to the file writer.
function mediaBytes(state) {
  const first=state.parts[0],last=state.parts.at(-1);
  if (first.buffer===last.buffer && last.byteOffset+last.length-first.byteOffset===state.bytes &&
      state.parts.every((part,i,all)=>!i || (part.buffer===first.buffer &&
        part.byteOffset===all[i-1].byteOffset+all[i-1].length)))
    return Buffer.from(first.buffer,first.byteOffset,state.bytes);
  return Buffer.concat(state.parts,state.bytes);
}

export class Ingestor {
  constructor(store, { now = Date.now, xmlRetryMs = 30000, maxBufferedBytes = 64 * 1024 * 1024, maxTotalBufferedBytes = 256 * 1024 * 1024, maxBufferedTags = 100000, stalledMediaMs = 30000 } = {}) {
    for(const value of [maxBufferedBytes,maxTotalBufferedBytes,maxBufferedTags,stalledMediaMs])if(!Number.isSafeInteger(value)||value<=0)throw new Error('索引缓存预算必须是正整数。');
    this.store = store; store.ingestor=this; this.states = new Map(); this.xmlStates = new Map(); this.health = new Map(); this.now = now; this.xmlRetryMs = xmlRetryMs; this.busy = false; this.timer = null; this.generation=0;
    this.pendingBiliCleanup = new Map();
    this.pendingXml = new Set(); this.historyXml = new Set(); this.sleepingXml = new Map(); this.nextHistoryCheck = 0;
    this.waitingForSpace = new Map();
    this.maxBufferedBytes=maxBufferedBytes;this.maxTotalBufferedBytes=maxTotalBufferedBytes;this.maxBufferedTags=maxBufferedTags;this.stalledMediaMs=stalledMediaMs;
  }
  checkBuffer(state,tag) {
    if(state.bytes+tag.length>this.maxBufferedBytes)throw new Error('此路素材的未落盘索引缓存超过上限，已暂停索引并保留原始录制。');
    if((state.draft?.tagCount??state.parts.length)>=this.maxBufferedTags)throw new Error('此路素材的未落盘数据包过多，已暂停索引并保留原始录制。');
    let total=tag.length;for(const pending of this.states.values())total+=pending.bytes;
    if(total>this.maxTotalBufferedBytes)throw new Error('索引总缓存超过上限，已暂停此路索引并保留原始录制。');
  }
  healthSnapshot(sourceId) {const value=this.health.get(sourceId);return value?{...value}:null;}
  healthState(sourceId) {
    let value=this.health.get(sourceId);
    if(!value) {
      if(this.health.size>=64)this.health.delete(this.health.keys().next().value);
      value={observedAt:0,unreadBytes:0,lastIngestAt:0,lastProgressAt:0,writeLatencyMs:0,inFlightWriteSince:null};this.health.set(sourceId,value);
    }
    return value;
  }
  start() {
    if (!this.timer) this.timer=setInterval(()=>this.tick().catch(e=>{this.lastError=e.message;}),INGEST_INTERVAL_MS);
  }
  stop() {
    clearInterval(this.timer); this.timer=null; this.generation++; this.states.clear(); this.xmlStates.clear();
    this.pendingBiliCleanup.clear();
    this.pendingXml.clear(); this.historyXml.clear(); this.sleepingXml.clear(); this.nextHistoryCheck = 0;
    this.waitingForSpace.clear();
  }
  queueXml(id) {
    const state = this.xmlStates.get(id);
    if (!state || state.complete) return;
    if (state.nextCheck > this.now()) this.sleepingXml.set(id, state.nextCheck);
    else this.pendingXml.add(id);
  }
  archiveXmlBatch(active) {
    const now = this.now();
    if (now >= this.nextHistoryCheck) {
      // Pending recoveries need every sibling XML. Put them ahead of cold
      // discovery on startup, without letting them evict existing FIFO work.
      const priority=this.store.all(`SELECT s.id FROM (SELECT DISTINCT session FROM bili_chat_cleanup) q
        JOIN sources s ON s.session=q.session WHERE s.closed=2 AND s.error='' AND ${VISIBLE_SOURCE}`);
      const history = new Set(this.store.all(`SELECT s.id FROM sources s WHERE s.closed=2 AND s.error='' AND ${VISIBLE_SOURCE}`).map(row => row.id));
      for (const {id} of priority) if (!active.has(id) && !this.xmlStates.get(id)?.complete &&
        !this.pendingXml.has(id) && !this.sleepingXml.has(id)) this.historyXml.add(id);
      for (const id of this.xmlStates.keys()) if (!active.has(id) && !history.has(id)) {
        this.xmlStates.delete(id); this.pendingXml.delete(id); this.sleepingXml.delete(id);
      }
      for (const id of this.historyXml) if (!history.has(id)) this.historyXml.delete(id);
      for (const id of history) if (!active.has(id) && !this.xmlStates.get(id)?.complete &&
        !this.pendingXml.has(id) && !this.sleepingXml.has(id)) this.historyXml.add(id);
      this.nextHistoryCheck = now + this.xmlRetryMs;
    }
    // Every sleeper has the same backoff, so insertion order is also due order.
    for (const [id, due] of this.sleepingXml) {
      if (due > now) break;
      this.sleepingXml.delete(id); this.pendingXml.add(id);
    }
    const result = [];
    const take = (queue, limit) => {
      for (const id of queue) {
        if (result.length >= limit) break;
        if (active.has(id)) continue;
        queue.delete(id); result.push(id);
      }
    };
    // Reserve a slot for discovery so a continuous XML backlog cannot starve old recordings.
    take(this.pendingXml, this.historyXml.size ? ARCHIVE_XML_BATCH - 1 : ARCHIVE_XML_BATCH);
    take(this.historyXml, ARCHIVE_XML_BATCH);
    return result;
  }
  sourceError(source, error) {
    this.states.delete(source.id);
    if (isRecordingSpaceError(error)) {
      if (!this.waitingForSpace.has(source.id))
        this.store.diagnostics?.record('素材索引',`素材 ${source.id} 的索引磁盘空间不足，等待恢复后继续。`,{level:'警告'});
      // The database may itself be full. Keep the last committed source.pos
      // and avoid writing a permanent source error during this wait.
      this.waitingForSpace.set(source.id, {
        directory: error.errcode ? this.store.root : path.join(this.store.root,'chunks',source.id),
        nextCheck: this.now() + SPACE_RECHECK_MS,
      });
      return;
    }
    this.waitingForSpace.delete(source.id);
    if (error.code === 'ENOENT') return;
    this.store.run('UPDATE sources SET error=? WHERE id=?', error.message, source.id);
    this.store.run('UPDATE sessions SET error=? WHERE id=?', error.message, source.session);
  }
  async tick() {
    if (this.busy) return; this.busy = true;
    const generation=this.generation,deadline=performance.now()+INGEST_INTERVAL_MS-20;
    try {
      const rows = this.store.all(`SELECT s.* FROM sources s WHERE s.closed<2 AND s.error='' AND ${VISIBLE_SOURCE} ORDER BY s.closed`);
      const active=new Set(rows.map(source=>source.id));
      const backlog=active.size ? new Set() : null;
      for(const id of this.states.keys())if(!active.has(id))this.states.delete(id);
      for(const id of this.waitingForSpace.keys())if(!active.has(id))this.waitingForSpace.delete(id);
      for (const source of rows) {
        if (generation!==this.generation) return;
        this.historyXml.delete(source.id); this.pendingXml.delete(source.id); this.sleepingXml.delete(source.id);
        const wait=this.waitingForSpace.get(source.id);
        if (wait) {
          if (this.now()<wait.nextCheck) continue;
          wait.nextCheck=this.now()+SPACE_RECHECK_MS;
          if (!await hasRecordingSpace(wait.directory) || !this.store.session(source.session)) continue;
        }
        try {
          await this.readSource(source);
          if (generation!==this.generation) return;
          await this.readDanmaku(source,backlog,active.size>1);
          if (wait) this.waitingForSpace.delete(source.id);
          if (source.closed === 1 && !this.states.has(source.id)) this.queueXml(source.id);
        } catch (error) { this.sourceError(source, error); }
      }
      if (generation!==this.generation) return;
      await this.store.linkmic?.tick(this.waitingForSpace.size ? rows.filter(row=>!this.waitingForSpace.has(row.id)) : rows);
      if (generation!==this.generation) return;
      for (const id of this.archiveXmlBatch(active)) {
        if (generation!==this.generation) return;
        const source = this.store.get(`SELECT s.* FROM sources s WHERE s.id=? AND s.closed=2 AND s.error='' AND ${VISIBLE_SOURCE}`, id);
        if (!source) { this.xmlStates.delete(id); continue; }
        try { await this.readDanmaku(source,backlog); this.queueXml(id); }
        catch (error) { this.xmlStates.delete(id); this.sourceError(source, error); }
      }
      // Never put an entire recovering room in front of the next active
      // recording. Spend the rest of this turn on known, progressing XMLs.
      // An unserved tail remains discoverable through the ordinary cursor.
      while (backlog?.size && performance.now()<deadline) {
        await yieldTurn();
        if (generation!==this.generation) return;
        const id=backlog.values().next().value;
        backlog.delete(id);
        const source=this.store.get(`SELECT s.* FROM sources s WHERE s.id=? AND s.error='' AND ${VISIBLE_SOURCE}`,id);
        if (!source || this.waitingForSpace.has(id)) continue;
        try {
          await this.readDanmaku(source,backlog,backlog.size>0);
          if (source.closed===2) { this.pendingXml.delete(id); this.queueXml(id); }
        } catch (error) { this.sourceError(source,error); }
      }
      if (generation===this.generation) await this.finishBiliChat();
    } finally { this.busy = false; }
  }
  async finishBiliChat() {
    const id=this.pendingBiliCleanup.keys().next().value;
    if (!id || this.store.recovery?.recovering) return;
    const retryAt=this.pendingBiliCleanup.get(id);
    this.pendingBiliCleanup.delete(id);
    try {
      const session=this.store.session(id);
      if (!session) return;
      if (session.status!=='finished' || retryAt>this.now() ||
          await cleanFinishedBiliChat(this.store,id,this.xmlStates)==='busy')
        this.pendingBiliCleanup.set(id,retryAt);
    } catch (error) {
      if (this.store.closed) return;
      this.pendingBiliCleanup.set(id,this.now()+this.xmlRetryMs);
      if (!retryAt) this.store.diagnostics?.record('B站弹幕校时',
        `清理缺口弹幕索引失败（${error.code||'未知错误'}），稍后重试`,{level:'警告'});
    }
  }
  async readSource(source,allowDirect=true) {
    if (source.closed === 2) { this.states.delete(source.id); return; }
    let state = this.states.get(source.id);
    if (!state) {
      const max = this.store.get('SELECT MAX(seq) AS seq FROM chunks WHERE source=?', source.id);
      state = { pos: source.pos, seq: (max.seq ?? -1) + 1, header: JSON.parse(source.header), parts: [], keys: [], bytes: 0, start: null, end: source.duration, boundary: 0, clock: new RecordingClock(source.duration * 1000), mediaTime: null, mediaProgressAt: this.now() };
      this.states.set(source.id, state);
    }
    const file = await fs.open(source.path, 'r');
    try {
      const stat = await file.stat({bigint:true}), fileSize=Number(stat.size);
      if (source.closed===1) observeClosedRecording(this.store,source,source.path,stat);
      const health=this.healthState(source.id),initialPos=state.pos;
      health.observedAt=this.now();health.lastIngestAt=health.observedAt;health.unreadBytes=Math.max(0,fileSize-state.pos);
      if (fileSize < 13) return;
      if (state.pos === 13 && !state.bytes) {
        const head = Buffer.alloc(13); await file.read(head, 0, 13, 0);
        if (head.toString('ascii', 0, 3) !== 'FLV' || head.readUInt32BE(5) !== 9) throw new Error('当前版本需要标准 FLV 录制文件。');
        if (allowDirect && source.closed===1 && !state.seq)
          state.draft=sealedDraft(this.store,source,stat,head);
      }
      if (source.closed===0 && !state.checkedOwner) {
        state.live=liveRangeIndex(this.store,source,stat);
        state.checkedOwner=true;
      }
      let scanned = 0, incompleteTail = false;
      while (state.pos < fileSize && scanned < 32 * 1024 * 1024) {
        const size = Math.min(20 * 1024 * 1024, fileSize - state.pos);
        const buffer=state.draft ? await state.draft.read(file,state.pos) : Buffer.allocUnsafe(size);
        const bytesRead=state.draft ? buffer.length : (await file.read(buffer,0,size,state.pos)).bytesRead;
        // A sealed original can contain many tiny tags. Bound the temporary
        // descriptors and resume from the first byte of the next complete tag.
        const { items, consumed } = tags(buffer.subarray(0,bytesRead),state.draft ? DRAFT_TAG_BATCH : Infinity);
        const initialSeq=state.seq,priorParts=state.parts.length;
        if (!consumed) { incompleteTail = true; break; }
        state.draft?.observe(state.pos,buffer.subarray(0,consumed));
        if (source.closed===0) collectRecordingContent(state,stat,state.pos,buffer.subarray(0,consumed));
        for (const { tag } of items) {
          const type = tag[0];
          if (type === 8 || type === 9) {
            if (type === 9 && (tag[11] & 15) !== 7) throw new Error('当前剪辑预览仅支持 H.264。请将录制画质设为 AVC；原始录制不会被停止。');
            const isHeader = (type === 9 || tag[11] >> 4 === 10) && tag[12] === 0;
            if (isHeader) {
              const name=type===9?'video':'audio',next={...state.header,[name]:tag.toString('base64')};
              // Do not attach a newly arrived SPS/PPS or AAC config to media
              // buffered under the previous codec epoch.
              if ((state.bytes || state.draft && state.seq) &&
                  codecHeaderSignature(next)!==codecHeaderSignature(state.header)) {
                if (state.draft) state.draft.unsupported=true;
                await this.flush(source,state);
              }
              state.header=next;
            }
            else {
              const milliseconds = state.clock.read(tag), time = (milliseconds ?? state.clock.latest) / 1000;
              if(state.mediaTime===null||state.clock.latest>state.mediaTime){state.mediaTime=state.clock.latest;state.mediaProgressAt=this.now();}
              else if(this.now()-state.mediaProgressAt>=this.stalledMediaMs)throw new Error('素材持续收到数据但时间戳长时间未推进，已暂停索引并保留原始录制。');
              if(milliseconds===null&&state.clock.negativePackets===1)this.store.diagnostics?.record('录制时间戳',`素材 ${source.id} 出现负时间戳，已保留原始数据并阻止异常时长`,{level:'警告'});
              if (milliseconds !== null && state.bytes && time >= state.boundary) await this.flush(source, state);
              if (state.start === null) {
                state.start=time; state.boundary=Math.floor(time)+1; state.rawStart=state.pos;
              }
              this.checkBuffer(state,tag);
              if (milliseconds !== null && keyframe(tag)) state.keys.push({time:source.start+time,offset:state.bytes,raw_offset:state.pos});
              if (state.draft) state.draft.append(tag);
              else state.parts.push(tag);
              state.bytes += tag.length; state.end = Math.max(state.end, time);
            }
          }
          state.pos += tag.length;
          health.unreadBytes=Math.max(0,fileSize-state.pos);
        }
        // A tiny live tail must never pin a multi-megabyte backing buffer
        // across turns. Only detach new, still-uncommitted tags.
        if (!state.draft && (source.closed===0 || state.pos<fileSize))
          for (let i=initialSeq===state.seq?priorParts:0;i<state.parts.length;i++) state.parts[i]=Buffer.from(state.parts[i]);
        scanned += consumed;
        if (state.draft && items.length===DRAFT_TAG_BATCH) {
          await yieldTurn();
          if (this.store.closed || this.states.get(source.id)!==state) return;
        }
      }
      if (source.closed === 1 && (state.pos >= fileSize || incompleteTail && state.draft)) {
        await this.flush(source, state);
        if (state.draft) {
          if (!await commitSealedDraft(this.store,source,state,file)) {
            if (this.store.closed || this.states.get(source.id)!==state) return;
            // A torn tail or a changed receipt must restart at the durable
            // offset. None of the draft windows exist on disk or in SQLite.
            state.draft=null;
            this.states.delete(source.id);
            const current=this.store.get(`SELECT s.* FROM sources s WHERE s.id=? AND s.closed=1 AND s.error='' AND ${VISIBLE_SOURCE}`,source.id);
            if (current) return this.readSource(current,false);
            return;
          }
        } else this.store.run('UPDATE sources SET closed=2,pos=?,header=? WHERE id=?', state.pos, JSON.stringify(state.header), source.id);
        this.states.delete(source.id);
        await this.store.indexRecordingSeams?.(source.session,source.id);
      } else if (source.closed === 1 && incompleteTail) {
        // A crashed writer may leave a partial final tag; preserve original bytes and report the truncated tail.
        await this.flush(source, state);
        this.store.run('UPDATE sources SET closed=2,pos=?,error=? WHERE id=?', state.pos, truncatedRecordingTail, source.id);
        this.states.delete(source.id);
      }
      if(state.pos>initialPos)health.lastProgressAt=this.now();
    } catch (error) {
      if (state.draft && this.states.get(source.id)===state) this.states.delete(source.id);
      throw error;
    } finally { await file.close(); }
  }
  async flush(source, state) {
    if (!state.bytes) return;
    const health=this.healthState(source.id),started=this.now();health.inFlightWriteSince=started;
    try {
    const folder = path.join(this.store.root, 'chunks', source.id);
    const target = path.join(folder, `${String(state.seq).padStart(8, '0')}.flvpart`);
    const start=source.start+state.start,end=source.start+state.end;
    if (state.draft) {
      const draft=state.draft;
      const sha=draft.finishPart();
      draft.keyCount+=state.keys.length;
      draft.mediaBytes+=state.bytes;
      if (state.seq>=512 || draft.keyCount>16384) draft.unsupported=true;
      if (!draft.unsupported) draft.parts.push({seq:state.seq,start,end,target,bytes:state.bytes,
        sha,header:JSON.stringify(state.header),keys:state.keys});
      if ((state.seq+1)%16===0) await yieldTurn();
    } else {
      const data=mediaBytes(state);
      // One directory per writer. If a volume is remounted mid-recording
      // the next failed open still takes the original mkdir/retry path.
      let out;
      if (state.folder===folder) {
        try { out=await fs.open(target+'.tmp','w'); }
        catch(error) { if (error.code!=='ENOENT') throw error; }
      }
      if (!out) {
        await fs.mkdir(folder,{recursive:true});
        state.folder=folder;
        out=await fs.open(target+'.tmp','w');
      }
      try { await out.writeFile(data); await out.sync(); }
      catch (error) {
        // Release a short write's bytes through its own handle. A later pass
        // rebuilds this sequence from the unchanged, committed FLV offset.
        if (isRecordingSpaceError(error)) await out.truncate(0).catch(()=>{});
        throw error;
      } finally { await out.close(); }
      await fs.rename(target + '.tmp', target);
      const sealed=fingerprint(await fs.stat(target,{bigint:true}));
      this.store.transaction(() => {
        if (!this.store.get(`SELECT 1 FROM sources s WHERE s.id=? AND s.closed<2 AND ${VISIBLE_SOURCE}`,source.id)) {
          throw Object.assign(new Error('素材已不再接收过渡片段。'),{code:'ENOENT'});
        }
        this.store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)', source.id, state.seq, start, end, target, state.bytes);
        this.store.run('INSERT INTO chunk_identities VALUES(?,?,?,?,?,?)',source.id,state.seq,mediaDigest(data),sealed,JSON.stringify(state.header),keyframesDigest(state.keys));
        for (const key of state.keys) this.store.run('INSERT INTO keyframes VALUES(?,?,?,?)', source.id, key.time, state.seq, key.offset);
        this.store.run('UPDATE sources SET pos=?,header=?,duration=MAX(duration,?) WHERE id=?', state.pos, JSON.stringify(state.header), state.end, source.id);
        this.store.run('UPDATE sessions SET duration=MAX(duration,?) WHERE id=?', end, source.session);
      });
      rememberRange(state);
    }
    state.seq++; state.parts = []; state.keys = []; state.bytes = 0; state.start = null;
    } finally {health.writeLatencyMs=Math.max(0,this.now()-started);health.inFlightWriteSince=null;}
  }
  async readDanmaku(source,backlog,hasPeers=false) {
    if (!source.xml) {
      this.xmlStates.set(source.id,{complete:true});
      return;
    }
    const previous=this.xmlStates.get(source.id);
    if (previous?.ioRetryAt>this.now()) return;
    try {
      await this.readAvailableDanmaku(source,backlog,hasPeers);
      if (previous?.ioRetryAt) delete previous.ioRetryAt;
    } catch (error) {
      const state=this.xmlStates.get(source.id);
      if (!state || !isRecordingSpaceError(error) && !['EACCES','EPERM','EBUSY','EIO','ESTALE','ENODEV','ENXIO','EMFILE','ENFILE','ETIMEDOUT','EISDIR'].includes(error.code)) throw error;
      if (!state.ioRetryAt) this.store.diagnostics?.record('弹幕索引',`素材 ${source.id} 的弹幕文件暂时无法读取（${error.code}），稍后重试。`,{level:'警告'});
      state.complete=false;
      state.nextCheck=state.ioRetryAt=this.now()+this.xmlRetryMs;
    }
  }
  async readAvailableDanmaku(source,backlog,hasPeers) {
    const previous = this.xmlStates.get(source.id);
    if (source.closed === 2 && (previous?.complete || previous?.nextCheck > this.now())) return;
    const current=this.store.get(`SELECT xmlpos,closed,duration FROM sources s WHERE id=? AND session=? AND ${VISIBLE_SOURCE}`,source.id,source.session);
    if (!current) return;
    const state = previous || { complete: false, nextCheck: 0, signature: null, changedAt: this.now() };
    if (source.closed < 2) state.complete = false;
    this.xmlStates.set(source.id, state);
    const observed = signature => {
      const now = this.now();
      if (state.signature !== signature) { state.signature = signature; state.changedAt = now; }
      // A crashed or late writer may have no closing tag. Keep checking those
      // files, but do not open every old XML four times a second indefinitely.
      state.nextCheck = current.closed === 2 && now - state.changedAt >= 5000 ? now + this.xmlRetryMs : 0;
    };
    let file; try { file = await fs.open(source.xml, 'r'); } catch (e) { if (e.code === 'ENOENT') { observed('missing'); return; } throw e; }
    try {
      const precise = await file.stat({bigint:true});
      if (current.closed>0) observeClosedRecording(this.store,source,source.xml,precise);
      const stat={size:Number(precise.size),mtimeMs:Number(precise.mtimeMs)}; observed(`${stat.size}:${stat.mtimeMs}`);
      // A killed core may leave complete messages but no closing XML tag.
      // Release them after video sealing and a quiet period beyond the bridge.
      // This must never grant ownership of unfinished XML to the cleanup path.
      const interrupted = current.closed === 2 && this.now()-state.changedAt >= 95000;
      const finishInterrupted = () => {
        if (interrupted && this.store.session(source.session) &&
            this.store.get('SELECT 1 FROM bili_chat_wait WHERE source=? LIMIT 1',source.id))
          this.store.transaction(()=>indexBiliChat(this.store,source,[],{closed:true,duration:current.duration,interrupted:true}));
      };
      if (stat.size <= current.xmlpos) {
        if (stat.size === current.xmlpos) finishInterrupted();
        return;
      }
      let lookahead=state.lookahead;
      if (lookahead && (lookahead.resume!==current.xmlpos || lookahead.videoClosed!==current.closed))
        lookahead=state.lookahead=undefined;
      let verified;
      if (lookahead && lookahead.signature!==fingerprint(precise)) {
        const range=lookahead.ranges?.get(current.xmlpos-lookahead.start);
        if (range && stat.size>lookahead.size && recordingAnchor(precise)===lookahead.anchor) {
          const data=Buffer.allocUnsafe(range.bytes);
          const read=await file.read(data,0,range.bytes,current.xmlpos);
          if (read.bytesRead===range.bytes && mediaDigest(data)===range.hash) {
            verified={buffer:data,text:data.toString('utf8')};
          }
        }
        if (!verified) {
          lookahead=state.lookahead=undefined;
          state.growth=undefined;
        }
      }
      const observedEnd=observedXmlEnd(state,precise,current,!!verified);
      const cap=Math.min(XML_READ_LIMIT,(lookahead?.end ?? observedEnd ?? stat.size)-current.xmlpos);
      const {buffer,text}=verified ?? await readXmlRange(file,current.xmlpos,cap,backlog,lookahead?.turn);
      const bytesRead=buffer.length;
      const atEnd = current.xmlpos + bytesRead >= stat.size;
      const sealed=current.closed===2 && atEnd && /<\/i>\s*$/.test(text);
      let nextPos=current.xmlpos, yieldAfterFirst=false;
      const batchSize=lookahead?.smallerBatches ? CHAT_BATCH_SIZE/2 : CHAT_BATCH_SIZE;
      for (const {records,final} of chatBatches(text,current.xmlpos,batchSize)) {
        if (!lookahead && (!final || bytesRead<cap) && (text.includes('<cbclock') || text.includes('cb="'))) {
          // Read ahead at most the former physical limit. Keep just the clock
          // samples across room turns, never the XML text or its open handle.
          let horizon=text, length=bytesRead, raw;
          if (length<cap) {
            const whole=Buffer.allocUnsafe(cap);
            buffer.copy(whole,0,0,length);
            length+=(await file.read(whole,length,cap-length,current.xmlpos+length)).bytesRead;
            raw=whole.subarray(0,length);
            // Sealed XML needs the full footer check. Incomplete UTF-8
            // must keep the original whole-read replacement behavior.
            horizon=current.closed===2 || !isUtf8(raw) ? raw.toString('utf8') : undefined;
          }
          const complete=current.closed===2 && current.xmlpos+length>=stat.size && /<\/i>\s*$/.test(horizon);
          if (this.store.closed || this.xmlStates.get(source.id)!==state) return;
          // After a slow window, give peers a turn at the first commit.
          // Hash that exact prefix so growth still uses the original clock
          // horizon. A single active source keeps its full first read.
          const batchBytes=!final && horizon===undefined ? records.at(-1).end-current.xmlpos : 0;
          yieldAfterFirst=hasPeers && state.slowWindow && batchBytes>0 && !atEnd;
          const first=yieldAfterFirst ? batchBytes : XML_ROOM_QUANTUM;
          const turn=batchBytes ? xmlTurnBytes(batchBytes) : XML_ROOM_QUANTUM;
          lookahead=biliProjectionWindow(this.store,source,horizon,complete,raw,first,turn);
          lookahead.turn=turn;
          lookahead.start=current.xmlpos;
          lookahead.size=stat.size;
          lookahead.anchor=recordingAnchor(precise);
          lookahead.end=current.xmlpos+lookahead.bytes;
          lookahead.signature=fingerprint(precise);
          lookahead.videoClosed=current.closed;
          if (length>XML_ROOM_QUANTUM) await yieldTurn();
        }
        // Revalidate after file I/O and each yield. A stop, seek/reindex or
        // deletion must not resurrect comments or rewind a committed cursor.
        if (this.store.closed || this.xmlStates.get(source.id)!==state ||
            !this.store.get(`SELECT 1 FROM sources s WHERE id=? AND xmlpos=? AND ${VISIBLE_SOURCE}`,source.id,nextPos)) return;
        // Smaller batches expire with the current clock window. Only the
        // first turn of the next backlog needs the previous window's cost.
        const measure=current.closed===0 && lookahead?.ranges && !lookahead.smallerBatches && records.length===CHAT_BATCH_SIZE;
        const began=measure?performance.now():0;
        nextPos=this.indexChatBatch(source,state,current,precise,buffer,nextPos,records,final && sealed,lookahead);
        if (measure) {
          lookahead.smallerBatches=performance.now()-began>XML_BATCH_BUDGET_MS;
          state.slowWindow=lookahead.smallerBatches;
        }
        if (lookahead) {
          lookahead.resume=nextPos;
          state.lookahead=!atEnd && nextPos<lookahead.end && nextPos>current.xmlpos ? lookahead : undefined;
        }
        if (yieldAfterFirst) break;
        if (!final) await yieldTurn();
      }
      // A writer can flush halfway through a character or XML record. Consume
      // the observation, but leave the byte cursor at the last complete event.
      const reached=observedEnd!==undefined && current.xmlpos+bytesRead>=observedEnd;
      if (reached) {
        state.growth.ends.shift();
        if (!state.growth.ends.length) state.growth=undefined;
      }
      // The recorder closes the <i> document when its XML writer is disposed.
      // Only seal after reading the actual EOF, never after a bounded backlog read.
      if (sealed && this.store.session(source.session)) {
        await sealDeferredRecordingXml(this.store,source,precise,file);
        state.complete = true;
        if (this.store.get('SELECT 1 FROM bili_chat_cleanup WHERE session=? LIMIT 1',source.session))
          this.pendingBiliCleanup.set(source.session,0);
      }
      else if (atEnd && interrupted) finishInterrupted();
      else if (!atEnd && (nextPos > current.xmlpos || reached)) {
        state.nextCheck=0;
        backlog?.add(source.id);
      }
    } finally { await file.close(); }
  }
  indexChatBatch(source,state,current,precise,buffer,from,records,sealed,lookahead) {
    let nextPos = from;
    const sync = [];
    const messages = [], lotteryMessages = [], density = [],gifts=[],senders=[],retractions=[];
    for (const {match,offset:byteOffset,end} of records) {
      // Keep paid messages out of the ordinary chat quota and index.
      nextPos = end;
      const attributes = xmlAttributes(match[2]);
      if (match[1] === 'cbclock') {
        const anchor=clockPoint(attributes);
        if (anchor) sync.push({anchor});
        continue;
      }
      if(match[1]==='gift'||match[1]==='guard'||match[1]==='sc'){
        const gift=giftFromXml(match[1],attributes,source,byteOffset,match[1]==='sc'?decodeXML(match[3]||''):'');
        if(gift)gifts.push(gift);continue;
      }
      if(match[1]==='sc_retract') {retractions.push(attributes.scid);continue;}
      if(match[1]==='density') {
        const local=Number(attributes.ts), count=Number(attributes.count), kept=Number(attributes.kept);
        if(Number.isSafeInteger(local)&&local>=0&&local<=366*86400&&Number.isSafeInteger(count)&&count>=0&&count<=1000000000&&Number.isSafeInteger(kept)&&kept>=0&&kept<=count&&kept<=2000) {
          density.push([source.session,source.id,source.start+local,count-kept]);
          if (attributes.cb==='1' && count>kept) sync.push({loss:count-kept});
        }
        continue;
      }
      // Time, colour, server stamp and sender all live in the same XML field.
      const fields=(attributes.p||'').split(',');
      const time = chatEventTime(attributes,source.start,fields[0]);
      const id = chatMessageId(source,byteOffset);
      const content = decodeXML(match[3] || '');
      if (match[1]==='d' && isClockedChat(attributes,time,source.start)) {
        const [, , , color, stamp] = fields;
        const sender=senderFromXml(attributes,source,this.store,state,fields);
        if (state.senderPlatform==='bilibili') {
          // Reserve the correction field before calibration fills the batch.
          sync.push({id, elapsed:time-source.start, stamp:Number(stamp), color:color||'16777215',
            user:attributes.user || '观众', text:content.slice(0,10000), sender,
            bridge:attributes.cb==='gap', lottery:/^(?:anchor|red-pocket):[1-9]\d{0,19}$/.test(attributes.lottery||''), corrected:undefined});
          continue;
        }
      }
      if (Number.isFinite(time) && !isLongChat(content)) {
        messages.push([id, source.session, source.id, time, attributes.user || '观众', content.slice(0, 10000), match[1], fields[3] || '16777215']);
        const sender=senderFromXml(attributes,source,this.store,state,fields);
        if(sender)senders.push([id,sender]);
        // Written only after the recorder observed an explicit lottery event,
        // matching its exact passphrase inside the server's activity window.
        if (/^(?:anchor|red-pocket):[1-9]\d{0,19}$/.test(attributes.lottery || '')) lotteryMessages.push(id);
      }
    }
    const pending=!sealed && !lookahead && sync.length ? {
      prior:state.clockWait?.cursor===from ? state.clockWait : undefined,cursor:nextPos
    } : undefined;
    let waiting;
    if (nextPos>from || sealed) this.store.transaction(() => {
      if (sync.length || sealed) waiting=indexBiliChat(this.store,source,sync,{
        closed:sealed,duration:current.duration,lookahead,pending,xmlAnchor:recordingAnchor(precise),
        xmlFingerprint:sealed?fingerprint(precise):undefined
      });
      if (nextPos <= from) return;
      const inserted=new Set();
      const counts=messages.length ? new Map() : null, rate=messages.length ? chatRate(this.store) : 0;
      for (const values of messages) {
        const second = Math.floor(values[3]);
        if (!counts.has(second)) counts.set(second,this.store.get("SELECT COUNT(*) AS count FROM danmaku WHERE session=? AND type='d' AND time>=? AND time<?",source.session,second,second+1).count);
        if (counts.get(second) >= rate) continue;
        if(this.store.run('INSERT OR IGNORE INTO danmaku VALUES(?,?,?,?,?,?,?,?)', ...values).changes){inserted.add(values[0]);counts.set(second,counts.get(second)+1);}
      }
      for(const [id,sender] of senders)saveSender(this.store,id,sender);
      for(const values of density)this.store.run('INSERT OR IGNORE INTO danmaku_density VALUES(?,?,?,?)',...values);
      for(const gift of gifts)saveGift(this.store,gift);
      for(const id of retractions)retractSuperChat(this.store,source.session,id);
      let changed=false;
      for (const id of lotteryMessages) if(this.store.run("INSERT OR IGNORE INTO danmaku_filters(message,reason) VALUES(?,'lottery')",id).changes&&!inserted.has(id))changed=true;
      // New rows and their flags become visible atomically to the rowid
      // cursor. Rebuild only when a previously indexed row is reclassified.
      if(changed)this.store.density?.invalidate(source.session);
      recordIndexedXml(this.store,source,precise,from,buffer.subarray(from-current.xmlpos,nextPos-current.xmlpos));
      this.store.run('UPDATE sources SET xmlpos=? WHERE id=?', nextPos, source.id);
      advanceSenderIndexes(this.store,source.id,from,nextPos);
    });
    // Publish the pending count only after the durable cursor commits.
    if (lookahead && waiting!==undefined) lookahead.waiting=waiting;
    state.clockWait=pending?.next;
    return nextPos;
  }
}

export async function* sourceStream(store, sourceId, from, to, { follow = false, signal, wholeSource = false, seamEnd, appendAt, onVideoPts } = {}) {
  let source = store.get('SELECT * FROM sources WHERE id=?', sourceId);
  if(!source||!store.session(source.session))throw new Error('素材不存在或已经删除。');
  const reader=acquireReader(store,sourceId);let original,recovered,live;
  try {
  const key = store.get('SELECT * FROM keyframes WHERE source=? AND time<=? ORDER BY time DESC LIMIT 1', sourceId, from) || store.get('SELECT * FROM keyframes WHERE source=? ORDER BY time LIMIT 1', sourceId);
  if (!key) throw new Error('正在等待可解码的关键帧。');
  if(wholeSource&&(source.closed!==2||Math.abs(from-source.start)>.001||key.seq!==0))throw new Error('完整来源复制需要已封口且从首片段开始的素材。');
  const base = (wholeSource ? source.start : key.time) - (appendAt ?? 0);
  // Each verified track has its own first repeated DTS. FLV interleaves the
  // tracks, so a video cut cannot end the audio reader or vice versa.
  const videoCutMs = seamEnd ? Math.round((seamEnd.videoCut-source.start)*1000) : Infinity;
  const audioCutMs = seamEnd ? Math.round((seamEnd.audioCut-source.start)*1000) : Infinity;
  const nearCut = seamEnd && to >= Math.min(seamEnd.videoCut,seamEnd.audioCut);
  const readEnd = nearCut ? Math.max(seamEnd.audioCut,seamEnd.videoCut) : to;
  const discardAtSeam = (tag,ms) => seamEnd && (tag[0]===9
    ? ms>=videoCutMs || tag[12]===2 : ms>=audioCutMs);
  const clock = new RecordingClock(Math.max(0, key.time - source.start) * 1000);
  let firstVideo=wholeSource;
  let absolute;
  if(reader.mode==='direct') {
    verifyDirectKeyframes(store,sourceId,key.seq);
    absolute=store.get('SELECT raw_offset FROM direct_keyframes WHERE source=? AND seq=? AND chunk_offset=?',sourceId,key.seq,key.offset)?.raw_offset;
    if(!Number.isSafeInteger(absolute)||absolute<13)throw new Error('完整原片的定位索引缺失，请检查素材。');
    const stat=await checkedFile(path.join(store.root,'originals'),source.path);
    if(fingerprint(stat)!==reader.storage.fingerprint){
      if(!metadataOnlyChange(stat,reader.storage.fingerprint))throw new Error('完整原片在整理后发生变化，无法安全读取，请恢复原文件。');
      const last=store.get('SELECT seq FROM chunks WHERE source=? AND start<=? ORDER BY seq DESC LIMIT 1',sourceId,readEnd+.1);
      recovered=verifiedDirectChunks(store,source,key.seq,last?.seq??key.seq,{signal});
    }
    if(wholeSource)absolute=13;
    if(!recovered){
      original=await fs.open(source.path,'r');
      if(fingerprint(await original.stat({bigint:true}))!==reader.storage.fingerprint)throw new Error('完整原片在打开时发生变化，请恢复原文件。');
    }
  }
  if (appendAt == null) yield FLV_HEADER;
  let header = JSON.parse(store.get('SELECT header FROM chunk_identities WHERE source=? AND seq=?',sourceId,key.seq)?.header||source.header);
  if (appendAt == null) for (const name of ['video','audio']) if (header[name]) yield retime(Buffer.from(header[name], 'base64'), 0);
  if(original) {
    // originalTags owns the read buffer. Batch only contiguous complete tags,
    // preserving order around cuts, ignored metadata and codec transitions.
    let head=null,length=0;
    for await(const {tag} of originalTags(original,absolute,{signal})) {
      if (signal?.aborted) return;
      if (head && (head.buffer!==tag.buffer || head.byteOffset+length!==tag.byteOffset ||
          length>=STREAM_BATCH_BYTES || isCodecHeader(tag))) {
        yield Buffer.from(head.buffer,head.byteOffset,length);
        head=null;length=0;
        if (signal?.aborted) return;
      }
      if(!isMedia(tag))continue;
      const milliseconds = isCodecHeader(tag) ? timestamp(tag) : clock.read(tag);
      if (milliseconds === null) continue;
      const global=source.start+milliseconds/1000;
      if(global>readEnd+.1)break;
      if(isCodecHeader(tag)) {
        const name=tag[0]===9?'video':'audio',next={...header,[name]:tag.toString('base64')};
        if(codecHeaderSignature(next)!==codecHeaderSignature(header))yield retime(tag,(global-base)*1000);
        header=next;continue;
      }
      if(discardAtSeam(tag,milliseconds)) continue;
      if(firstVideo&&tag[0]===9){if(!keyframe(tag))throw new Error('完整来源的首帧不是关键帧，无法直接复制。');firstVideo=false;}
      const outputMs=Math.round((global-base)*1000);
      if(onVideoPts && videoData(tag))onVideoPts(outputMs+tag.readIntBE(13,3));
      writeTimestamp(tag,outputMs);
      head??=tag; length+=tag.length;
    }
    if (head && !signal?.aborted) yield Buffer.from(head.buffer,head.byteOffset,length);
    return;
  }
  if (reader.mode==='chunks') live=liveRangeReader(store,source);
  let seq = key.seq, first = true;
  while (!signal?.aborted) {
    const chunk = store.get('SELECT * FROM chunks WHERE source=? AND seq=?', sourceId, seq);
    if (!chunk) {
      source = store.get('SELECT * FROM sources WHERE id=?', sourceId);
      if(!source||!store.session(source.session))return;
      if (!follow || source.closed === 2 || source.error) return;
      await new Promise(resolve => setTimeout(resolve, 120)); continue;
    }
    if(chunk.start>readEnd+.1)return;
    const sealed=recovered?(await recovered.next()).value:await readSealedChunk(store,chunk,live);
    if(!sealed||recovered&&sealed.chunk.seq!==chunk.seq)throw new Error('完整原片的片段验证记录不完整，无法安全读取。');
    const data=sealed.data,part=first&&!wholeSource?data.subarray(key.offset):data;
    if(sealed.header&&codecHeaderSignature(sealed.header)!==codecHeaderSignature(header)) {
      for(const name of ['video','audio'])if(sealed.header[name]&&codecHeaderSignature({[name]:sealed.header[name]})!==codecHeaderSignature({[name]:header[name]})) {
        const tag=Buffer.from(sealed.header[name],'base64');
        yield retime(tag,(source.start+timestamp(tag)/1000-base)*1000);
      }
      header=sealed.header;
    }
    // readFile owns this buffer. Retiming it never changes the stored chunk.
    // Keep complete FLV tags together and flush each chunk's tail immediately
    // so a live preview never waits for a future chunk to fill a batch.
    let batchStart = 0, batchEnd = 0;
    for (const { tag, offset } of tags(part).items) {
      if (signal?.aborted) return;
      const milliseconds = clock.read(tag);
      if (milliseconds === null || discardAtSeam(tag,milliseconds)) {
        if (batchEnd > batchStart) yield part.subarray(batchStart, batchEnd);
        batchStart = batchEnd = offset + tag.length;
        continue;
      }
      if(firstVideo&&tag[0]===9){if(!keyframe(tag))throw new Error('完整来源的首帧不是关键帧，无法直接复制。');firstVideo=false;}
      const global = source.start + milliseconds / 1000;
      if (global > readEnd + 0.1) {
        if (batchEnd > batchStart) yield part.subarray(batchStart, batchEnd);
        return;
      }
      const outputMs=Math.round((global-base)*1000);
      if(onVideoPts && videoData(tag))onVideoPts(outputMs+tag.readIntBE(13,3));
      writeTimestamp(tag,outputMs);
      batchEnd = offset + tag.length;
      if (batchEnd - batchStart >= STREAM_BATCH_BYTES) {
        yield part.subarray(batchStart, batchEnd);
        batchStart = batchEnd;
      }
    }
    if (batchEnd > batchStart && !signal?.aborted) yield part.subarray(batchStart, batchEnd);
    first = false; seq++;
  }
  } finally {
    try { await recovered?.return(); }
    finally {try { await (original||live)?.close(); } finally { reader.release(); }}
  }
}

export function seekBase(store, sourceId, time) {
  return store.get('SELECT time FROM keyframes WHERE source=? AND time<=? ORDER BY time DESC LIMIT 1', sourceId, time)?.time ?? store.get('SELECT time FROM keyframes WHERE source=? ORDER BY time LIMIT 1', sourceId)?.time;
}

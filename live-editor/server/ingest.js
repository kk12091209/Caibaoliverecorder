import { isUtf8 } from 'node:buffer';
import { startTrackScan, observeHeader, observePacket, finishTrackScan } from './recording-track-scan.js';
import { observePartSync, pairFull, pairWindowsPart } from './windows-live-parts.js';
import { indexWriteStages, syncLiveIndex } from './live-index-sync.js';
import { audioGrid } from './bili-clock-continuity.js';
import { insertChunkIndex, liveRangeIndex, rememberRange, sealedDraft, commitSealedDraft } from './original-index.js';
import { cleanFinishedBiliChat } from './bili-chat-cleanup.js';
import { biliProjectionWindow, indexBiliChat } from './bili-chat-sync.js';
import { sealDeferredRecordingXml } from './recording-file-receipts.js';
import { observeClosedRecording, truncatedRecordingTail } from './interrupted-recording-receipts.js';
import { CHAT_BATCH_SIZE, chatBatches, chatEventPattern } from './chat-xml.js';
import fs from 'node:fs/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import path from 'node:path';
import { collectRecordingContent, recordingAnchor } from './recording-content.js';
import { fingerprint, tags } from './storage-files.js';
import { mediaDigest, codecHeaderSignature } from './source-range-identity.js';
import { RecordingClock } from './flv-clock.js';
import { hasRecordingSpace, isRecordingSpaceError } from './recording-disk-space.js';
import { keyframe } from './source-stream.js';
import { commitChatBatch, stageChatBatch } from './chat-index.js';

export {tags} from './storage-files.js';
export {timestamp} from './flv-clock.js';

export { FLV_HEADER, retime, sourceStream, seekBase } from './source-stream.js';

const LIVE_READ_BYTES = 1024 * 1024;
const deferLargeRead = Symbol('defer large live read');
const deferLargeChat = Symbol('defer large chat read');
const ARCHIVE_XML_BATCH = 4;
const DRAFT_TAG_BATCH = 8192;
const XML_READ_LIMIT = 4 * 1024 * 1024;
const XML_ROOM_QUANTUM = 64 * 1024;
const XML_BATCH_BUDGET_MS = 16;
const MAX_OBSERVED_ENDS = 2 * XML_READ_LIMIT / XML_ROOM_QUANTUM;
const INGEST_INTERVAL_MS = 250;
const SPACE_RECHECK_MS = 30000;
const VISIBLE_SOURCE = "EXISTS (SELECT 1 FROM sessions WHERE id=s.session AND deleted_at='')";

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
function mediaBytes(state,scatter) {
  const first=state.parts[0],last=state.parts.at(-1);
  if (first.buffer===last.buffer && last.byteOffset+last.length-first.byteOffset===state.bytes &&
      state.parts.every((part,i,all)=>!i || (part.buffer===first.buffer &&
        part.byteOffset===all[i-1].byteOffset+all[i-1].length)))
    return Buffer.from(first.buffer,first.byteOffset,state.bytes);
  // At a live checkpoint each physical read usually contributes many
  // consecutive tags. Use one vector per span for both the digest and I/O.
  if (scatter && state.bytes>=256*1024 && state.parts.length<=256) {
    const spans=[];
    let start=first,previous=first;
    for (let i=1;i<=state.parts.length;i++) {
      const next=state.parts[i],end=previous.byteOffset+previous.length;
      if (!next || next.buffer!==start.buffer || next.byteOffset!==end) {
        spans.push(start===previous ? start : Buffer.from(start.buffer,start.byteOffset,end-start.byteOffset));
        start=next;
      }
      previous=next;
    }
    return spans;
  }
  return Buffer.concat(state.parts,state.bytes);
}

// A live read may straddle a second boundary. A page belongs to the
// last sequence retaining its slices, until that sequence is durable.
// Bound the cache independently of video size and stop using it on stalls.
function livePage(state,size) {
  if (size<32*1024 || size>512*1024) return;
  const pages=state.pages??=[];
  let page=pages.find(item=>item.seq!==state.seq && item.data.length>=size);
  if (!page) {
    if (pages.length>=5) return;
    page={data:Buffer.allocUnsafeSlow(Math.ceil(size/65536)*65536)};
    pages.push(page);
  }
  return page;
}

export class Ingestor {
  constructor(store, { now = Date.now, platform = process.platform, xmlRetryMs = 30000, maxBufferedBytes = 64 * 1024 * 1024, maxTotalBufferedBytes = 256 * 1024 * 1024, maxBufferedTags = 100000, stalledMediaMs = 30000 } = {}) {
    for(const value of [maxBufferedBytes,maxTotalBufferedBytes,maxBufferedTags,stalledMediaMs])if(!Number.isSafeInteger(value)||value<=0)throw new Error('索引缓存预算必须是正整数。');
    this.windowsParts = platform==='win32';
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
  queueHistoryXml(id,active) {
    if (!active.has(id) && !this.xmlStates.get(id)?.complete &&
        !this.pendingXml.has(id) && !this.sleepingXml.has(id)) this.historyXml.add(id);
  }
  archiveXmlBatch(active) {
    const now = this.now();
    if (now >= this.nextHistoryCheck) {
      // Pending recoveries need every sibling XML. Put them ahead of cold
      // discovery on startup, without letting them evict existing FIFO work.
      const priority=this.store.all(`SELECT s.id FROM (SELECT DISTINCT session FROM bili_chat_cleanup) q
        JOIN sources s ON s.session=q.session WHERE s.closed=2 AND s.error='' AND ${VISIBLE_SOURCE}`);
      const history = new Set(this.store.all(`SELECT s.id FROM sources s WHERE s.closed=2 AND s.error='' AND ${VISIBLE_SOURCE}`).map(row => row.id));
      for (const {id} of priority) this.queueHistoryXml(id,active);
      for (const id of this.xmlStates.keys()) if (!active.has(id) && !history.has(id)) {
        this.xmlStates.delete(id); this.pendingXml.delete(id); this.sleepingXml.delete(id);
      }
      for (const id of this.historyXml) if (!history.has(id)) this.historyXml.delete(id);
      for (const id of history) this.queueHistoryXml(id,active);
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
  // Only warm, independent live rooms can share a read turn. Keep recovery,
  // session transitions and the first read of every file on the serial path.
  liveBatch(rows, start) {
    // Only macOS has been measured with several simultaneous file syncs.
    if (process.platform!=='darwin' || rows[start+2]?.closed!==0 || this.waitingForSpace.size) return;
    let buffered=0;
    for (const state of this.states.values()) buffered+=state.bytes;
    const group=[];
    for (let i=start; i<rows.length && group.length<4; i++) {
      const row=rows[i], state=this.states.get(row.id);
      if (row.closed!==0 || !state?.checkedOwner || state.draft ||
          state.bytes+LIVE_READ_BYTES>this.maxBufferedBytes ||
          buffered+LIVE_READ_BYTES>this.maxTotalBufferedBytes ||
          group.some(other=>other.session===row.session || other.path===row.path || other.xml===row.xml)) break;
      buffered+=LIVE_READ_BYTES;
      group.push(row);
    }
    return group.length>=3 ? group : undefined;
  }
  async ingestSource(source,backlog,hasPeers,generation,cap) {
    this.historyXml.delete(source.id); this.pendingXml.delete(source.id); this.sleepingXml.delete(source.id);
    const wait=this.waitingForSpace.get(source.id);
    if (wait) {
      if (this.now()<wait.nextCheck) return;
      wait.nextCheck=this.now()+SPACE_RECHECK_MS;
      if (!await hasRecordingSpace(wait.directory) || !this.store.session(source.session)) return;
    }
    try {
      if (await this.readSource(source,true,cap)===deferLargeRead) return deferLargeRead;
      if (generation!==this.generation) return;
      const task=await this.readDanmaku(source,backlog,hasPeers,cap!==undefined);
      if (wait) this.waitingForSpace.delete(source.id);
      if (source.closed===1 && !this.states.has(source.id)) this.queueXml(source.id);
      return task;
    } catch (error) { this.sourceError(source,error); }
  }
  async readDeferredChat(source,backlog) {
    try { await this.readDanmaku(source,backlog,true); }
    catch (error) { this.sourceError(source,error); }
  }
  async writeActiveChats(tasks,backlog,generation) {
    if (this.store.closed) return;
    try {
      this.store.transaction(() => {
        for (const task of tasks) {
          const {source,state,from}=task;
          if (this.xmlStates.get(source.id)!==state || !this.store.get(
            `SELECT 1 FROM sources s WHERE id=? AND session=? AND xmlpos=? AND closed=0 AND error='' AND ${VISIBLE_SOURCE}`,
            source.id,source.session,from)) continue;
          task.write();
          task.accepted=true;
        }
      });
    } catch {
      // A failed group has no committed cursor. Reread each file independently
      // to keep an error in one room from suppressing the others.
      for (const {source} of tasks) {
        if (generation!==this.generation) return;
        await this.readDeferredChat(source,backlog);
      }
      return;
    }
    for (const task of tasks) if (task.accepted) task.publish();
  }
  async ingestGroup(group,backlog,generation) {
    // Drain all readers before retrying a large input or releasing the tick.
    const results=await Promise.allSettled(group.map(row=>
      this.ingestSource(row,backlog,true,generation,LIVE_READ_BYTES)));
    if (generation!==this.generation) return;
    const tasks=results.map(result=>result.value).filter(task=>task?.write);
    if (tasks.length) await this.writeActiveChats(tasks,backlog,generation);
    for (const [i,result] of results.entries()) {
      if (generation!==this.generation) return;
      if (result.status==='rejected') throw result.reason;
      if (result.value===deferLargeRead) await this.ingestSource(group[i],backlog,true,generation);
      if (result.value===deferLargeChat) await this.readDeferredChat(group[i],backlog);
    }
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
      for (let i=0;i<rows.length;) {
        if (generation!==this.generation) return;
        const group=this.liveBatch(rows,i);
        if (!group) {
          await this.ingestSource(rows[i++],backlog,active.size>1,generation);
          continue;
        }
        await this.ingestGroup(group,backlog,generation);
        i+=group.length;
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
  async readSource(source,allowDirect=true,cap=Infinity) {
    if (source.closed === 2) { this.states.delete(source.id); return; }
    let state = this.states.get(source.id);
    if (!state) {
      const max = this.store.get('SELECT MAX(seq) AS seq FROM chunks WHERE source=?', source.id);
      state = { scan:source.pos===13&&max.seq==null?startTrackScan():null, pos: source.pos, seq: (max.seq ?? -1) + 1, header: JSON.parse(source.header), parts: [], keys: [], bytes: 0, start: null, end: source.duration, boundary: 0, clock: new RecordingClock(source.duration * 1000), mediaTime: null, mediaProgressAt: this.now() };
      this.states.set(source.id, state);
    }
    const file = await fs.open(source.path, 'r');
    try {
      const stat = await file.stat({bigint:true}), fileSize=Number(stat.size);
      if (fileSize-state.pos>cap) return deferLargeRead;
      if (source.closed===1) observeClosedRecording(this.store,source,source.path,stat);
      const health=this.healthState(source.id),initialPos=state.pos;
      health.observedAt=this.now();health.lastIngestAt=health.observedAt;health.unreadBytes=Math.max(0,fileSize-state.pos);
      if (state.pages && (cap!==LIVE_READ_BYTES || fileSize<=state.pos || this.states.size>4)) state.pages=undefined;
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
      if(state.pairAt!=null&&(source.closed!==0||this.now()<state.pairAt))
        await this.flush(source,state,file,stat);
      const priorMediaTime=state.mediaTime;
      let scanned = 0, incompleteTail = false;
      while (state.pos < fileSize && scanned < 32 * 1024 * 1024) {
        const size = Math.min(20 * 1024 * 1024, fileSize - state.pos);
        const page=cap===LIVE_READ_BYTES && this.states.size<=4 &&
          this.maxBufferedBytes>=3*LIVE_READ_BYTES && this.maxTotalBufferedBytes>=12*LIVE_READ_BYTES
          ? livePage(state,size) : undefined;
        const buffer=page?.data ?? (state.draft ? await state.draft.read(file,state.pos) : Buffer.allocUnsafe(size));
        const bytesRead=state.draft ? buffer.length : (await file.read(buffer,0,size,state.pos)).bytesRead;
        // A sealed original can contain many tiny tags. Bound the temporary
        // descriptors and resume from the first byte of the next complete tag.
        const { items, consumed } = tags(buffer.subarray(0,bytesRead),state.draft ? DRAFT_TAG_BATCH : Infinity,false);
        const initialSeq=state.seq,priorParts=state.parts.length,priorBytes=state.bytes;
        if (!consumed) { incompleteTail = true; break; }
        state.draft?.observe(state.pos,buffer.subarray(0,consumed));
        if (source.closed===0) collectRecordingContent(state,stat,state.pos,buffer.subarray(0,consumed));
        for (const tag of items) {
          const type = tag[0];
          if (type === 8 || type === 9) {
            if (type === 9 && (tag[11] & 15) !== 7) throw new Error('当前剪辑预览仅支持 H.264。请将录制画质设为 AVC；原始录制不会被停止。');
            const isHeader = (type === 9 || tag[11] >> 4 === 10) && tag[12] === 0;
            if (isHeader) {
              const name=type===9?'video':'audio',next={...state.header,[name]:tag.toString('base64')};
              // Do not attach a newly arrived SPS/PPS or AAC config to media
              // buffered under the previous codec epoch.
              const changed=(state.bytes || state.draft && state.seq) &&
                codecHeaderSignature(next)!==codecHeaderSignature(state.header);
              if(state.scan)observeHeader(state.scan,tag,changed,state.end);
              if (changed) {
                if (state.draft) state.draft.unsupported=true;
                await this.flush(source,state,file,stat);
              }
              state.header=next;
            }
            else {
              const milliseconds = state.clock.read(tag), time = (milliseconds ?? state.clock.latest) / 1000;
              if(state.scan)observePacket(state.scan,tag,milliseconds);
              if (type===8 && !state.seq && state.audioGrid!==null) audioGrid(this,source,state,tag,milliseconds);
              if(state.mediaTime===null||state.clock.latest>state.mediaTime){state.mediaTime=state.clock.latest;state.mediaProgressAt=this.now();}
              else if(this.now()-state.mediaProgressAt>=this.stalledMediaMs)throw new Error('素材持续收到数据但时间戳长时间未推进，已暂停索引并保留原始录制。');
              if(milliseconds===null&&state.clock.negativePackets===1)this.store.diagnostics?.record('录制时间戳',`素材 ${source.id} 出现负时间戳，已保留原始数据并阻止异常时长`,{level:'警告'});
              if(state.bytes&&state.pairAt!=null&&pairFull(state,tag)){
                await this.flush(source,state,file,stat);
              }else if(milliseconds!==null&&state.bytes&&time>=state.boundary){
                if(!this.windowsParts||!pairWindowsPart(this,source,state,stat,time,tag,items.at(-1)))
                  await this.flush(source,state,file,stat);
              }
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
        // The tag slices already own this entire read when no bytes were
        // skipped. Only detach a partial tail that would pin unused storage.
        if (!state.draft && (source.closed===0 || state.pos<fileSize)) {
          const samePart=initialSeq===state.seq;
          const retained=state.bytes-(samePart ? priorBytes : 0);
          if (page) {
            if (retained) page.seq=state.seq;
          } else if (retained!==buffer.buffer.byteLength) {
            for (let i=samePart?priorParts:0;i<state.parts.length;i++) state.parts[i]=Buffer.from(state.parts[i]);
          }
        }
        scanned += consumed;
        if (state.draft && items.length===DRAFT_TAG_BATCH) {
          await yieldTurn();
          if (this.store.closed || this.states.get(source.id)!==state) return;
        }
      }
      // Consume this tick's packets before expiring a pair. The next grid
      // boundary can be waiting in the read at exactly the one-second mark.
      // A progressing stream gets at most one poll of scheduling jitter.
      if(state.pairAt!=null){
        const age=this.now()-state.pairAt;
        if(age<0||age>=1000+INGEST_INTERVAL_MS||(age>=1000&&state.mediaTime===priorMediaTime))
          await this.flush(source,state,file,stat);
      }
      if (source.closed === 1 && (state.pos >= fileSize || incompleteTail && state.draft)) {
        await this.flush(source,state,file,stat);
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
        finishTrackScan(this.store,source,state);
        this.states.delete(source.id);
        await this.store.indexRecordingSeams?.(source.session,source.id);
      } else if (source.closed === 1 && incompleteTail) {
        // A crashed writer may leave a partial final tag; preserve original bytes and report the truncated tail.
        await this.flush(source,state,file,stat);
        this.store.run('UPDATE sources SET closed=2,pos=?,error=? WHERE id=?', state.pos, truncatedRecordingTail, source.id);
        this.states.delete(source.id);
      }
      if(state.pos>initialPos)health.lastProgressAt=this.now();
    } catch (error) {
      if (state.draft && this.states.get(source.id)===state) this.states.delete(source.id);
      throw error;
    } finally { await file.close(); }
  }
  async flush(source,state,original,stat) {
    if (!state.bytes) return;
    const health=this.healthState(source.id),started=this.now();health.inFlightWriteSince=started;
    health.commitConfirmed=false;
    const stage=indexWriteStages(health);
    stage(state.draft?'scan':'open');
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
      const data=mediaBytes(state,process.platform==='darwin' && source.closed===0 && this.states.size>=3);
      // One directory per writer. If a volume is remounted mid-recording
      // the next failed open still takes the original mkdir/retry path.
      let out,sha;
      if (state.folder===folder) {
        try { out=await fs.open(target+'.tmp','w'); }
        catch(error) { if (error.code!=='ENOENT') throw error; }
      }
      if (!out) {
        await fs.mkdir(folder,{recursive:true});
        state.folder=folder;
        out=await fs.open(target+'.tmp','w');
      }
      try {
        stage('write');
        if (Array.isArray(data)) {
          const {bytesWritten}=await out.writev(data);
          // A short vector write already advanced the file position.
          if (bytesWritten<state.bytes) await out.writeFile(Buffer.concat(data,state.bytes).subarray(bytesWritten));
        } else await out.writeFile(data);
        // Hash immutable bytes while the filesystem confirms durability.
        // Always drain the sync before closing the handle or publishing.
        const measure=this.windowsParts&&source.closed===0;
        const startSync=measure?performance.now():0;
        const synced=syncLiveIndex({store:this.store,source,state,original,stat,out,stage},this.windowsParts?null:undefined);
        try {sha=mediaDigest(data);}
        finally {await synced;}
        if(measure){
          const elapsed=performance.now()-startSync;
          observePartSync(state,elapsed);
          health.maxPartSyncMs=Math.max(health.maxPartSyncMs||0,elapsed);
        }
      }
      catch (error) {
        // Release a short write's bytes through its own handle. A later pass
        // rebuilds this sequence from the unchanged, committed FLV offset.
        if (isRecordingSpaceError(error)) await out.truncate(0).catch(()=>{});
        throw error;
      } finally { stage('close');await out.close(); }
      stage('rename');
      await fs.rename(target + '.tmp', target);
      const header=JSON.stringify(state.header);
      stage('stat');
      const sealed=fingerprint(await fs.stat(target,{bigint:true}));
      stage('index');
      this.store.transaction(() => {
        if (!this.store.get(`SELECT 1 FROM sources s WHERE s.id=? AND s.closed<2 AND ${VISIBLE_SOURCE}`,source.id)) {
          throw Object.assign(new Error('素材已不再接收过渡片段。'),{code:'ENOENT'});
        }
        insertChunkIndex(this.store,source.id,{seq:state.seq,start,end,target,bytes:state.bytes,
          sha,header,keys:state.keys},sealed);
        this.store.run('UPDATE sources SET pos=?,header=?,duration=MAX(duration,?) WHERE id=?', state.pos, header, state.end, source.id);
        this.store.run('UPDATE sessions SET duration=MAX(duration,?) WHERE id=?', end, source.session);
      });
      // The parser may consume tags between commits. Only a successfully
      // committed cursor proves a new recoverable chunk to the live policy.
      if(state.pairAt!=null){
        health.pairedParts=(health.pairedParts||0)+1;
        state.pairAt=null;
      }
      health.committedAt=this.now();
      health.committedPos=state.pos;
      health.commitConfirmed=true;
      rememberRange(state);
    }
    state.seq++; state.parts = []; state.keys = []; state.bytes = 0; state.start = null;
    } finally {
      stage(null);
      health.writeLatencyMs=Math.max(0,this.now()-started);
      if(health.writeLatencyMs>1500)health.longWriteAt=this.now();
      health.inFlightWriteSince=null;
    }
  }
  async readDanmaku(source,backlog,hasPeers=false,grouped=false) {
    if (!source.xml) {
      this.xmlStates.set(source.id,{complete:true});
      return;
    }
    const previous=this.xmlStates.get(source.id);
    if (previous?.ioRetryAt>this.now()) return;
    try {
      const task=await this.readAvailableDanmaku(source,backlog,hasPeers,grouped);
      if (previous?.ioRetryAt) delete previous.ioRetryAt;
      return task;
    } catch (error) {
      const state=this.xmlStates.get(source.id);
      if (!state || !isRecordingSpaceError(error) && !['EACCES','EPERM','EBUSY','EIO','ESTALE','ENODEV','ENXIO','EMFILE','ENFILE','ETIMEDOUT','EISDIR'].includes(error.code)) throw error;
      if (!state.ioRetryAt) this.store.diagnostics?.record('弹幕索引',`素材 ${source.id} 的弹幕文件暂时无法读取（${error.code}），稍后重试。`,{level:'警告'});
      state.complete=false;
      state.nextCheck=state.ioRetryAt=this.now()+this.xmlRetryMs;
    }
  }
  xmlState(id) {
    let state=this.xmlStates.get(id);
    if (!state) {
      state={complete:false,nextCheck:0,signature:null,changedAt:this.now()};
      this.xmlStates.set(id,state);
    }
    return state;
  }
  async readAvailableDanmaku(source,backlog,hasPeers,grouped) {
    const previous = this.xmlStates.get(source.id);
    if (source.closed === 2 && (previous?.complete || previous?.nextCheck > this.now())) return;
    const current=this.store.get(`SELECT xmlpos,closed,duration FROM sources s WHERE id=? AND session=? AND ${VISIBLE_SOURCE}`,source.id,source.session);
    if (!current) return;
    const state = this.xmlState(source.id);
    if (source.closed < 2) state.complete = false;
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
      // Never multiply an oversized or backlogged XML read by the group size.
      if (grouped && (current.closed!==0 || state.lookahead || state.growth ||
          precise.size>BigInt(current.xmlpos+XML_ROOM_QUANTUM))) return deferLargeChat;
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
        // Coalesce at most four small, complete, independent live batches.
        // Recheck each cursor at commit. Gifts and multi-turn reads retain
        // the full per-source path and its original error handling.
        if (grouped && final && atEnd && nextPos===current.xmlpos &&
            records.length>0 && records.length<=64 && bytesRead<=16*1024 &&
            records.every(({match})=>match[1]==='d' || match[1]==='cbclock')) {
          return stageChatBatch(this.store,source,state,current,precise,buffer,records);
        }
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
    return commitChatBatch(this.store,source,state,current,precise,buffer,from,records,sealed,lookahead);
  }
}

import {recordIndexedXml,observeClosedRecording,truncatedRecordingTail} from './interrupted-recording-receipts.js';
import { decodeXML, chatEventPattern, xmlAttributes } from './chat-xml.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {collectRecordingContent} from './recording-content.js';
import { acquireReader, checkedFile, fingerprint, originalTags, isMedia, isCodecHeader, tags } from './storage-files.js';
import { chatRate, isLongChat } from './chat-rules.js';
import {mediaDigest,keyframesDigest,codecHeaderSignature,readSealedChunk,verifyDirectKeyframes,metadataOnlyChange,verifiedDirectChunks} from './source-range-identity.js';
import {timestamp, RecordingClock} from './flv-clock.js';
import {giftFromXml,retractSuperChat,saveGift} from './gifts.js';
import {senderFromXml,saveSender} from './senders.js';
import {hasRecordingSpace,isRecordingSpaceError} from './recording-disk-space.js';
export {tags} from './storage-files.js';
export {timestamp} from './flv-clock.js';

export const FLV_HEADER = Buffer.from([70,76,86,1,5,0,0,0,9,0,0,0,0]);
function writeTimestamp(tag, ms) { const value = Math.max(0, Math.round(ms)) >>> 0; tag.writeUIntBE(value & 0xffffff, 4, 3); tag[7] = value >>> 24; }
export function retime(tag, ms) { const b = Buffer.from(tag); writeTimestamp(b, ms); return b; }
const STREAM_BATCH_BYTES = 256 * 1024;
const ARCHIVE_XML_BATCH = 4;
const SPACE_RECHECK_MS = 30000;
const VISIBLE_SOURCE = "EXISTS (SELECT 1 FROM sessions WHERE id=s.session AND deleted_at='')";
function videoData(b) { return b[0] === 9 && b.length > 16 && b[12] === 1; }
function keyframe(b) { return videoData(b) && b[11] >> 4 === 1; }

export class Ingestor {
  constructor(store, { now = Date.now, xmlRetryMs = 30000, maxBufferedBytes = 64 * 1024 * 1024, maxTotalBufferedBytes = 256 * 1024 * 1024, maxBufferedTags = 100000, stalledMediaMs = 30000 } = {}) {
    for(const value of [maxBufferedBytes,maxTotalBufferedBytes,maxBufferedTags,stalledMediaMs])if(!Number.isSafeInteger(value)||value<=0)throw new Error('索引缓存预算必须是正整数。');
    this.store = store; store.ingestor=this; this.states = new Map(); this.xmlStates = new Map(); this.health = new Map(); this.now = now; this.xmlRetryMs = xmlRetryMs; this.busy = false; this.timer = null;
    this.pendingXml = new Set(); this.historyXml = new Set(); this.sleepingXml = new Map(); this.nextHistoryCheck = 0;
    this.waitingForSpace = new Map();
    this.maxBufferedBytes=maxBufferedBytes;this.maxTotalBufferedBytes=maxTotalBufferedBytes;this.maxBufferedTags=maxBufferedTags;this.stalledMediaMs=stalledMediaMs;
  }
  checkBuffer(state,tag) {
    if(state.bytes+tag.length>this.maxBufferedBytes)throw new Error('此路素材的未落盘索引缓存超过上限，已暂停索引并保留原始录制。');
    if(state.parts.length>=this.maxBufferedTags)throw new Error('此路素材的未落盘数据包过多，已暂停索引并保留原始录制。');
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
  start() { this.timer = setInterval(() => this.tick().catch(e => { this.lastError = e.message; }), 250); }
  stop() {
    clearInterval(this.timer); this.states.clear(); this.xmlStates.clear();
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
      const history = new Set(this.store.all(`SELECT s.id FROM sources s WHERE s.closed=2 AND s.error='' AND ${VISIBLE_SOURCE}`).map(row => row.id));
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
    try {
      const rows = this.store.all(`SELECT s.* FROM sources s WHERE s.closed<2 AND s.error='' AND ${VISIBLE_SOURCE} ORDER BY s.closed`);
      const active=new Set(rows.map(source=>source.id));
      for(const id of this.states.keys())if(!active.has(id))this.states.delete(id);
      for(const id of this.waitingForSpace.keys())if(!active.has(id))this.waitingForSpace.delete(id);
      for (const source of rows) {
        this.historyXml.delete(source.id); this.pendingXml.delete(source.id); this.sleepingXml.delete(source.id);
        const wait=this.waitingForSpace.get(source.id);
        if (wait) {
          if (this.now()<wait.nextCheck) continue;
          wait.nextCheck=this.now()+SPACE_RECHECK_MS;
          if (!await hasRecordingSpace(wait.directory) || !this.store.session(source.session)) continue;
        }
        try {
          await this.readSource(source); await this.readDanmaku(source);
          if (wait) this.waitingForSpace.delete(source.id);
          if (source.closed === 1 && !this.states.has(source.id)) this.queueXml(source.id);
        } catch (error) { this.sourceError(source, error); }
      }
      await this.store.linkmic?.tick(this.waitingForSpace.size ? rows.filter(row=>!this.waitingForSpace.has(row.id)) : rows);
      for (const id of this.archiveXmlBatch(active)) {
        const source = this.store.get(`SELECT s.* FROM sources s WHERE s.id=? AND s.closed=2 AND s.error='' AND ${VISIBLE_SOURCE}`, id);
        if (!source) { this.xmlStates.delete(id); continue; }
        try { await this.readDanmaku(source); this.queueXml(id); }
        catch (error) { this.xmlStates.delete(id); this.sourceError(source, error); }
      }
    } finally { this.busy = false; }
  }
  async readSource(source) {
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
      if (state.pos === 13 && !state.parts.length) {
        const head = Buffer.alloc(13); await file.read(head, 0, 13, 0);
        if (head.toString('ascii', 0, 3) !== 'FLV' || head.readUInt32BE(5) !== 9) throw new Error('当前版本需要标准 FLV 录制文件。');
      }
      let scanned = 0, incompleteTail = false;
      while (state.pos < fileSize && scanned < 32 * 1024 * 1024) {
        const size = Math.min(20 * 1024 * 1024, fileSize - state.pos);
        const buffer = Buffer.alloc(size); const { bytesRead } = await file.read(buffer, 0, size, state.pos);
        const { items, consumed } = tags(buffer.subarray(0, bytesRead));
        if (!consumed) { incompleteTail = true; break; }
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
              if(state.parts.length&&codecHeaderSignature(next)!==codecHeaderSignature(state.header))await this.flush(source,state);
              state.header=next;
            }
            else {
              const milliseconds = state.clock.read(tag), time = (milliseconds ?? state.clock.latest) / 1000;
              if(state.mediaTime===null||state.clock.latest>state.mediaTime){state.mediaTime=state.clock.latest;state.mediaProgressAt=this.now();}
              else if(this.now()-state.mediaProgressAt>=this.stalledMediaMs)throw new Error('素材持续收到数据但时间戳长时间未推进，已暂停索引并保留原始录制。');
              if(milliseconds===null&&state.clock.negativePackets===1)this.store.diagnostics?.record('录制时间戳',`素材 ${source.id} 出现负时间戳，已保留原始数据并阻止异常时长`,{level:'警告'});
              if (milliseconds !== null && state.parts.length && time >= state.boundary) await this.flush(source, state);
              if (state.start === null) { state.start = time; state.boundary = Math.floor(time) + 1; }
              this.checkBuffer(state,tag);
              if (milliseconds !== null && keyframe(tag)) state.keys.push({ time: source.start + time, offset: state.bytes });
              state.parts.push(Buffer.from(tag)); state.bytes += tag.length; state.end = Math.max(state.end, time);
            }
          }
          state.pos += tag.length;
          health.unreadBytes=Math.max(0,fileSize-state.pos);
        }
        scanned += consumed;
      }
      if (source.closed === 1 && state.pos >= fileSize) {
        await this.flush(source, state);
        this.store.run('UPDATE sources SET closed=2,pos=?,header=? WHERE id=?', state.pos, JSON.stringify(state.header), source.id);
        this.states.delete(source.id);
        await this.store.indexRecordingSeams?.(source.session,source.id);
      } else if (source.closed === 1 && incompleteTail) {
        // A crashed writer may leave a partial final tag; preserve original bytes and report the truncated tail.
        await this.flush(source, state);
        this.store.run('UPDATE sources SET closed=2,pos=?,error=? WHERE id=?', state.pos, truncatedRecordingTail, source.id);
        this.states.delete(source.id);
      }
      if(state.pos>initialPos)health.lastProgressAt=this.now();
    } finally { await file.close(); }
  }
  async flush(source, state) {
    if (!state.parts.length) return;
    const health=this.healthState(source.id),started=this.now();health.inFlightWriteSince=started;
    try {
    const folder = path.join(this.store.root, 'chunks', source.id); await fs.mkdir(folder, { recursive: true });
    const target = path.join(folder, `${String(state.seq).padStart(8, '0')}.flvpart`);
    const data=Buffer.concat(state.parts),out = await fs.open(target + '.tmp', 'w');
    try { await out.writeFile(data); await out.sync(); }
    catch (error) {
      // Release a short write's bytes through its own handle. A later pass
      // rebuilds this sequence from the unchanged, committed FLV offset.
      if (isRecordingSpaceError(error)) await out.truncate(0).catch(()=>{});
      throw error;
    } finally { await out.close(); }
    await fs.rename(target + '.tmp', target);
    const sealed=fingerprint(await fs.stat(target,{bigint:true}));
    const start = source.start + state.start, end = source.start + state.end;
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
    state.seq++; state.parts = []; state.keys = []; state.bytes = 0; state.start = null;
    } finally {health.writeLatencyMs=Math.max(0,this.now()-started);health.inFlightWriteSince=null;}
  }
  async readDanmaku(source) {
    if (!source.xml) {
      this.xmlStates.set(source.id,{complete:true});
      return;
    }
    const previous=this.xmlStates.get(source.id);
    if (previous?.ioRetryAt>this.now()) return;
    try {
      await this.readAvailableDanmaku(source);
      if (previous?.ioRetryAt) delete previous.ioRetryAt;
    } catch (error) {
      const state=this.xmlStates.get(source.id);
      if (!state || !isRecordingSpaceError(error) && !['EACCES','EPERM','EBUSY','EIO','ESTALE','ENODEV','ENXIO','EMFILE','ENFILE','ETIMEDOUT','EISDIR'].includes(error.code)) throw error;
      if (!state.ioRetryAt) this.store.diagnostics?.record('弹幕索引',`素材 ${source.id} 的弹幕文件暂时无法读取（${error.code}），稍后重试。`,{level:'警告'});
      state.complete=false;
      state.nextCheck=state.ioRetryAt=this.now()+this.xmlRetryMs;
    }
  }
  async readAvailableDanmaku(source) {
    const previous = this.xmlStates.get(source.id);
    if (source.closed === 2 && (previous?.complete || previous?.nextCheck > this.now())) return;
    if (!this.store.session(source.session)) return;
    const current = this.store.get('SELECT xmlpos,closed FROM sources WHERE id=?', source.id);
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
      if (stat.size <= current.xmlpos) return;
      const buffer = Buffer.alloc(Math.min(4 * 1024 * 1024, stat.size - current.xmlpos));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, current.xmlpos);
      const text = buffer.subarray(0, bytesRead).toString('utf8');
      const regex = chatEventPattern();
      let match, consumed = 0, previousStart = 0, byteOffset = current.xmlpos;
      const messages = [], lotteryMessages = [], density = [],gifts=[],senders=[],retractions=[];
      while ((match = regex.exec(text))) {
        byteOffset += Buffer.byteLength(text.slice(previousStart, match.index)); previousStart = match.index;
        // Keep paid messages out of the ordinary chat quota and index.
        consumed = regex.lastIndex;
        const attributes = xmlAttributes(match[2]);
        if(match[1]==='gift'||match[1]==='guard'||match[1]==='sc'){
          const gift=giftFromXml(match[1],attributes,source,byteOffset,match[1]==='sc'?decodeXML(match[3]||''):'');
          if(gift)gifts.push(gift);continue;
        }
        if(match[1]==='sc_retract') {retractions.push(attributes.scid);continue;}
        if(match[1]==='density') {
          const local=Number(attributes.ts), count=Number(attributes.count), kept=Number(attributes.kept);
          if(Number.isSafeInteger(local)&&local>=0&&local<=366*86400&&Number.isSafeInteger(count)&&count>=0&&count<=1000000000&&Number.isSafeInteger(kept)&&kept>=0&&kept<=count&&kept<=2000) {
            density.push([source.session,source.id,source.start+local,count-kept]);
          }
          continue;
        }
        const time = Number((attributes.p || '').split(',')[0] || attributes.ts || 0) + source.start;
        const id = createHash('sha256').update(`${source.id}:${byteOffset}`).digest('hex').slice(0, 32);
        const content = decodeXML(match[3] || '');
        if (Number.isFinite(time) && !isLongChat(content)) {
          messages.push([id, source.session, source.id, time, attributes.user || '观众', content.slice(0, 10000), match[1], (attributes.p || '').split(',')[3] || '16777215']);
          senders.push([id,senderFromXml(attributes,source,this.store)]);
          // Written only after the recorder observed an explicit lottery event,
          // matching its exact passphrase inside the server's activity window.
          if (/^(?:anchor|red-pocket):[1-9]\d{0,19}$/.test(attributes.lottery || '')) lotteryMessages.push(id);
        }
      }
      if (consumed && this.store.session(source.session)) this.store.transaction(() => {
        const inserted=new Set();
        const counts = new Map(), rate = chatRate(this.store);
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
        const nextPos=byteOffset + Buffer.byteLength(text.slice(previousStart, consumed));
        recordIndexedXml(this.store,source,precise,current.xmlpos,buffer.subarray(0,nextPos-current.xmlpos));
        this.store.run('UPDATE sources SET xmlpos=? WHERE id=?', nextPos, source.id);
      });
      // The recorder closes the <i> document when its XML writer is disposed.
      // Only seal after reading the actual EOF, never after a bounded backlog read.
      const atEnd = current.xmlpos + bytesRead >= stat.size;
      if (current.closed === 2 && atEnd && /<\/i>\s*$/.test(text) && this.store.session(source.session)) state.complete = true;
      else if (!atEnd && consumed) state.nextCheck = 0;
    } finally { await file.close(); }
  }
}

export async function* sourceStream(store, sourceId, from, to, { follow = false, signal, wholeSource = false, seamEnd, appendAt, onVideoPts } = {}) {
  let source = store.get('SELECT * FROM sources WHERE id=?', sourceId);
  if(!source||!store.session(source.session))throw new Error('素材不存在或已经删除。');
  const reader=acquireReader(store,sourceId);let original,recovered;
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
    for await(const {tag} of originalTags(original,absolute,{signal})) {
      if(!isMedia(tag))continue;
      const milliseconds = isCodecHeader(tag) ? timestamp(tag) : clock.read(tag);
      if (milliseconds === null) continue;
      const global=source.start+milliseconds/1000;
      if(global>readEnd+.1)return;
      if(isCodecHeader(tag)) {
        const name=tag[0]===9?'video':'audio',next={...header,[name]:tag.toString('base64')};
        if(codecHeaderSignature(next)!==codecHeaderSignature(header))yield retime(tag,(global-base)*1000);
        header=next;continue;
      }
      if(discardAtSeam(tag,milliseconds)) continue;
      if(firstVideo&&tag[0]===9){if(!keyframe(tag))throw new Error('完整来源的首帧不是关键帧，无法直接复制。');firstVideo=false;}
      const outputMs=Math.round((global-base)*1000);
      if(onVideoPts && videoData(tag))onVideoPts(outputMs+tag.readIntBE(13,3));
      yield retime(tag,outputMs);
    }
    return;
  }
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
    const sealed=recovered?(await recovered.next()).value:await readSealedChunk(store,chunk);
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
  } finally {try{await recovered?.return();}finally{try{await original?.close();}finally{reader.release();}}}
}

export function seekBase(store, sourceId, time) {
  return store.get('SELECT time FROM keyframes WHERE source=? AND time<=? ORDER BY time DESC LIMIT 1', sourceId, time)?.time ?? store.get('SELECT time FROM keyframes WHERE source=? ORDER BY time LIMIT 1', sourceId)?.time;
}

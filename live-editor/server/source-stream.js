import { liveRangeReader } from './original-index.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireReader, checkedFile, fingerprint, originalTags, isMedia, isCodecHeader, tags } from './storage-files.js';
import { codecHeaderSignature, readSealedChunk, verifyDirectKeyframes, metadataOnlyChange, verifiedDirectChunks } from './source-range-identity.js';
import { timestamp, RecordingClock } from './flv-clock.js';

export const FLV_HEADER = Buffer.from([70,76,86,1,5,0,0,0,9,0,0,0,0]);
function writeTimestamp(tag, ms) { const value = Math.max(0, Math.round(ms)) >>> 0; tag.writeUIntBE(value & 0xffffff, 4, 3); tag[7] = value >>> 24; }
export function retime(tag, ms) { const b = Buffer.from(tag); writeTimestamp(b, ms); return b; }
const STREAM_BATCH_BYTES = 256 * 1024;

function videoData(b) { return b[0] === 9 && b.length > 16 && b[12] === 1; }
export function keyframe(b) { return videoData(b) && b[11] >> 4 === 1; }

// Both readers work on their own buffers. Report presentation time before
// modifying the decoding timestamp, including signed AVC composition offsets.
function setMediaTimestamp(tag,global,base,onVideoPts) {
  const outputMs=Math.round((global-base)*1000);
  if (onVideoPts && videoData(tag)) onVideoPts(outputMs+tag.readIntBE(13,3),tag);
  writeTimestamp(tag,outputMs);
}

function verifyFirstFrame(tag) {
  if (!keyframe(tag)) throw new Error('完整来源的首帧不是关键帧，无法直接复制。');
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
        if (firstVideo && tag[0]===9) { verifyFirstFrame(tag); firstVideo=false; }
        setMediaTimestamp(tag,global,base,onVideoPts);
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
      for (const tag of tags(part,Infinity,false).items) {
        if (signal?.aborted) return;
        const offset=tag.byteOffset-part.byteOffset;
        const milliseconds = clock.read(tag);
        if (milliseconds === null || discardAtSeam(tag,milliseconds)) {
          if (batchEnd > batchStart) yield part.subarray(batchStart, batchEnd);
          batchStart = batchEnd = offset + tag.length;
          continue;
        }
        if (firstVideo && tag[0]===9) { verifyFirstFrame(tag); firstVideo=false; }
        const global = source.start + milliseconds / 1000;
        if (global > readEnd + 0.1) {
          if (batchEnd > batchStart) yield part.subarray(batchStart, batchEnd);
          return;
        }
        setMediaTimestamp(tag,global,base,onVideoPts);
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

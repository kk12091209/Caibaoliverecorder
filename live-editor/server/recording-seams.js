import {createHash} from 'node:crypto';
import {acquireReader,isKeyframe,tags} from './storage-files.js';
import {codecHeaderSignature,readSealedChunk,verifiedDirectChunks} from './source-range-identity.js';
import {timestamp} from './flv-clock.js';

// Only inspect the last GOP and the corresponding start of the next source.
// Long GOPs, ambiguous content or an unreadable edge retain both original segments.
const MAX_CHUNKS=12;
const MAX_EDGE_BYTES=8*1024*1024;
const MAX_PACKETS=4096;
const pending=new WeakMap();

// Historic full exports have no key and remain valid for unchanged timelines.
export function recordingSeamKey(sources) {
  const cuts=[];
  for(const source of sources){
    const seam=source.seamToNext;
    if(seam)cuts.push([source.id,seam.next,seam.videoCut,seam.audioCut,seam.nextVideoStart,seam.nextAudioStart,seam.compositionMs]);
  }
  return cuts.length?createHash('sha256').update(JSON.stringify(cuts)).digest('hex'):null;
}

export function nalLengthWidth(videoHeader) {
  const header=Buffer.from(videoHeader,'base64'),end=header.length-4;
  if(end<23||header[12]!==0||header[16]!==1)return 0;
  const width=1+(header[20]&3);
  let at=22,count=header[21]&31;
  for(const type of [7,8]){
    if(!count)return 0;
    for(let i=0;i<count;i++){
      if(at+2>=end)return 0;
      const size=header.readUInt16BE(at);at+=2;
      if(!size||at+size>end||(header[at]&31)!==type)return 0;
      at+=size;
    }
    if(type===7){if(at>=end)return 0;count=header[at++];}
  }
  return width===3?0:width;
}
export function hasIdr(tag,width) {
  const end=tag.length-4;
  let idr=false;
  for(let at=16;at<end;){
    if(at+width>end)return false;
    const size=tag.readUIntBE(at,width);
    at+=width;
    if(size===0||at+size>end)return false;
    if((tag[at]&31)===5)idr=true;
    at+=size;
  }
  return idr;
}

async function edge(store,source,first,last) {
  if(first<0||last<first||last-first>=MAX_CHUNKS)return null;
  const reader=acquireReader(store,source.id);
  try {
    const chunks=store.all(`SELECT c.*,i.header FROM chunks c LEFT JOIN chunk_identities i ON i.source=c.source AND i.seq=c.seq
      WHERE c.source=? AND c.seq BETWEEN ? AND ? ORDER BY c.seq`,source.id,first,last);
    if(!chunks.length||chunks[0].seq!==first||chunks.at(-1).seq-first+1!==chunks.length||
      chunks.some(c=>!c.header)||chunks.reduce((n,c)=>n+c.bytes,0)>MAX_EDGE_BYTES)return null;

    if(reader.mode==='direct'){
      // Direct reads reconstruct a possibly partial first chunk from a preceding
      // keyframe. Bound that extra read as well as the edge we actually compare.
      const prior=store.get(`SELECT seq FROM direct_keyframes WHERE source=? AND
        (seq<? OR (seq=? AND chunk_offset=0)) ORDER BY seq DESC,chunk_offset DESC LIMIT 1`,source.id,first,first)?.seq??0;
      if(first-prior>=MAX_CHUNKS||store.get('SELECT SUM(bytes) AS size FROM chunks WHERE source=? AND seq BETWEEN ? AND ?',source.id,prior,chunks.at(-1).seq).size>MAX_EDGE_BYTES)return null;
    }
    const direct=reader.mode==='direct'?verifiedDirectChunks(store,source,first,chunks.at(-1).seq):null;
    try{
      const result={video:[],audio:[],signature:null};
      for(const chunk of chunks){
        const sealed=direct?(await direct.next()).value:await readSealedChunk(store,chunk);
        if(!sealed?.header?.video||!sealed.header.audio)return null;
        const signature=codecHeaderSignature(sealed.header),width=nalLengthWidth(sealed.header.video);
        if(!width)return null;
        if(result.signature!==null&&signature!==result.signature)return null;
        result.signature=signature;
        const parsed=tags(sealed.data);
        if(parsed.consumed!==sealed.data.length)return null;
        for(const {tag} of parsed.items){
          const video=tag[0]===9;
          if(video ? (tag[11]&15)!==7 : tag[0]!==8||tag[11]>>4!==10)return null;
          // AVC end-of-sequence tags are not playable packets.
          if(video&&tag[12]===2)continue;
          if(tag[12]!==1||tag.length<=(video?20:17))return null;
          const packets=video?result.video:result.audio,dts=timestamp(tag);
          if((packets.length&&dts<=packets.at(-1).dts)||packets.length>=MAX_PACKETS)return null;
          const key=isKeyframe(tag);
          packets.push({dts,body:tag.subarray(11,-4),key,idr:key&&hasIdr(tag,width)});
        }
      }
      return result;
    }finally{await direct?.return();}
  }finally{reader.release();}
}

function matchTrack(oldPackets,newPackets,offset) {
  if(!newPackets.length)return null;
  const cut=newPackets[0].dts+offset;
  const at=oldPackets.findIndex(p=>p.dts===cut);
  if(at<0)return null;
  const count=oldPackets.length-at;
  // Both tracks must progress beyond the copied prefix. A single matching
  // frame or a run of identical silent packets cannot establish identity.
  if(count<3||newPackets.length<=count)return null;
  let distinct=false;
  for(let i=0;i<count;i++){
    const prev=oldPackets[at+i],next=newPackets[i];
    if(prev.dts!==next.dts+offset||!prev.body.equals(next.body))return null;
    if(!next.body.equals(newPackets[0].body))distinct=true;
  }
  return distinct?{cut,count}:null;
}

async function detect(store,previous,next) {
  const oldEnd=previous.start+previous.duration;
  // Nearby, ordered files from one live session can form a failover seam.
  if(next.start<=previous.start||Math.abs(next.start-oldEnd)>30)return null;
  const lastKey=store.get('SELECT seq,time FROM keyframes WHERE source=? ORDER BY seq DESC,offset DESC LIMIT 1',previous.id);
  const last=store.get('SELECT MAX(seq) AS seq FROM chunks WHERE source=?',previous.id).seq;
  if(!lastKey||last==null||oldEnd-lastKey.time>MAX_CHUNKS-2)return null;
  const tail=await edge(store,previous,Math.max(0,lastKey.seq-1),last);
  if(!tail)return null;
  const head=await edge(store,next,0,Math.min(MAX_CHUNKS-1,Math.ceil(oldEnd-lastKey.time)+2));
  if(!head||tail.signature!==head.signature||!head.video[0]?.idr||!head.audio.length)return null;
  const anchor=tail.video.findLast(p=>p.key);
  if(!anchor?.idr||!anchor.body.equals(head.video[0].body)||
    Math.abs(head.video[0].dts-head.audio[0].dts)>100||Math.max(head.video[0].dts,head.audio[0].dts)>250)return null;
  // A leading IDR displayed before its decode time needs pre-roll across
  // the cut, which the preview and baked export paths cannot yet preserve.
  const compositionMs=head.video[0].body.readIntBE(2,3);
  if(compositionMs<0)return null;
  const offset=anchor.dts-head.video[0].dts;
  const video=matchTrack(tail.video,head.video,offset),audio=matchTrack(tail.audio,head.audio,offset);
  if(!video||!audio||Math.min(video.cut,audio.cut)<=0||next.start<previous.start+video.cut/1000)return null;
  return {videoCut:video.cut,audioCut:audio.cut,
    nextVideoStart:head.video[0].dts,nextAudioStart:head.audio[0].dts,
    videoPackets:video.count,audioPackets:audio.count,compositionMs};
}

async function indexPair(store,previous,next) {
  const proof=await detect(store,previous,next);
  // A delete or a late file event can race the reads. Never attach a result
  // to sources that have since changed or a session that is being removed.
  if(!store.session(previous.session))return;
  const {changes}=store.run(`INSERT OR REPLACE INTO recording_seams(previous,next,previous_pos,next_pos,proof)
    SELECT p.id,n.id,p.pos,n.pos,? FROM sources p,sources n
    WHERE p.id=? AND n.id=? AND p.closed=2 AND n.closed=2 AND p.error='' AND n.error='' AND p.pos=? AND n.pos=?`,
    proof?JSON.stringify(proof):null,previous.id,next.id,previous.pos,next.pos);
  if(changes&&proof){
    store.seamSessions.add(previous.session);
    store.diagnostics?.record('换线接缝',`来源 ${previous.id} → ${next.id} 已核对重复视频 ${proof.videoPackets} 帧、音频 ${proof.audioPackets} 包，保留原片。`);
  }
}

// Called on finalization and on opening historical material. Negative checks
// are durable too. Transient I/O failures retain the normal view and can retry.
export async function indexRecordingSeams(store,sessionId,changedSource) {
  const sources=store.all(`SELECT s.id,s.path,s.start,s.duration,s.pos,s.closed,s.error,s.session,r.next,r.previous_pos,r.next_pos
    FROM sources s JOIN sessions session ON session.id=s.session LEFT JOIN recording_seams r ON r.previous=s.id
    WHERE s.session=? AND session.room>0 AND session.deleted_at='' ORDER BY s.start,s.wall,s.id`,sessionId);
  let pairs=pending.get(store);
  if(!pairs)pending.set(store,pairs=new Map());
  for(let i=1;i<sources.length;i++){
    const prev=sources[i-1],next=sources[i];
    if((changedSource&&prev.id!==changedSource&&next.id!==changedSource)||prev.closed!==2||next.closed!==2||prev.error||next.error||
      (prev.next===next.id&&prev.previous_pos===prev.pos&&prev.next_pos===next.pos))continue;
    const key=prev.id+' '+next.id;
    let task=pairs.get(key);
    if(!task){
      task=indexPair(store,prev,next).then(()=>pairs.delete(key),error=>{
        store.diagnostics?.record('换线接缝','边界数据暂不可读，已保留两段素材。',{level:'警告',detail:String(error.code||error.name)});
        // An unplugged disk should not be reopened on every preview request.
        setTimeout(()=>pairs.delete(key),30000).unref();
      });
      pairs.set(key,task);
    }
    await task;
  }
}

import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {chatEventPattern,xmlAttributes} from './chat-xml.js';
import {codecHeaderSignature} from './source-range-identity.js';
import {checkedFile,fingerprint,isCodecHeader,isMedia,originalTags,pathKey} from './storage-files.js';

export const truncatedRecordingTail='末尾存在未写完整的数据包；已保留原文件。';

async function validPartialTag(handle,start,end) {
  const length=end-start;
  if (length<=0 || length>=16*1024*1024) return false;
  const header=Buffer.alloc(Math.min(11,length));
  if ((await handle.read(header,0,header.length,start)).bytesRead!==header.length || ![8,9,18].includes(header[0])) return false;
  if (length<4) return true;
  const declared=header.readUIntBE(1,3)+15;
  if (declared<=length || declared>16*1024*1024 || header.subarray(8).some(byte=>byte!==0)) return false;
  if (length>declared-4) {
    const expected=Buffer.alloc(4);expected.writeUInt32BE(declared-4);
    const written=Buffer.alloc(length-(declared-4));
    if ((await handle.read(written,0,written.length,start+declared-4)).bytesRead!==written.length ||
        !written.equals(expected.subarray(0,written.length))) return false;
  }
  return true;
}

// Stream exactly the indexed prefix and match each chunk's sealed media SHA.
// This check never rewrites a damaged tail or makes it eligible for direct playback.
async function matchesVideo(store,source,handle,stat,control) {
  if (source.mode==='direct' && source.compacted===fingerprint(stat)) return true;
  const end=Number(stat.size),stop=source.pos;
  if (!Number.isSafeInteger(end) || stop<=13 || stop>end) return false;
  if (source.error===truncatedRecordingTail) {
    if (!await validPartialTag(handle,stop,end)) return false;
  } else if (source.error || end!==stop) return false;
  const header=Buffer.alloc(13);
  if ((await handle.read(header,0,13,0)).bytesRead!==13 || header.toString('ascii',0,3)!=='FLV' ||
      header.readUInt32BE(5)!==9 || header.readUInt32BE(9)!==0) return false;
  const chunks=store.all(`SELECT c.seq,c.bytes,i.sha256,i.header FROM chunks c
    LEFT JOIN chunk_identities i ON i.source=c.source AND i.seq=c.seq WHERE c.source=? ORDER BY c.seq`,source.id);
  if (!chunks.length || chunks.some((c,i)=>c.seq!==i || !c.sha256 || !c.header || c.bytes<=0)) return false;
  const codecs={},expectedCodecs=chunks.map(c=>codecHeaderSignature(JSON.parse(c.header)));
  let index=0,bytes=0,digest=createHash('sha256'),position=13,codecSignature=codecHeaderSignature(codecs);
  for await (const {tag,offset} of originalTags(handle,13,{end:stop,signal:control?.signal,checkpoint:()=>control?.progress()})) {
    position=offset+tag.length;
    if (!isMedia(tag)) {if (tag[0]!==18) return false;continue;}
    if (isCodecHeader(tag)) {
      codecs[tag[0]===9?'video':'audio']=tag.toString('base64');codecSignature=codecHeaderSignature(codecs);
      continue;
    }
    const chunk=chunks[index];
    if (!chunk || codecSignature!==expectedCodecs[index] || bytes+tag.length>chunk.bytes) return false;
    digest.update(tag);bytes+=tag.length;
    if (bytes===chunk.bytes) {
      if (digest.digest('hex')!==chunk.sha256) return false;
      index++;bytes=0;digest=createHash('sha256');
    }
  }
  control?.check();
  return position===stop && index===chunks.length && bytes===0;
}

// These raw ranges follow the existing XML cursor transaction. An interruption
// must not silently replace an earlier range with freshly edited bytes.
function pendingFile(store,source,file,stat) {
  const row=store.get("SELECT anchor FROM source_file_receipts WHERE source=? AND path=? AND fingerprint=''",source.id,file);
  return row && row.anchor===[stat.dev,stat.ino,stat.birthtimeNs].join('/') && stat.nlink===1n;
}

export function recordIndexedXml(store,source,stat,start,bytes) {
  if (bytes.length && pendingFile(store,source,source.xml,stat)) store.run(
    'INSERT OR IGNORE INTO interrupted_xml_ranges(source,start,end,sha256) VALUES(?,?,?,?)',
    source.id,start,start+bytes.length,createHash('sha256').update(bytes).digest('hex'));
}

export function observeClosedRecording(store,source,file,stat) {
  if (pendingFile(store,source,file,stat)) store.run('INSERT OR IGNORE INTO interrupted_file_snapshot VALUES(?,?,?)',source.id,file,fingerprint(stat));
}

// Whitespace and an optional closing tag are the only contents the chat index
// normally leaves after the last event. Arbitrary notes and partial XML stay.
function onlyChatEvents(text) {
  const regex=chatEventPattern();
  let offset=0;
  for (const m of text.matchAll(regex)) {
    if (text.slice(offset,m.index).trim()) return false;
    offset=m.index+m[0].length;
  }
  return !text.slice(offset).trim();
}

// Do not keep a live SQLite statement across an asynchronous file read.
// Page by the last start key, not the expected byte offset: an overlapping
// range at the boundary must still be seen and invalidate the receipt.
function* indexedRanges(store,id) {
  const page=store.db.prepare('SELECT start,end,sha256 FROM interrupted_xml_ranges WHERE source=? AND start>? ORDER BY start LIMIT 128');
  let after=-1;
  for (;;) {
    const rows=page.all(id,after);
    if (!rows.length) return;
    yield* rows;
    after=rows.at(-1).start;
  }
}

export async function matchesIndexedChat(store,source,handle,stat,session,control,{requireClock=false}={}) {
  if (source.xml!==source.path.replace(/\.flv$/i,'.xml') || stat.size<=0n || source.xmlpos>stat.size) return false;
  const head=Buffer.alloc(Number(stat.size<16384n?stat.size:16384n));
  const {bytesRead}=await handle.read(head,0,head.length,0);
  const text=head.toString('utf8',0,bytesRead);
  const record=text.match(/<(BililiveRecorderRecordInfo|CaibaoRecordInfo)\s+([^>]+)\/>/);
  if (!record || !/<i>/.test(text.slice(0,record.index))) return false;
  const attrs=xmlAttributes(record[2]);
  // The FLV may have closed while the original XML handle still accepts
  // comments. An interrupted-file snapshot must not authorize its removal.
  const clocked=record[1]==='BililiveRecorderRecordInfo' && attrs.cbclock==='1';
  if (requireClock && !clocked) return false;
  const validEnd=tail=>clocked ? tail.trim()==='</i>' : /^(?:<\/i>)?$/.test(tail.trim());
  let sameOpening;
  if (record[1]==='CaibaoRecordInfo') {
    if (!['douyin','xiaohongshu'].includes(attrs.platform) || session.room!==0) return false;
    const owner=store.setting(attrs.platform+'-session:'+session.id);
    sameOpening=!!owner && String(owner.roomId)===attrs.roomid && String(owner.webRid)===attrs.web_rid && attrs.start_time===source.wall;
  } else {
    sameOpening=session.room>0 && String(session.room)===attrs.roomid &&
      Math.abs(Date.parse(attrs.start_time)-Date.parse(source.wall))<30000;
  }
  if (!sameOpening) return false;
  const initial=store.get('SELECT end,sha256 FROM interrupted_xml_ranges WHERE source=? AND start=-1',source.id);
  if (initial && (initial.end>bytesRead || createHash('sha256').update(head.subarray(0,initial.end)).digest('hex')!==initial.sha256)) return false;
  if (!source.xmlpos) {
    if (!initial || Number(stat.size)>bytesRead || Number(stat.size)-initial.end>256) return false;
    // A very short source may already have closed before its opening webhook
    // was handled. Its original header digest then covers the end tag too.
    if (clocked && initial.end===bytesRead) return /<\/i>\s*$/.test(text);
    return validEnd(head.subarray(initial.end,bytesRead).toString('utf8'));
  }
  if (Number(stat.size)-source.xmlpos>256) return false;
  let offset=0;
  for (const range of indexedRanges(store,source.id)) {
    control?.progress();
    const length=range.end-range.start;
    if (range.start!==offset || length<=0 || length>4*1024*1024 || range.end>source.xmlpos) return false;
    const data=Buffer.alloc(length);
    if ((await handle.read(data,0,length,offset)).bytesRead!==length ||
        createHash('sha256').update(data).digest('hex')!==range.sha256) return false;
    let events=data.toString('utf8');
    if (offset===0) {
      events=events.slice(record.index+record[0].length).trimStart();
      if (events.startsWith('<BililiveRecorderXmlStyle>')) {
        const marker='</BililiveRecorderXmlStyle>',end=events.indexOf(marker);
        if (end<0) return false;
        events=events.slice(end+marker.length);
      }
    }
    if (!onlyChatEvents(events)) return false;
    offset=range.end;
  }
  if (offset!==source.xmlpos) return false;
  const tail=Buffer.alloc(Number(stat.size)-offset);
  if ((await handle.read(tail,0,tail.length,offset)).bytesRead!==tail.length) return false;
  return validEnd(tail.toString('utf8'));
}

// Run on the local first inventory only. Closing a task in a relocated library
// must never create a new authority there. These transient proofs are compared
// to the inventory and persisted under the normal deletion confirmation.
export async function recoverInterruptedFiles(store,session,plan,control) {
  const receipts=store.all(`SELECT r.path AS file,r.anchor,s.id,s.path,s.xml,s.wall,s.pos,s.xmlpos,s.error,
      st.mode,st.fingerprint AS compacted,snap.fingerprint AS closedFingerprint FROM source_file_receipts r JOIN sources s ON s.id=r.source
      LEFT JOIN source_storage st ON st.source=s.id
      LEFT JOIN interrupted_file_snapshot snap ON snap.source=s.id AND snap.path=r.path
      WHERE s.session=? AND s.closed=2 AND r.fingerprint=''`,session.id);
  const proofs=new Map();
  if (!receipts.length) return proofs;
  const inventory=new Map(plan.files.map(entry=>[pathKey(entry.file),entry])),originals=path.join(store.root,'originals');
  for (const source of receipts) {
    control?.progress();
    const key=pathKey(source.file),entry=inventory.get(key);
    if (!entry || String(entry.dev)!==store.cleanupStorage[0] ||
        [entry.dev,entry.ino,entry.birthtimeNs].join('/')!==source.anchor) continue;
    let handle;
    try {
      handle=await fs.open(source.file,'r');
      const stat=await handle.stat({bigint:true}),identity=fingerprint(stat);
      if (!stat.isFile() || stat.nlink!==1n || source.closedFingerprint!==identity || identity!==fingerprint(entry) ||
          [stat.dev,stat.ino,stat.birthtimeNs].join('/')!==source.anchor) continue;
      const matched=source.file===source.path ? await matchesVideo(store,source,handle,stat,control) :
        source.file===source.xml && await matchesIndexedChat(store,source,handle,stat,session,control);
      if (matched && fingerprint(await handle.stat({bigint:true}))===identity &&
          fingerprint(await checkedFile(originals,source.file))===identity) {
        entry.interruptedRecording=true;proofs.set(key,{fingerprint:identity});
      }
    } catch {
      control?.check(); // Missing, changed or unreadable files remain unclaimed.
    } finally {await handle?.close();}
  }
  return proofs;
}

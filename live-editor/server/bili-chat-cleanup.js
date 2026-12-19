import fs from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {fingerprint} from './storage-files.js';
import {recordingAnchor} from './recording-content.js';
import {reconcileBiliBridge} from './bili-chat-bridge.js';

// A closed FLV is not an ended broadcast. A stopped writer may also have
// left a partial XML. Neither permits deleting comments from the index.
function snapshot(store, id, states) {
  const session=store.session(id);
  if (!session || session.status!=='finished' || session.error || !(session.room>0)) return;
  const files=store.all(`SELECT s.id,s.session,s.start,s.duration,s.wall,s.closed,s.error,s.xml,s.xmlpos,c.window,
    r.anchor AS receiptAnchor,r.fingerprint AS receipt,
    EXISTS(SELECT 1 FROM bili_chat_wait w WHERE w.source=s.id) AS waiting
    FROM sources s LEFT JOIN bili_chat_clock c ON c.source=s.id
    LEFT JOIN source_file_receipts r ON r.source=s.id AND r.path=s.xml
    WHERE s.session=? ORDER BY s.start,s.wall,s.id`,id);
  for (const [i,file] of files.entries()) {
    if (!Number.isFinite(file.start) || file.start===files[i-1]?.start) return;
    if (file.closed!==2 || file.error || file.waiting || !(file.duration>0) ||
        !states.get(file.id)?.complete || !file.window) return;
    const clock=JSON.parse(file.window);
    if (!clock.sealed || clock.xmlChanged || !clock.xmlFingerprint || !clock.xmlAnchor) return;
    // A known writer must have successfully verified its indexed prefix.
    // Scanned recordings need no extra file deletion rights.
    if (file.receipt!==null && (!file.receipt || file.receiptAnchor!==clock.xmlAnchor)) return;
    file.clock=clock;
  }
  return files.length ? files : undefined;
}

function beyondPictures(file, next, corrected, received) {
  const last=file.clock.anchors.at(-1);
  if (!last?.reliable || corrected<=last.at || corrected>received+0.001 ||
      last.output+(corrected-last.at)<=file.duration) return false;
  if (!next) return true;
  const delta=(Date.parse(next.wall)-Date.parse(file.wall))/1000;
  const first=next.clock.firstPicture;
  return Number.isFinite(first) && delta>0 && Math.abs(next.start-file.start-delta)<=0.25 &&
    next.start>=file.start+file.duration && received-delta<first;
}

function prune(store,id,files) {
  // Give a late XML closure or a newly committed chunk one final chance.
  for (const file of files) if (file.clock.bridged || file.clock.clockTail) reconcileBiliBridge(store,file,true,false);
  const positions=new Map(files.map((file,index)=>[file.id,index]));
  const counts=new Map();
  const rows=store.all(`SELECT d.id,d.source,d.time,q.corrected FROM bili_chat_cleanup q
    JOIN danmaku d ON d.id=q.message AND d.session=q.session
    WHERE q.session=? AND d.type='cb-gap'`,id);
  const removeFilter=store.db.prepare('DELETE FROM danmaku_filters WHERE message=?');
  const removeMessage=store.db.prepare("DELETE FROM danmaku WHERE id=? AND session=? AND source=? AND type='cb-gap'");
  for (const row of rows) {
    const index=positions.get(row.source);
    if (index===undefined) continue;
    const file=files[index];
    if (row.corrected!==null && !beyondPictures(file,files[index+1],row.corrected,row.time-file.start)) continue;
    // Filters predate cascading foreign keys. Senders, bridge metadata and
    // this candidate are removed by the message's ON DELETE CASCADE.
    removeFilter.run(row.id);
    if (!removeMessage.run(row.id,id,row.source).changes) throw new Error('待清理的弹幕记录已发生变化');
    counts.set(row.source,(counts.get(row.source)||0)+1);
  }
  let removed=0;
  for (const [source,n] of counts) {
    store.run('UPDATE bili_chat_clock SET gaps=gaps-?,indexed=indexed-? WHERE source=?',n,n,source);
    removed+=n;
  }
  // Retire this pass, including already restored and inconclusive candidates.
  store.run('DELETE FROM bili_chat_cleanup WHERE session=?',id);
  return removed;
}

function exporting(store,id) {
  return !!store.get("SELECT 1 FROM jobs WHERE session=? AND status IN ('running','finalizing','saving') LIMIT 1",id);
}

// One session per ingest turn. The durable candidates are re-discovered when
// the XML footers are read on startup. No file is written by this operation.
export async function cleanFinishedBiliChat(store,id,states) {
  if (exporting(store,id)) return 'busy';
  const files=snapshot(store,id,states);
  if (!files) return;
  for (const file of files) {
    const stat=await fs.lstat(file.xml,{bigint:true});
    if (!stat.isFile() || recordingAnchor(stat)!==file.clock.xmlAnchor || fingerprint(stat)!==file.clock.xmlFingerprint) return;
  }
  if (store.closed) return;
  // A webhook, export or stop can run while the file checks are in flight.
  if (exporting(store,id)) return 'busy';
  const removed=store.transaction(()=>{
    const current=snapshot(store,id,states);
    if (!isDeepStrictEqual(current,files)) return 0;
    return prune(store,id,current);
  });
  if (removed) {
    store.chatRules?.drop(id);
    store.density?.invalidate(id);
    store.diagnostics?.record('B站弹幕校时',`整场结束，清理无画面的弹幕索引 ${removed} 条，原始 XML 已保留`);
  }
}

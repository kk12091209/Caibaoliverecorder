import {sharedInputClock} from './bili-media-clock.js';
import {verifiedHandoff} from './bili-clock-continuity.js';

// Across a clock reset, only explicit handoff rows are eligible. A verified
// tail from before the handoff needs independent proof of a common input PTS.
// Keep the XML owner and ID, so sender, moderation and user edits survive.
function restoreBridge(store, session, old, next) {
  if (!old || !next || old.closed!==2 || old.error || next.error || !(old.duration>0) ||
      next.start<old.start+old.duration) return;
  const delta=(Date.parse(next.wall)-Date.parse(old.wall))/1000;
  if (!(delta>0) || Math.abs(next.start-old.start-delta)>0.25) return;
  const rows=store.all('SELECT id FROM sources WHERE session=? AND start BETWEEN ? AND ? LIMIT 3',
    session,old.start,next.start);
  if (rows.length!==2) return; // ambiguous ordering, including simultaneous openings
  const prev=store.get('SELECT window FROM bili_chat_clock WHERE source=?',old.id);
  const current=store.get('SELECT window FROM bili_chat_clock WHERE source=?',next.id);
  if (!prev || !current) return;
  const prior=JSON.parse(prev.window);
  const {sealed,anchors,xmlChanged,outOfOrder,deferredTail}=prior, last=anchors.at(-1);
  const window=JSON.parse(current.window);
  const {opening:fit,beforeOpen,inputClock,sealed:done,xmlChanged:changed}=window;
  if (!sealed || !last || delta<=last.at || delta-last.at>90) return;
  let shared;
  if (fit) {
    if (next.duration<fit.high) return;
  } else {
    if (!done || !last.reliable || xmlChanged || changed || next.closed!==2) return;
    if (beforeOpen) {
      if (next.duration<beforeOpen.at(-1)[3]) return;
    } else {
      if (outOfOrder) return;
      shared=sharedInputClock(anchors,inputClock,delta)??verifiedHandoff(store,old,next,prior,window,delta);
      if (!shared || next.duration<(shared.through??inputClock.through)) return;
    }
  }
  const key=store.get('SELECT time FROM keyframes WHERE source=? ORDER BY time LIMIT 1',next.id);
  if (!key || key.time<next.start) return;
  const first=Math.max(fit?.first??shared?.first??inputClock?.first??0,key.time-next.start);
  // Never scan or reclassify historical gaps, ordinary visible rows or edits.
  const candidates=shared ? store.all(`SELECT q.message,d.time-? AS elapsed,q.corrected
    FROM bili_chat_cleanup q JOIN danmaku d ON d.id=q.message AND d.session=q.session
    WHERE q.session=? AND d.source=? AND d.type='cb-gap' AND q.corrected>?`,
    old.start,session,old.id,last.at) : store.all(
    'SELECT message,elapsed,corrected FROM bili_chat_bridge WHERE source=? AND target IS NULL',old.id);
  // A source-local duration cutoff is not a deletion certificate. Only a
  // continuous input clock can place these receipts on recovered pictures.
  const recovered=shared && deferredTail ? new Set() : null;
  if (recovered) {
    for (const [message,elapsed] of deferredTail) {
      if (elapsed>last.at) candidates.push({message,elapsed,corrected:elapsed});
    }
  }
  let restored=0;
  for (const {message,elapsed,corrected} of candidates) {
    const relative=corrected-delta;
    if (corrected<last.at || elapsed>=delta) continue;
    let time,from,to;
    if (shared) {
      from=next.start+corrected+shared.low;
      to=next.start+elapsed+shared.high;
      if (corrected>elapsed+.000001 || corrected+shared.past<=old.duration ||
          from<next.start+first || to>=next.start+(shared.through??inputClock.through)) continue;
      time=next.start+corrected+shared.offset;
    } else if (fit) {
      // Even the extremes of the measured offset must land inside buffered
      // footage. Keep the same slope as the new XML's first rows.
      if (relative+fit.low<first || elapsed-delta+fit.high>=next.duration ||
          (fit.prefetch!==undefined && relative<fit.prefetch)) continue;
      time=next.start+(relative*(fit.rate??1)+fit.offset);
    } else {
      // Both the raw receipt and any correction must lie in the same
      // measured interval. Do not interpolate across a burst.
      const span=beforeOpen.find(([a,b])=>relative>=a && elapsed-delta<=b);
      if (!span || corrected>elapsed || span[2]<first || span[3]>=next.duration) continue;
      const [a,b,left,right]=span;
      time=next.start+left+(right-left)*(relative-a)/(b-a);
    }
    // end is the timestamp of the last packet, not the end of its frame.
    // Accept a sub-frame interval across adjacent chunks, never a missing seq.
    const chunk=store.get('SELECT seq,end FROM chunks WHERE source=? AND start<=? ORDER BY start DESC LIMIT 1',
      next.id,from??time);
    if (!chunk || ((to??time)>chunk.end && !store.get(
      'SELECT 1 FROM chunks WHERE source=? AND seq=? AND start>=? AND start<=? AND end>=?',
      next.id,chunk.seq+1,chunk.end,chunk.end+0.05,to??time))) continue;
    if (!store.run("UPDATE danmaku SET type='d',time=? WHERE id=? AND session=? AND source=? AND type='cb-gap'",
        time,message,session,old.id).changes) continue;
    if (shared) store.run('INSERT OR IGNORE INTO bili_chat_bridge(message,source,elapsed,corrected) VALUES(?,?,?,?)',
      message,old.id,elapsed,corrected);
    store.run('UPDATE bili_chat_bridge SET target=? WHERE message=?',next.id,message);
    recovered?.add(message);
    restored++;
  }
  if (restored) {
    if (recovered) {
      // Keep only unplaced receipts for the next pass. The cursor, moved
      // rows and IDs are saved in the same ingestion transaction.
      prior.deferredTail=deferredTail.filter(([id])=>!recovered.has(id));
      if (!prior.deferredTail.length) delete prior.deferredTail;
      store.run('UPDATE bili_chat_clock SET window=? WHERE source=?',JSON.stringify(prior),old.id);
    }
    store.run('UPDATE bili_chat_clock SET gaps=gaps-?,adjusted=adjusted+? WHERE source=?',restored,restored,old.id);
    // These rows are behind the incremental indexes' high-water marks.
    store.chatRules?.drop(session);
    store.density?.invalidate(session);
    store.diagnostics?.record('B站弹幕校时',`换线后按已索引的回补画面恢复 ${restored} 条弹幕`);
  }
}

// XML sealing can lag the next segment by several indexing passes. Recheck
// from either side, including after a restart, without scanning the session.
export function reconcileBiliBridge(store, source, fromOld, fromNext) {
  if (!fromOld && !fromNext) return;
  const {id,session,start}=source;
  const self=store.get('SELECT * FROM sources WHERE id=?',id);
  if (fromOld) {
    const next=store.get('SELECT * FROM sources WHERE session=? AND start>? ORDER BY start LIMIT 1',session,start);
    restoreBridge(store,session,self,next);
  }
  if (fromNext) {
    const old=store.get('SELECT * FROM sources WHERE session=? AND start<? ORDER BY start DESC LIMIT 1',session,start);
    restoreBridge(store,session,old,self);
  }
}

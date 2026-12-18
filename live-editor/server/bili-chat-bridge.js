// Only XML rows explicitly marked by the recorder during a live handoff
// can be promoted. cb-gap also includes crashes, missing video and tails.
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
  const {sealed,anchors,xmlChanged}=JSON.parse(prev.window), last=anchors.at(-1);
  const {opening:fit,beforeOpen,sealed:done,xmlChanged:changed}=JSON.parse(current.window);
  if (!sealed || !last || delta<=last.at || delta-last.at>90) return;
  if (fit ? next.duration<fit.high :
      !beforeOpen || !done || !last.reliable || xmlChanged || changed ||
      next.closed!==2 || next.duration<beforeOpen.at(-1)[3]) return;
  const key=store.get('SELECT time FROM keyframes WHERE source=? ORDER BY time LIMIT 1',next.id);
  if (!key || key.time<next.start) return;
  const first=Math.max(fit?.first??0,key.time-next.start);
  let restored=0;
  for (const {message,elapsed,corrected} of store.all(
    'SELECT message,elapsed,corrected FROM bili_chat_bridge WHERE source=? AND target IS NULL',old.id)) {
    const relative=corrected-delta;
    if (corrected<last.at || elapsed>=delta) continue;
    let time;
    if (fit) {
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
      next.id,time);
    if (!chunk || (time>chunk.end && !store.get(
      'SELECT 1 FROM chunks WHERE source=? AND seq=? AND start>=? AND start<=?',
      next.id,chunk.seq+1,time,chunk.end+0.05))) continue;
    if (!store.run("UPDATE danmaku SET type='d',time=? WHERE id=? AND session=? AND source=? AND type='cb-gap'",
        time,message,session,old.id).changes) continue;
    store.run('UPDATE bili_chat_bridge SET target=? WHERE message=?',next.id,message);
    restored++;
  }
  if (restored) {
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

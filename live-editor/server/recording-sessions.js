// Engine boundary for durable session/segment changes. All times in the store
// are seconds on the recording timeline. Chat receivers use wall-clock ms.
export function segmentClock(session, wall) {
  const sourceStart = Date.parse(wall);
  if (!Number.isFinite(sourceStart)) throw Error('录制分段缺少有效的开始时间。');
  const elapsed = (sourceStart - Date.parse(session.created)) / 1000;
  const start = Math.max(0, session.duration || 0, Number.isFinite(elapsed) ? elapsed : 0);
  return { start, sourceStart };
}

// A native writer may be discovered by a scan, an opening or a close, in
// any order. In-process writers exclusively create their files before entry.
// Only the adapter can attest to ownership and storage eligibility.
export function registerSegment(store, {
  current, room = 0, title, file, wall, closed = false, eligible = false, hasXml = true,
  initialize, observed = true,
}) {
  return store.transaction(() => {
    const session = current ?? store.createSession({room, title, created:wall});
    if (session.room !== room) throw Error('录制分段与录像来源不一致。');
    const clock = segmentClock(session, wall);
    const source = store.addSource(session.id, file, clock.start, wall, closed);
    if (source.session !== session.id) throw Error('录制文件已关联其他录像。');
    if (!hasXml) {
      // A sibling file is not evidence that this writer owns it.
      source.xml = '';
      store.run("UPDATE sources SET xml='' WHERE id=?", source.id);
    }
    if (eligible && !closed) store.run('INSERT INTO source_storage(source,eligible) VALUES(?,1)', source.id);
    initialize?.(session, source);
    if (current && !closed && observed) {
      store.run("UPDATE sessions SET status='recording',error='' WHERE id=? AND deleted_at='' AND status IN ('waiting','recording')", session.id);
    }
    return {session, source, clock};
  });
}

// A close is monotonic. 0 = writable, 1 = sealed and awaiting indexing,
// 2 = indexing complete or the writer explicitly reported a file error.
// A stale close can seal only its own file, never pause a replacement writer.
export function closeSegment(store, {source, session, closed = 1, error, status}) {
  if (source && !status && error === undefined) {
    // Single native close notification: one conditional UPDATE is atomic.
    store.run('UPDATE sources SET closed=1 WHERE id=? AND session=? AND closed=0', source, session);
    return;
  }
  store.transaction(() => {
    if (!source) {
      transitionRecording(store, session, 'finishing');
      return;
    }
    const result = error === undefined
      ? store.run('UPDATE sources SET closed=1 WHERE id=? AND session=? AND closed=0', source, session)
      : store.run('UPDATE sources SET closed=MAX(closed,?),error=? WHERE id=? AND session=? AND closed=0', closed, error, source, session);
    if (result.changes && status) {
      store.run(`UPDATE sessions SET status=?,error=? WHERE id=? AND deleted_at='' AND status IN ('recording','waiting')
        AND NOT EXISTS (SELECT 1 FROM sources WHERE session=? AND closed=0)`,
        status, error ?? '', session, session);
    }
  });
}

// Terminal sessions cannot be resurrected by stale observations. Callers
// holding an active writer must wait for evidence of closure before sealing.
export function transitionRecording(store, session, status, {seal = false} = {}) {
  if (seal) store.run('UPDATE sources SET closed=1 WHERE session=? AND closed=0', session);
  store.run("UPDATE sessions SET status=? WHERE id=? AND deleted_at='' AND status IN ('recording','waiting')", status, session);
}

// Match persisted, platform-scoped identity. A matching number or display
// name on its own is never proof that a writer belongs to the active session.
export function matchesRecording(store, session, room, addresses) {
  if (room.platform === 'bilibili') {
    return session.room > 0 && (Number(room.roomId) === session.room || Number(room.shortId) === session.room);
  }
  if (session.room !== 0 || !room.platform || !room.webRid) return false;
  const key = room.platform + '-session:' + session.id;
  if (!addresses?.has(key)) {
    const origin = store.setting(key);
    const id = origin?.platform && origin.platform !== room.platform ? undefined : origin?.webRid;
    addresses?.set(key, id);
    return id === room.webRid;
  }
  return addresses.get(key) === room.webRid;
}

export function recoverInterruptedSessions(store, platform) {
  const sessions = store.all("SELECT id FROM sessions WHERE room=0 AND deleted_at='' AND status IN ('recording','waiting')");
  for (const session of sessions) {
    const origin = store.setting(platform + '-session:' + session.id);
    if (!origin || (origin.platform && origin.platform !== platform)) continue;
    store.transaction(() => transitionRecording(store, session.id, 'finishing', {seal:true}));
  }
}

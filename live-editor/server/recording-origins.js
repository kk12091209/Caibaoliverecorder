// A single label for diagnostics. Never print the room, owner or raw settings.
export function recordingPlatform(store,session) {
  if (session?.room>0) return 'bilibili';
  if (session?.room!==0 || !session.id) return 'unknown';
  for (const id of ['xiaohongshu','douyin']) {
    if (store.setting?.(id+'-session:'+session.id)?.platform===id) return id;
  }
  return 'unknown';
}

// Read the persisted recording identity independently of which engine is
// installed today. This is a projection only; never backfill an unknown origin.
export function recordingOrigins(store) {
  // Before per-host recordings, every follow interval was a guest interval.
  // An installation with a replacement writer may have no follow tables.
  const tables = store.get(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'
    AND name IN ('douyin_follow_materials','douyin_follow_intervals')`);
  const hasFollow = tables.n === 2;
  const hasKind = hasFollow && store.all('PRAGMA table_info(douyin_follow_intervals)').some(c => c.name === 'kind');
  const kind = hasKind ? 'i.kind' : "'guest' AS kind";
  return (sessions, names) => {
    if (!sessions.length) return sessions;
    const bySession = new Map();
    if (hasFollow) {
      const rows = store.all(
        `SELECT DISTINCT m.session,i.uid,i.name,i.host,${kind},i.web_rid
           FROM douyin_follow_materials m JOIN douyin_follow_intervals i ON i.id=m.interval
          WHERE m.session IN (SELECT value FROM json_each(?))`,
        JSON.stringify(sessions.map(session => session.id)),
      );
      for (const row of rows) {
        const list = bySession.get(row.session) || [];
        list.push(row);
        bySession.set(row.session, list);
      }
    }
    const origins = store.settingsByKey(sessions.flatMap(({id}) => ['xiaohongshu-session:'+id, 'douyin-session:'+id]));
    return sessions.map(session => {
      const monitoring = bySession.get(session.id) || [];
      const origin = origins.get('xiaohongshu-session:' + session.id) || origins.get('douyin-session:' + session.id);
      const captureKinds = monitoring.length
        ? [...new Set(monitoring.map(item => item.kind === 'guest' ? 'guest' : 'self'))]
        : session.room > 0 || origin ? ['self'] : [];
      return {
        ...session, monitoring, captureKinds,
        // Project only the stable public room number, never the source URL.
        ...(origin?.webRid&&/^\d{1,20}$/.test(origin.webRid)?{originRoom:String(origin.webRid)}:{}),
        platform:origin?.platform || (session.room > 0 ? 'bilibili' : 'unknown'),
        hostName:origin?.hostName || monitoring[0]?.host || names.get(session.room) || '',
      };
    });
  };
}

// One state transport per window. Explicit actions can refresh immediately;
// routine REST polling is only a fallback for absent/stale event messages.
export function stateSync({read, apply, connected, detail = () => {},
  events = () => new EventSource('/api/events?view=summary&sessions=rows'), now = Date.now,
  every = setInterval, cancel = clearInterval, pollMs = 2500, staleMs = 6000}) {
  let source, timer, pending, controller, disposed = false, started = false;
  let revision = 0, lastMessage = -Infinity, openedAt = 0, failed = true;
  let reconcileAfterRead = false;
  function healthy() { return !failed && now() - lastMessage < staleMs; }
  function connect() {
    source?.close();
    openedAt = now();
    try { source = events(); } catch { source = null; return; }
    const current = source;
    let baseline;
    current.onmessage = event => {
      if (disposed || source !== current) return;
      try {
        const value = JSON.parse(event.data);
        if (value.workbench === 'heartbeat') {
          if (!baseline) throw new Error('Missing initial workbench state');
          if (reconcileAfterRead) apply({...baseline});
        } else {
          if (value.workbench === 'patch') {
            if (!baseline) throw new Error('Missing initial workbench state');
            const next = {...baseline, ...value.fields};
            for (const key of value.removed) delete next[key];
            if (value.sessionRows) {
              const {length,runs}=value.sessionRows;
              if (!Array.isArray(next.sessions) || next.sessions.length!==length) throw new Error('Session list out of sync');
              next.sessions=next.sessions.slice();
              for (const [start,items] of runs) {
                if (!Number.isInteger(start) || start<0 || !Array.isArray(items) || start+items.length>length)
                  throw new Error('Invalid session range');
                for (let i=0;i<items.length;i++) next.sessions[start+i]=items[i];
              }
            }
            baseline=next;
          } else {
            baseline = value;
          }
          apply({...baseline});
          revision++;
        }
        reconcileAfterRead = false;
        lastMessage = now(); failed = false; connected(true);
      } catch { baseline=undefined; failed = true; connected(false); }
    };
    current.onerror = () => { if (!disposed && source === current) { failed = true; connected(false); } };
  }
  function refresh() {
    if (disposed) return Promise.resolve();
    if (pending) return pending;
    const before = revision;
    controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    pending = Promise.resolve().then(() => read(signal)).then(value => {
      if (disposed || before !== revision) return;
      apply(value); reconcileAfterRead = true; connected(true);
    }).catch(() => { if (!disposed && before === revision && !healthy()) connected(false); })
      .finally(() => { pending = null; controller = null; });
    return pending;
  }
  function tick() {
    if (disposed) return;
    if (!healthy()) {
      void refresh();
      // Native EventSource retries ordinary disconnects. Recreate a silent or
      // permanently closed stream so a half-open connection cannot last forever.
      if (!source || source.readyState === 2 || now() - Math.max(openedAt,lastMessage) >= staleMs) connect();
    }
    void detail();
  }
  return {
    refresh,
    start() { if (started || disposed) return; started = true; connect(); void refresh(); timer = every(tick,pollMs); },
    close() { disposed = true; cancel(timer); source?.close(); controller?.abort(); },
  };
}

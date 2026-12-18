// Each stream starts with a complete snapshot. Only summary-aware clients
// accept field replacements; older clients keep receiving full snapshots.
const frame = value => 'data: '+JSON.stringify(value)+'\n\n';
const heartbeat = frame({workbench:'heartbeat'});

// Keep ordinary summary clients on complete field replacements. New clients
// can replace short, positional runs of the history list between full states.
const GROUP = 8;
function encodeSessions(rows, cache) {
  if (cache?.rows===rows) return cache.value;
  // A new recording generally shifts every older row. In that case the
  // regular list encoding is cheaper than computing a set of replacements.
  const moved=cache?.rows && cache.rows[0]?.id!==rows[0]?.id;
  let value;
  if (rows.length<32 || moved) value=JSON.stringify(rows);
  else {
    const chunks=[];
    for (let i=0;i<rows.length;i+=GROUP) chunks.push(JSON.stringify(rows.slice(i,i+GROUP)));
    value={chunks,length:rows.length};
  }
  if (cache) { cache.rows=rows;cache.value=value; }
  return value;
}

function encodeFields(snapshot, partial, cache) {
  const fields = new Map();
  for (const [key,value] of Object.entries(snapshot)) {
    const json = partial && key==='sessions' && Array.isArray(value) ?
      encodeSessions(value,cache) : JSON.stringify(value);
    if (json !== undefined) fields.set(key,json);
  }
  return {fields,partial};
}

function changedFrame(previous, next) {
  const changed = [];
  let rows='';
  for (let [key,json] of next) {
    const old=previous.get(key);
    if (json===old) continue;
    if (typeof json!=='string') {
      const {chunks,length}=json;
      if (old?.chunks && old.length===length) {
        const replaced=[];
        for (let i=0;i<chunks.length;i++) {
          if (chunks[i]!==old.chunks[i]) replaced.push('['+(i*GROUP)+','+chunks[i]+']');
        }
        if (!replaced.length) continue;
        if (replaced.length*2<=chunks.length) {
          rows=',"sessionRows":{"length":'+length+',"runs":['+replaced.join(',')+']}';
          continue;
        }
      }
      json='['+chunks.map(data=>data.slice(1,-1)).join(',')+']';
      if (json===old) continue;
    }
    changed.push(JSON.stringify(key)+':'+json);
  }
  const removed = [...previous.keys()].filter(key => !next.has(key));
  if (!changed.length && !removed.length && !rows) return heartbeat;
  return 'data: {"workbench":"patch","fields":{'+changed.join(',')+'},"removed":'+JSON.stringify(removed)+rows+'}\n\n';
}

export class WorkbenchEvents {
  constructor(snapshot,{immutableSessions=false}={}) {
    this.snapshot = snapshot;
    this.clients = new Map();
    // The workbench library returns a fresh array on invalidation, including
    // changes made by another connection. Mutable snapshot providers opt out.
    this.sessionCache = immutableSessions ? {} : null;
  }

  subscribe(res, summary, partial=false) {
    const value = this.snapshot(summary);
    res.writeHead(200, {'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});
    res.write(frame(value));
    this.clients.set(res, summary ? encodeFields(value,partial,this.sessionCache) : null);
    res.on('close', () => this.clients.delete(res));
  }

  broadcast() {
    if (!this.clients.size) return;
    let snapshot, legacy, summary, partial;
    const messages = new Map();
    for (const [client,previous] of this.clients) {
      if (client.writableNeedDrain) continue;
      if (!previous) {
        legacy ??= frame(this.snapshot(false));
        client.write(legacy);
        continue;
      }
      snapshot ??= this.snapshot(true);
      const current=previous.partial ? (partial ??= encodeFields(snapshot,true,this.sessionCache)) :
        (summary ??= encodeFields(snapshot,false));
      if (!messages.has(previous)) messages.set(previous, changedFrame(previous.fields,current.fields));
      client.write(messages.get(previous));
      this.clients.set(client,current);
    }
  }

  close() {
    for (const client of this.clients.keys()) client.end();
  }
}

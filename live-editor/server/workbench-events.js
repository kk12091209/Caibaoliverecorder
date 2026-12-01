// Each stream starts with a complete snapshot. Only summary-aware clients
// accept field replacements; older clients keep receiving full snapshots.
const frame = value => 'data: '+JSON.stringify(value)+'\n\n';
const heartbeat = frame({workbench:'heartbeat'});

function encodeFields(snapshot) {
  const fields = new Map();
  for (const [key,value] of Object.entries(snapshot)) {
    const json = JSON.stringify(value);
    if (json !== undefined) fields.set(key,json);
  }
  return fields;
}

function changedFrame(previous, next) {
  const changed = [];
  for (const [key,json] of next) {
    if (previous.get(key) !== json) changed.push(JSON.stringify(key)+':'+json);
  }
  const removed = [...previous.keys()].filter(key => !next.has(key));
  if (!changed.length && !removed.length) return heartbeat;
  return 'data: {"workbench":"patch","fields":{'+changed.join(',')+'},"removed":'+JSON.stringify(removed)+'}\n\n';
}

export class WorkbenchEvents {
  constructor(snapshot) {
    this.snapshot = snapshot;
    this.clients = new Map();
  }

  subscribe(res, summary) {
    const value = this.snapshot(summary);
    res.writeHead(200, {'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});
    res.write(frame(value));
    this.clients.set(res, summary ? encodeFields(value) : null);
    res.on('close', () => this.clients.delete(res));
  }

  broadcast() {
    let current, legacy;
    const messages = new Map();
    for (const [client,previous] of this.clients) {
      if (client.writableNeedDrain) continue;
      if (!previous) {
        legacy ??= frame(this.snapshot(false));
        client.write(legacy);
        continue;
      }
      current ??= encodeFields(this.snapshot(true));
      if (!messages.has(previous)) messages.set(previous, changedFrame(previous,current));
      client.write(messages.get(previous));
      this.clients.set(client,current);
    }
  }

  close() {
    for (const client of this.clients.keys()) client.end();
  }
}

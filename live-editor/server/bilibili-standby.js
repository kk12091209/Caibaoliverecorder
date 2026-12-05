const leaseMs = 25_000;
const fallbackMs = 30_000;
const backoffMs = [2000, 5000, 10_000, fallbackMs];

export class BilibiliStandby {
  constructor({ now, eligible, probe }) {
    this.now = now;
    this.eligible = eligible;
    this.probe = probe;
    this.rooms = new Map();
    this.watchingUntil = 0;
    this.recoveryUntil = 0;
    this.nextRequest = 0;
    this.signal = '';
    this.inFlight = false;
  }

  heartbeat(watching, signal) {
    const now = this.now();
    if (watching && this.watchingUntil <= now) this.rooms.clear();
    this.watchingUntil = watching ? now + leaseMs : 0;
    if (typeof signal === 'string' && signal.length === 36 && signal !== this.signal) {
      this.signal = signal;
      this.recoveryUntil = now + leaseMs;
      this.rooms.clear();
    }
  }

  get watching() { return this.watchingUntil > this.now(); }

  snapshot(rooms, online) {
    const eligible = online ? rooms.filter(this.eligible) : [];
    const recording = eligible.filter(room => room.recordingHasOutput && room.recordingTaskId);
    return {
      online,
      eligible: eligible.length,
      listening: eligible.filter(room => room.danmakuConnected).length,
      connecting: eligible.filter(room => room.recording && !room.recordingHasOutput).length,
      recordings: recording.map(room => room.recordingTaskId),
    };
  }

  tick(rooms) {
    const now = this.now();
    const watching = this.watchingUntil > now;
    if (!watching && this.recoveryUntil <= now) {
      this.rooms.clear();
      return;
    }

    const candidates = new Set();
    let next;
    for (const room of rooms) {
      if (!this.eligible(room) || room.recordingHasOutput) continue;
      const id = room.roomId;
      candidates.add(id);
      const connected = room.danmakuConnected === true;
      let state = this.rooms.get(id);
      if (!state) {
        state = { id, connected, due: now, failures: 0 };
        this.rooms.set(id, state);
      } else if (state.connected !== connected) {
        state.connected = connected;
        state.due = Math.min(state.due, now);
      }
      if (state.due <= now && (!next || state.due < next.due)) next = state;
    }
    for (const id of this.rooms.keys()) if (!candidates.has(id)) this.rooms.delete(id);
    if (!next || this.inFlight || now < this.nextRequest) return;
    this.nextRequest = now + 2000;
    this.inFlight = true;
    return this.check(next);
  }

  async check(room) {
    let checked = false;
    try { checked = await this.probe(room.id); }
    catch { /* The core's ordinary polling and platform circuit breakers continue. */ }
    finally {
      this.inFlight = false;
      if (checked) {
        room.failures = 0;
        room.due = this.watching ? this.now() + fallbackMs : Infinity;
      } else {
        const index = Math.min(room.failures++, backoffMs.length - 1);
        room.due = this.now() + backoffMs[index];
      }
    }
  }
}

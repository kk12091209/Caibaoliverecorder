import {XiaohongshuH5Chat} from './xiaohongshu-h5-chat.js';
import {XiaohongshuSocketChat} from './xiaohongshu-socket-chat.js';
import {assertChatSlot, closeChatClients} from './xiaohongshu-chat-clients.js';

// A credential change reattaches chat to the existing XML writer. Video and
// its source identity never enter this switch.
export class XiaohongshuChat {
  constructor({session, ...options} = {}) {
    this.session = session;
    this.fallback = new XiaohongshuH5Chat(options);
    this.socket = session ? new XiaohongshuSocketChat({session, ...options}) : null;
    this.clients = new Map();
    this.closed = false;
  }
  mode() { return this.session?.cookie() ? this.socket : this.fallback; }
  start(key, details, callbacks) {
    assertChatSlot(this, key);
    const client = {details, callbacks, mode: this.mode(), pending: Promise.resolve()};
    this.clients.set(key, client);
    try { client.mode.start(key, details, callbacks); }
    catch (error) { this.clients.delete(key); throw error; }
  }
  snapshot(key) { return this.clients.get(key)?.mode.snapshot(key) || null; }
  setRateLimit(value) { this.socket?.setRateLimit(value); }
  update(key, _details, {reauthenticate = false} = {}) {
    if (!reauthenticate) return;
    const client = this.clients.get(key);
    if (!client || this.closed) return;
    client.pending = client.pending.catch(() => {}).then(async () => {
      await client.mode.stop(key);
      if (this.closed || this.clients.get(key) !== client) return;
      client.mode = this.mode();
      client.mode.start(key, client.details, client.callbacks);
    }).catch(() => { client.callbacks.status('retry'); });
  }
  async stop(key) {
    const client = this.clients.get(key);
    if (!client) return;
    this.clients.delete(key);
    await client.pending;
    await client.mode.stop(key);
  }
  async close() {
    await closeChatClients(this);
    await Promise.all([this.fallback.close(), this.socket?.close()]);
  }
}

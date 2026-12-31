import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { activeCapture, channel, connectCapture, entry, uncertain } from './bili-capture-channel.js';
import { captureRooms } from './bilibili-config.js';

const disconnected = () => Error('独立录制进程暂时无法连接，正在重试。');

// Do not inherit credentials, tool injection or editor-specific test flags.
function runtimeEnvironment() {
  const keys = new Set(['PATH','SYSTEMROOT','COMSPEC','WINDIR','HOME','USERPROFILE','TMP','TEMP','TMPDIR','LANG','LC_ALL']);
  return Object.fromEntries(Object.entries(process.env).filter(([key])=>keys.has(key.toUpperCase())));
}

async function launch(recorder,secret) {
  const {lifecycle,directory,roomState,store,shutdown} = recorder;
  await roomState.prepareLaunch(directory,()=>recorder.assertOpen());
  const rooms = await captureRooms(roomState,directory);
  recorder.assertOpen();
  const child = lifecycle.spawn(process.execPath,[entry],{
    detached:true,windowsHide:true,stdio:['pipe','pipe','ignore'],env:runtimeEnvironment(),
  });
  // Do not open the worker's SQLite lease while it is being acquired.
  // The pipe only carries a readiness marker. Verify the receipt and TLS
  // peer separately before sending any credential or room operation.
  const ready = Promise.withResolvers();
  const fail = ()=>ready.reject(Error('独立录制进程启动失败，已暂停新建录像。'));
  const timer = setTimeout(fail,lifecycle.startupMs);
  child.once('error',fail);
  child.once('exit',fail);
  child.stdout?.on('error',fail);
  child.stdout?.once('data',buffer=>buffer[0]===1 ? ready.resolve() : fail());
  child.stdin?.on('error',fail);
  shutdown.signal.addEventListener('abort',fail,{once:true});
  child.stdin?.end(JSON.stringify({root:store.root,secret,ffmpeg:recorder.ffmpeg,policyFile:recorder.policy?.coreFile,rooms}));
  child.unref();
  try {
    await ready.promise;
    recorder.assertOpen();
    const owner = activeCapture(store.root);
    if (!owner || owner.pid!==child.pid) throw uncertain();
    return {owner,child};
  } finally {
    clearTimeout(timer);
    shutdown.signal.removeEventListener('abort',fail);
    child.off('exit',fail);
    child.stdout?.destroy();
  }
}

export class CaptureClient {
  #pending = new Map();
  #counter = 0;
  #events = Promise.resolve();
  #writers = new Map();

  progress(room) {
    const latest = this.#writers.get(room.roomId);
    return latest?.task===room.recordingTaskId && latest.sample.observedAt>=room.recordingProgress?.observedAt
      ? latest.sample : room.recordingProgress;
  }

  static async attach(recorder,owner) {
    const {store} = recorder;
    let secret = store.setting('bili-capture-secret');
    if (!secret) {
      if (owner) throw uncertain();
      secret = randomBytes(32).toString('hex');
      store.setting('bili-capture-secret',secret);
    }
    store.diagnostics?.protectSecret(secret);
    const running=owner ? {owner} : await launch(recorder,secret);
    recorder.assertOpen();
    const client = new CaptureClient(recorder,running.owner);
    client.child=running.child;
    try {
      await client.#connect(secret);
      recorder.assertOpen();
      return client;
    } catch(error) { client.close(); throw error; }
  }

  constructor(recorder,owner) {
    this.recorder=recorder;
    this.owner=owner;
  }

  async #connect(secret) {
    const ready = Promise.withResolvers();
    const {owner,recorder} = this;
    const socket = this.socket = connectCapture(secret,owner);
    const timer = setTimeout(()=>socket.destroy(),5000);
    this.send = channel(socket,message=>{
      if (!this.verified) {
        const remote = message.owner;
        if (!remote || Object.keys(owner).some(k=>remote[k]!==owner[k])) throw uncertain();
        this.verified = true;
        ready.resolve();
        return;
      }
      if (message.writers) {
        this.#writers = new Map(message.writers.map(item=>[item.room,item]));
      } else if (message.event) {
        const event = message.event;
        this.#events = this.#events.then(async()=>{
          if (socket.destroyed || recorder.closed) return;
          await recorder.event(event);
          this.send({ack:event.EventId});
        }).catch(()=>socket.destroy());
      } else if (message.message) {
        recorder.store.diagnostics?.record('B站独立录制','房间 '+message.room+'：'+message.message);
      } else {
        const request = this.#pending.get(message.id);
        if (!request) return;
        this.#pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.failed) request.reject(Error('录制进程未确认本次操作，请核对直播间当前状态。'));
        else request.resolve(message.result);
      }
    },()=>{
      ready.reject(disconnected());
      for (const request of this.#pending.values()) {
        clearTimeout(request.timer);
        request.reject(disconnected());
      }
      this.#pending.clear();
    });
    try { await ready.promise; }
    finally { clearTimeout(timer); }
  }

  request(route,body,method) {
    if (!this.verified || this.socket.destroyed) throw disconnected();
    const id = ++this.#counter;
    const waiting = Promise.withResolvers();
    const timer = setTimeout(()=>{
      if (!this.#pending.delete(id)) return;
      waiting.reject(disconnected());
      this.socket.destroy();
    },this.recorder.lifecycle.requestMs);
    this.#pending.set(id,{...waiting,timer});
    this.send({route,body,method,id});
    return waiting.promise;
  }

  async stop() {
    await this.request('shutdown',{},'POST');
    await this.#events;
    const until = performance.now()+5000;
    while (performance.now()<until) {
      // A child process reports a real exit status. Reattached workers
      // belong to another parent, so only check liveness in that case.
      const gone=this.child ? this.child.exitCode!=null || this.child.signalCode!=null :
        !this.recorder.lifecycle.isAlive(this.owner.pid);
      if (gone) return true;
      await delay(50);
    }
    return false;
  }

  close() { this.socket?.destroy(); }
}

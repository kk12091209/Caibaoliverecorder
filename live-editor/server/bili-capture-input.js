import { setTimeout as delay } from 'node:timers/promises';
import { RecordingReader } from './recording-read-ahead.js';
import { CaptureFlv } from './bili-capture-flv.js';

const unavailable = () => Error('未收到可独立解码、持续推进的音视频。');
const failed = () => Error('当前直播线路暂不可用。');
const maxProbeBytes = 4 * 1024 * 1024;
let speculative = 0;
let probing = 0;

class Input {
  #parser = new CaptureFlv();
  #failed;
  #closing;

  constructor(route, controller, source, signal) {
    this.route = route;
    this.controller = controller;
    this.source = source;
    this.signal = signal;
    this.reader = new RecordingReader(source.body.getReader());
    this.abort = () => { void this.reader.cancel().catch(()=>{}); };
    signal.addEventListener('abort', this.abort, {once:true});
    this.frames = [];
    this.bytes = 0;
  }

  async read() {
    this.signal.throwIfAborted();
    if (this.#failed) throw this.#failed;
    const {done,value,at} = await this.reader.read();
    if (done) return null;
    this.bytes += value.length;
    try { return this.#parser.feed(value,at??performance.now(),this.probeLimit); }
    catch(error) {
      if (!error.frames?.length) throw error;
      this.#failed = failed();
      return error.frames;
    }
  }

  // A burst from an old CDN cache is not a viable replacement. For backups
  // require further audio/video received at least 80 ms after the first read.
  async probe(backup, requireAudio) {
    this.probeLimit = backup ? maxProbeBytes : 12 * 1024 * 1024;
    let epoch, first, video, audio, progressedVideo, progressedAudio;
    for (;;) {
      const frames = await this.read();
      if (frames === null || this.bytes > this.probeLimit || this.frames.length+frames.length>8192) throw unavailable();
      for (let i=0;i<frames.length;i++) {
        const frame = frames[i];
        if (frame.epoch !== epoch) {
          epoch = frame.epoch;
          this.frames.length = 0;
          first = frame.at;
          video = audio = undefined;
          progressedVideo = progressedAudio = false;
        }
        this.frames.push(frame);
        epoch.origin = Math.min(epoch.origin,frame.time);
        const continued = !backup || frame.at-first >= 80;
        if (frame.tag[0] === 9) {
          if (video === undefined && !frame.key) throw unavailable();
          video ??= frame.time;
          if (continued && frame.time > video) progressedVideo = true;
        } else {
          audio ??= frame.time;
          if (continued && frame.time > audio) progressedAudio = true;
        }
        if (progressedVideo && (progressedAudio || !(requireAudio || this.#parser.audioExpected || epoch.audio))) {
          // A read can contain a complete first epoch and the start of another.
          // Hand the entire valid suffix to the segment writer in arrival order.
          if (this.#failed && backup) throw this.#failed;
          this.frames.push(...frames.slice(i+1));
          this.probeLimit = undefined;
          return this;
        }
      }
    }
  }

  close() {
    return this.#closing ??= (async()=>{
      this.signal.removeEventListener('abort', this.abort);
      this.controller.abort();
      await this.reader.cancel().catch(()=>{});
      this.reader.releaseLock();
      await this.source.closed?.catch(()=>{});
    })();
  }
}

async function open(api, id, route, parent, cancel, options) {
  const {backup,requireAudio,timeoutMs} = options;
  parent.throwIfAborted();
  cancel.throwIfAborted();
  if (probing >= 8 || backup && speculative >= 2) throw unavailable();
  probing++;
  if (backup) speculative++;
  const controller = new AbortController();
  const signal = AbortSignal.any([parent,controller.signal]);
  const abort = () => controller.abort();
  const timer = setTimeout(abort,timeoutMs);
  cancel.addEventListener('abort',abort,{once:true});
  let input;
  try {
    const source = await api.open(id,route,signal);
    input = new Input(route,controller,source,signal);
    await input.probe(backup,requireAudio);
    signal.throwIfAborted();
    return input;
  } catch(error) {
    abort();
    await input?.close();
    throw error;
  } finally {
    probing--;
    if (backup) speculative--;
    cancel.removeEventListener('abort',abort);
    clearTimeout(timer);
  }
}

export async function initialInput(api, id, routes, signal) {
  let problem;
  for (const route of routes) {
    signal.throwIfAborted();
    try {
      return await open(api,id,route,signal,signal,{timeoutMs:route.hls?25000:10000});
    } catch (error) {
      signal.throwIfAborted();
      if (error.code==='HLS_SOURCE_ERROR') problem=error;
    }
  }
  throw problem ?? unavailable();
}

// Separate the probe lifetime from the broadcast lifetime. Claiming a winner
// cancels every other pending read without cancelling the chosen connection.
export function probeBackup(api,id,routes,active,parent,requireAudio,{staggerMs=800,retryMs=1000,budgetMs=5500}={}) {
  const cancel = new AbortController();
  const signal = AbortSignal.any([parent,cancel.signal]);
  const timer = setTimeout(()=>cancel.abort(), budgetMs);
  const candidates = [];
  const seen = new Set([active.key]);
  for (const route of routes) {
    if (!route.hls && route.quality === active.quality && !seen.has(route.key)) {
      seen.add(route.key);
      candidates.push(route);
    }
  }
  let winner;
  const failedFirst = Promise.withResolvers();
  const tryRoute = async (route,index) => {
    if (index) await Promise.race([delay(staggerMs,null,{signal}),failedFirst.promise]);
    for (let n=0; n<2; n++) {
      signal.throwIfAborted();
      try {
        const input = await open(api,id,route,parent,signal,{backup:true,requireAudio,timeoutMs:budgetMs});
        if (winner || signal.aborted) { await input.close(); return; }
        winner = input;
        cancel.abort();
        return;
      } catch(error) {
        if (!index) failedFirst.resolve();
        if (n || ![500,502,503,504].includes(error.httpStatus)) return;
        await delay(retryMs,null,{signal});
      }
    }
  };
  const done = Promise.allSettled(candidates.slice(0,2).map(tryRoute)).finally(()=>clearTimeout(timer));
  return {
    get ready() { return !!winner; },
    async take() {
      await done;
      const input = winner;
      winner = undefined;
      return input;
    },
    async close() {
      cancel.abort();
      await done;
      await winner?.close();
      winner = undefined;
    },
  };
}

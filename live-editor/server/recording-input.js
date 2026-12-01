import { DouyinFlv as FlvNormalizer, DouyinStreamChange as StreamChange } from './douyin-flv.js';
import { openHlsRecording } from './hls-recording.js';

const maxProbeBytes = 12 * 1024 * 1024;
const maxRoutesPerProtocol = 3;

// Insertion order records how recently each candidate failed within this live.
export function deferRecordingRoute(deferred, key) {
  deferred.delete(key);
  deferred.add(key);
}

// Keep both transports in each pass. On a failed pass the next poll starts at
// the next group, even if the platform rotates signatures on every lookup.
function routesForPass(metadata, pass, deferred) {
  const routes = metadata.streams?.length ? metadata.streams : [metadata.stream];
  const priorities = new Map(Array.from(deferred ?? [], (key, i) => [key, i + 1]));
  const occurrences = new Map();
  const result = [];
  for (const protocol of ['flv', 'hls']) {
    const group = [];
    for (const candidate of routes) {
      if (!candidate?.url || (candidate.protocol ?? 'flv') !== protocol) continue;
      const url = URL.parse(candidate.url);
      if (!url) continue;
      // Signatures expire across room lookups. Preserve the platform's candidate
      // order for otherwise indistinguishable alternatives at the same endpoint.
      const endpoint = JSON.stringify([protocol, url.origin, url.pathname, candidate.quality, !!candidate.cameraLayout]);
      const ordinal = occurrences.get(endpoint) ?? 0;
      occurrences.set(endpoint, ordinal + 1);
      const key = endpoint + ordinal;
      group.push({candidate, key, priority:priorities.get(key) ?? 0});
      priorities.delete(key);
    }
    if (!group.length) continue;
    const offset = (pass * maxRoutesPerProtocol) % group.length;
    const ordered = group.slice(offset).concat(group.slice(0, offset));
    ordered.sort((a,b) => a.priority - b.priority);
    result.push(...ordered.slice(0, maxRoutesPerProtocol));
  }
  // Keep only this broadcast's currently advertised routes. A failed FLV must
  // also yield to a healthy HLS when they are the only two available choices.
  for (const missing of priorities.keys()) deferred.delete(missing);
  return result.sort((a,b) => a.priority - b.priority);
}

async function openFlv(url, {request, streamRedirect}, headers, signal) {
  const origin = url;
  for (let i = 0; i <= 5; i++) {
    const response = await request(url, {signal, headers, redirect:'manual'});
    if ([301,302,303,307,308].includes(response.status)) {
      await response.body?.cancel();
      const next = response.headers.get('location');
      url = next && streamRedirect(new URL(next,url).href, origin);
      if (!url) throw new Error('直播服务器跳转地址无效。');
      continue;
    }
    if (response.ok && response.body) return response;
    await response.body?.cancel();
    throw new Error(`直播线路暂时不可用（HTTP ${response.status}）。`);
  }
  throw new Error('直播服务器跳转次数过多。');
}

// Validate a real video packet before creating files, starting chat or
// announcing a recording. Keep the accepted prefix for the original writer.
export async function openRecordingInput(metadata, recorder, parentSignal, pass = 0, deferred) {
  const headers = {'User-Agent':recorder.userAgent, Referer:recorder.referer};
  for (const {candidate, key} of routesForPass(metadata, pass, deferred)) {
    parentSignal.throwIfAborted();
    const url = recorder.streamUrl(candidate.url);
    if (!url) continue;
    const isHls = candidate.protocol === 'hls';
    const lifetime = new AbortController();
    const signal = AbortSignal.any([parentSignal,lifetime.signal]);
    const timer = setTimeout(() => lifetime.abort(), isHls ? 25000 : 10000);
    let response, reader;
    const cancelRead = () => { reader?.cancel().catch(() => {}); };
    const close = async () => {
      signal.removeEventListener('abort', cancelRead);
      lifetime.abort();
      try { await reader?.cancel(); } catch {}
      reader?.releaseLock();
      await response?.closed;
    };
    try {
      response = isHls
        ? await openHlsRecording({url, headers, signal, request:recorder.request, ffmpeg:recorder.ffmpeg,
          validateUrl:recorder.streamUrl, validateRedirect:recorder.streamRedirect, validateResource:recorder.streamResource})
        : await openFlv(url, recorder, headers, signal);
      reader = response.body.getReader();
      signal.addEventListener('abort', cancelRead, {once:true});
      signal.throwIfAborted();
      const normalizer = new FlvNormalizer();
      let prefix = [], prefixChange, probed = 0;
      while (normalizer.videoTime === null) {
        const {done, value} = await reader.read();
        signal.throwIfAborted();
        if (done || (probed += value.length) > maxProbeBytes) throw new Error('线路未提供有效画面。');
        let frames;
        try { frames = normalizer.feed(value); }
        catch (e) {
          if (e.code !== 'DOUYIN_STREAM_CHANGE' || normalizer.videoTime === null) throw e;
          frames = e.frames; prefixChange = e;
        }
        for (const frame of frames) prefix.push(frame);
      }
      async function* frames() {
        yield prefix;
        prefix = [];
        if (prefixChange) throw prefixChange;
        while (true) {
          let chunk;
          try { chunk = await reader.read(); }
          catch { throw new StreamChange('直播线路中断，重新获取可用画面。'); }
          if (chunk.done) break;
          let output;
          try { output = normalizer.feed(chunk.value); }
          catch (e) {
            if (e.code === 'DOUYIN_STREAM_CHANGE') { if (e.frames.length) yield e.frames; throw e; }
            throw new StreamChange('直播数据格式发生变化，重新获取兼容线路。');
          }
          yield output;
        }
        normalizer.finish();
      }
      return {candidate, key, normalizer, frames:frames(), close};
    } catch {
      await close();
      parentSignal.throwIfAborted();
      // While recovering from short recordings, three consistently unreachable
      // alternatives must also yield their places in the next probe budget.
      if (deferred?.size) deferRecordingRoute(deferred, key);
    } finally { clearTimeout(timer); }
  }
  throw Object.assign(new Error('已开播，当前线路未返回兼容画面，稍后重试。'), {code:'RECORDING_INPUT_UNAVAILABLE'});
}

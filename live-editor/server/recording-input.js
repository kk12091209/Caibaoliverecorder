import { RecordingReader } from './recording-read-ahead.js';
import { FlvNormalizer, StreamChange } from './flv-normalizer.js';
import { openHlsRecording } from './hls-recording.js';
import { recordingFfmpegPipe } from './recording-ffmpeg-pipe.js';
import { radioVideoArguments } from './radio-visualization.js';
import {downloadAvatar,normalizeAvatar,safeAvatarUrl} from './linkmic-avatars.js';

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
  return result.sort((a,b) => a.priority - b.priority ||
    (metadata.radio ? Number(!!a.candidate.audioOnly)-Number(!!b.candidate.audioOnly) : 0));
}

export async function openFlv(url, {request, streamRedirect}, headers, signal) {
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
    throw Object.assign(new Error(`直播线路暂时不可用（HTTP ${response.status}）。`),{httpStatus:response.status});
  }
  throw new Error('直播服务器跳转次数过多。');
}

// The header must explicitly declare audio alone. Seeing audio while the
// first video packet is late is common on ordinary livestreams.
async function probeFlv(reader,signal,allowAudioOnly=false) {
  const normalizer=new FlvNormalizer();
  let prefix=[], prefixChange, probed=0, audioOnly=false;
  while(normalizer.videoTime===null && !audioOnly) {
    const {done,value}=await reader.read();
    signal.throwIfAborted();
    if(done || (probed+=value.length)>maxProbeBytes)throw new Error('线路未提供有效画面。');
    let frames;
    try {frames=normalizer.feed(value);}
    catch(error) {
      if(!StreamChange.is(error) || normalizer.videoTime===null)throw error;
      frames=error.frames;prefixChange=error;
    }
    for(const frame of frames)prefix.push(frame);
    if(allowAudioOnly && prefix[0]?.[3]===1 && prefix[0][4]===4 && normalizer.videoTime===null &&
      !normalizer.codecs.has(9) && normalizer.codecs.get(8)?.length>=4) {
      audioOnly=frames.some(tag=>tag[0]===8 && tag[12]===1 && tag.length>17);
    }
  }
  async function* frames() {
    yield prefix;
    prefix=[];
    if(prefixChange)throw prefixChange;
    while(true) {
      let chunk;
      try {chunk=await reader.read();}
      catch(cause) {
        if(cause instanceof StreamChange)throw cause;
        throw new StreamChange('直播线路中断，重新获取可用画面。');
      }
      if(chunk.done)break;
      let output;
      try {output=normalizer.feed(chunk.value);}
      catch(error) {
        if(StreamChange.is(error)){if(error.frames.length)yield error.frames;throw error;}
        throw new StreamChange('直播数据格式发生变化，重新获取兼容线路。');
      }
      yield output;
    }
    normalizer.finish();
  }
  return {audioOnly,normalizer,frames:frames()};
}

async function visualizeRadio(audio,reader,recorder,avatarUrl,signal) {
  const {ffmpeg}=recorder;
  if(!ffmpeg)throw new Error('电台纯音频录制需要 FFmpeg 组件。');
  let portrait;
  if(safeAvatarUrl(avatarUrl)) {
    const bounded=AbortSignal.any([signal,AbortSignal.timeout(1500)]);
    try {
      const bytes=await downloadAvatar(avatarUrl,{request:recorder.request,signal:bounded});
      portrait=await normalizeAvatar(bytes,ffmpeg,bounded);
    }catch{signal.throwIfAborted();} // Audio can start with the built-in avatar.
  }
  async function* packets(processSignal) {
    const cancel=()=>{reader.cancel().catch(()=>{});};
    processSignal.addEventListener('abort',cancel,{once:true});
    try {
      processSignal.throwIfAborted();
      for await(const frames of audio.frames)for(const frame of frames) {
        if(frame[0]===9)throw new StreamChange('电台线路新增视频，重新连接以保留原始画面。');
        yield frame;
      }
    }finally{processSignal.removeEventListener('abort',cancel);}
  }
  const processError=new StreamChange('电台音频暂时无法处理，重新获取录制线路。');
  return recordingFfmpegPipe({ffmpeg,signal,input:packets,processError,portrait,
    startError:new StreamChange('电台录制组件无法启动。'),
    safeError:reason=>reason instanceof StreamChange?reason:processError,
    args:['-nostdin','-hide_banner','-loglevel','error','-protocol_whitelist','pipe','-f','flv',
      '-analyzeduration','200000','-probesize','64k','-i','pipe:0',
      ...(portrait?['-protocol_whitelist','pipe','-f','image2pipe','-c:v','png','-i','pipe:3']:[]),
      ...radioVideoArguments({avatar:!!portrait})]});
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
    const radio = recorder.platform==='douyin' && metadata.radio===true && candidate.radio===true;
    const readers=[];
    let response, visualization;
    const watchBody=body=>{
      const reader=new RecordingReader(body.getReader());
      readers.push(reader);
      return reader;
    };
    const cancelRead=()=>{for(const reader of readers)reader.cancel().catch(()=>{});};
    const close=async()=>{
      signal.removeEventListener('abort',cancelRead);
      lifetime.abort();
      await Promise.all(readers.map(reader=>reader.cancel().catch(()=>{})));
      for(const reader of readers)reader.releaseLock();
      await Promise.all([response?.closed,visualization?.closed]);
    };
    try {
      response = isHls
        ? await openHlsRecording({url, headers, signal, request:recorder.request, ffmpeg:recorder.ffmpeg, radio, audioOnly:candidate.audioOnly===true,
          validateUrl:recorder.streamUrl, validateRedirect:recorder.streamRedirect, validateResource:recorder.streamResource})
        : await openFlv(url, recorder, headers, signal);
      const reader=watchBody(response.body);
      signal.addEventListener('abort',cancelRead,{once:true});
      signal.throwIfAborted();
      let input=await probeFlv(reader,signal,radio);
      if(input.audioOnly) {
        visualization=await visualizeRadio(input,reader,recorder,metadata.avatarUrl,signal);
        input=await probeFlv(watchBody(visualization.body),signal);
      }
      // A source camera crop belongs to the broadcaster's video, never to the generated canvas.
      const chosen=visualization && candidate.cameraLayout?{...candidate,cameraLayout:null}:candidate;
      return {candidate:chosen,key,normalizer:input.normalizer,frames:input.frames,close,
        ...(!isHls&&!visualization&&{bufferSlowWrite:(progress,at)=>reader.bufferSlowWrite(progress,at)}),
        ...(visualization && {syntheticRadioVideo:true})};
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

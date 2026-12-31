import { inflate, brotliDecompress } from 'node:zlib';
import { promisify } from 'node:util';
import { setTimeout as delay, setImmediate as yieldTurn } from 'node:timers/promises';
import { openChatSocket } from './chat-websocket.js';
import { DESKTOP_USER_AGENT, parsePlatformJson } from './platform-http.js';
import { CaptureMessages } from './bili-capture-messages.js';

const decompress = {2:promisify(inflate), 3:promisify(brotliDecompress)};
const maxBytes = 8*1024*1024;
const invalid = () => Error('弹幕连接暂不可用。');

export function chatPacket(action,data) {
  const body = Buffer.from(data);
  const packet = Buffer.alloc(16+body.length);
  packet.writeUInt32BE(packet.length);
  packet.writeUInt16BE(16,4);
  packet.writeUInt16BE(1,6);
  packet.writeUInt32BE(action,8);
  packet.writeUInt32BE(1,12);
  body.copy(packet,16);
  return packet;
}

export async function decodeBiliPackets(buffer,accept,signal) {
  let remaining = 2*maxBytes, count = 0;
  async function walk(bytes,depth) {
    if (depth>2 || bytes.length>2*maxBytes) throw invalid();
    for (let at=0;at<bytes.length;) {
      signal.throwIfAborted();
      if (at+16>bytes.length || ++count>20000) throw invalid();
      if (!(count%250)) await yieldTurn();
      const length = bytes.readUInt32BE(at), header = bytes.readUInt16BE(at+4);
      const version = bytes.readUInt16BE(at+6), action = bytes.readUInt32BE(at+8);
      if (header<16 || length<header || at+length>bytes.length) throw invalid();
      const payload = bytes.subarray(at+header,at+length);
      at += length;
      if (version===2 || version===3) {
        if (remaining<=0 || depth>=2) throw invalid();
        const data = await decompress[version](payload,{maxOutputLength:remaining});
        remaining -= data.length;
        await walk(data,depth+1);
      } else if (version<=1 && action===3) accept(action);
      else if (version<=1 && (action===5 || action===8) && payload.length<=256*1024) {
        let event;
        try { event = parsePlatformJson(payload.toString()); }
        catch { continue; }
        accept(action,event);
      }
    }
  }
  if (!buffer.length || buffer.length>maxBytes) throw invalid();
  await walk(buffer,0);
}

function connect(raw,options) {
  const url = new URL(raw);
  if (!/^[\w.-]+\.bilibili\.com$/i.test(url.hostname) || !['','2245'].includes(url.port) ||
      url.pathname!=='/sub' || url.search || url.hash) throw invalid();
  return openChatSocket(url,{...options,headers:{Origin:'https://live.bilibili.com','User-Agent':DESKTOP_USER_AGENT}},invalid);
}

async function receive({api,id,write,report,signal,changed,openSocket=connect,authMs=10000,beatMs=30000,timeoutMs=90000},parser,round) {
  const {servers,auth} = await api.chat(id,signal);
  signal.throwIfAborted();
  const generation = new AbortController();
  const live = AbortSignal.any([signal,generation.signal]);
  const end = Promise.withResolvers();
  let socket, authenticated = false, pending = Promise.resolve(), bytes = 0, queued = 0, timer, beats;
  const stop = () => { generation.abort(); end.resolve(); };
  const heartbeat = () => {
    if (live.aborted) return;
    try { socket.send(chatPacket(2,'[object Object]')); }
    catch { stop(); }
  };
  const reset = ms => { clearTimeout(timer); timer = setTimeout(stop,ms); };
  const onMessage = payload => {
    if (live.aborted) return;
    const at = performance.now();
    bytes += payload.length;
    if (bytes>maxBytes || ++queued>2000) return stop();
    pending = pending.then(()=>decodeBiliPackets(payload,(action,data)=>{
      if (live.aborted) return;
      if (!authenticated) {
        if (action!==8) return;
        if (data?.code!==0 || !socket) return stop();
        authenticated = true;
        reset(timeoutMs);
        heartbeat();
        beats = setInterval(heartbeat,beatMs);
        report('已连接弹幕。');
      } else if (action===3) reset(timeoutMs);
      else if (action===5) {
        if (data?.cmd==='LIVE' || data?.cmd==='PREPARING') changed?.();
        let messages;
        try { messages = parser.parse(data,at); }
        catch { return; } // Bad gift metadata must not drop a whole batch.
        for (const message of messages) write(message,at);
      }
    },live)).catch(stop).finally(()=>{ bytes -= payload.length; queued--; });
  };
  try {
    socket = await openSocket(servers[round%servers.length],{signal:live,onMessage,onClose:stop});
    live.throwIfAborted();
    reset(authMs);
    socket.send(chatPacket(7,JSON.stringify(auth)));
    await end.promise;
    return authenticated;
  } finally {
    stop();
    clearTimeout(timer);
    clearInterval(beats);
    socket?.close();
    await pending;
  }
}

// Only refresh chat credentials on a socket failure. No media or room restart.
export async function watchBiliChat(options) {
  const {signal,id,report,retryMs=1000} = options;
  const parser = new CaptureMessages(id);
  let failures = 0;
  for (let round=0;!signal.aborted;round++) {
    const since = performance.now();
    let connected = false;
    try { connected = await receive(options,parser,round); }
    catch { /* Report a fixed string, never a response, token, URL or comment. */ }
    if (signal.aborted) return;
    report('弹幕暂时中断，正在重新连接。');
    if (connected && performance.now()-since>=5000) { failures = 0; continue; }
    await delay(Math.min(30000,retryMs*2**Math.min(5,failures++)),null,{signal}).catch(()=>{});
  }
}

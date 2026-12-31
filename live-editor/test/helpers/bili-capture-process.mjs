// The only test entry for a detached capture service. Keep fixtures out of
// the installed server, including DNS, cookies, auth and media overrides.
import { spawn } from 'node:child_process';
import { BiliCaptureApi } from '../../server/bili-capture-api.js';
import { entry } from '../../server/bili-capture-channel.js';
import { watchBiliChat } from '../../server/bili-capture-chat.js';
import { runCapture } from '../../server/bili-capture-worker.js';

export function loopbackCapture(port,observe=()=>{}) {
  if (!Number.isInteger(port) || port<1 || port>65535) throw Error('Invalid fixture port');
  return (executable,args,options)=>{
    if (executable!==process.execPath || args.length!==1 || args[0]!==entry) throw Error('Unexpected test worker');
    const child = spawn(executable,[import.meta.filename,String(port)],options);
    observe(child);
    return child;
  };
}

if (import.meta.main) {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port<1 || port>65535) throw Error('Expected loopback port');
  const base = 'http://127.0.0.1:'+port;
  const api = new BiliCaptureApi({request:async(raw,options)=>{
    const {pathname,search} = new URL(raw);
    const response = await fetch(base+pathname+search,{...options,redirect:'error'});
    if (!response.ok || !pathname.startsWith('/xlive/')) return response;
    const result = await response.json();
    for (const host of result.data?.host_list || []) Object.assign(host,{host:'mock.chat.bilibili.com',wss_port:443});
    for (const stream of result.data?.playurl_info?.playurl?.stream || [])
      for (const format of stream.format) for (const codec of format.codec)
        for (const row of codec.url_info) row.host = 'https://mock.bilivideo.com';
    return Response.json(result);
  }});
  const openSocket = (_url,{signal,onMessage,onClose})=>new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const socket = new WebSocket('ws://127.0.0.1:'+port+'/sub');
    socket.binaryType = 'arraybuffer';
    const close = ()=>{ socket.close(); onClose(); reject(Error('closed')); };
    signal.addEventListener('abort',close,{once:true});
    socket.onmessage = e=>onMessage(Buffer.from(e.data));
    socket.onclose = ()=>{ signal.removeEventListener('abort',close); onClose(); reject(Error('closed')); };
    socket.onerror = close;
    socket.onopen = ()=>resolve({send:packet=>socket.send(packet),close});
  });
  await runCapture({api,chat:options=>watchBiliChat({...options,openSocket})});
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { changeCaptureRoom } from './bilibili-config.js';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicJson } from './service-runtime.js';
import { listenLocal } from './local-endpoint.js';
import { BiliCaptureApi } from './bili-capture-api.js';
import { CaptureHost } from './bili-capture-host.js';
import { captureLease, channel, entry, listenCapture, receipt, uncertain } from './bili-capture-channel.js';

// Only the bundled entry point can supply an API implementation. No module
// path, fixture domain or executable is accepted from the local control port.
export async function runCapture(options={}) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    if ((bytes+=chunk.length)>1024*1024) throw uncertain();
    chunks.push(chunk);
  }
  const {root,secret,ffmpeg,rooms,policyFile} = JSON.parse(Buffer.concat(chunks).toString());
  const lease = captureLease(root,true);
  if (!lease) throw uncertain();
  const instance = randomBytes(16).toString('hex');
  const events = [];
  let peer, stopping, idle, owner;
  const host = new CaptureHost({root,policyFile,rooms,api:new BiliCaptureApi({ffmpeg}),...options,
    changeRoom:(room,remove)=>changeCaptureRoom(path.join(root,'originals'),room,remove),
    notice:(room,message)=>peer?.send({room,message}),
    notify:event=>{
      // One unacknowledged notification on the wire. A long disconnection
      // must not overflow the channel on every subsequent reattachment.
      const send = !events.length || events.length>=2048;
      if (events.length>=2048) events.shift(); // File scan recovers older entries.
      events.push(event);
      if (send && peer) peer.send({event:events[0]});
    },
  });

  function detached() {
    clearTimeout(idle);
    if (!stopping && !peer) idle = setTimeout(()=>{
      if (!peer && ![...host.rooms].some(room=>room.wanted || room.task)) void stop();
    },15000);
  }

  async function command(client,request) {
    if (client!==peer) return;
    if (request.ack) {
      if (events[0]?.EventId===request.ack) {
        events.shift();
        if (events.length) client.send({event:events[0]});
      }
      return;
    }
    if (stopping || !Number.isSafeInteger(request.id)) return;
    if (request.route==='shutdown' && request.method==='POST') {
      await stop(request.id);
      return;
    }
    try { client.send({id:request.id,result:await host.handle(request)}); }
    catch { client.send({id:request.id,failed:true}); }
  }

  const server = listenCapture(secret,instance,socket=>{
    if (stopping || !owner) return socket.destroy();
    clearTimeout(idle);
    const client = {socket};
    client.send = channel(socket,request=>void command(client,request).catch(()=>socket.destroy()),()=>{
      if (client===peer) { peer=null; detached(); }
    });
    peer?.socket.destroy();
    peer = client;
    client.send({owner});
    if (events.length) client.send({event:events[0]});
  });

  // A room poll is two seconds apart. Never let a transient in-flight write
  // grow into a fictitious two-second stall in the editor's health monitor.
  const telemetry = setInterval(()=>{
    if (!peer) return;
    const writers = [...host.rooms].map(room=>room.writerSample()).filter(Boolean);
    if (writers.length) peer.send({writers});
  },200);
  telemetry.unref();

  async function finish(id) {
    clearInterval(telemetry);
    clearTimeout(idle);
    server.close();
    await host.close();
    const until = performance.now()+3000;
    while (events.length && peer && performance.now()<until) await delay(20);
    if (id && peer) peer.send({id,result:true});
    peer?.socket.end();
    // Release ownership only after the final file is closed.
    await fs.unlink(receipt(root)).catch(()=>{});
    lease.close();
    if (peer) {
      const timer = setTimeout(()=>peer?.socket.destroy(),1000);
      timer.unref();
    }
  }
  function stop(id) { return stopping ??= finish(id); }
  const port = await listenLocal(server);
  owner = {engine:'caibo',entry,node:process.execPath,root,pid:process.pid,port,instance};
  await atomicJson(receipt(root),owner);
  process.stdout.on('error',()=>{});
  process.stdout.write(Buffer.of(1));
  process.once('SIGINT',()=>void stop());
  process.once('SIGTERM',()=>void stop());
  detached();
}

if (import.meta.main) runCapture().catch(()=>process.exit(1));

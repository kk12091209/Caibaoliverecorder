import { randomUUID } from 'node:crypto';
import { validId } from './bilibili-config.js';
import { CaptureRoom } from './bili-capture-room.js';

const refused = () => Error('无法核对当前录制任务。');

// Only the subset owned by the editor. Do not expose a file browser,
// configurable webhook, custom API host, arbitrary FFmpeg arguments or scripts.
export class CaptureHost {
  constructor({root,policyFile,api,rooms,chat,notice,notify,spaceGuard,timing,changeRoom}) {
    this.api = api;
    this.changeRoom = changeRoom;
    this.rooms = new Set();
    this.shutdown = new AbortController();
    this.options = {root,policyFile,api,chat,notice,spaceGuard,timing,
      claim:(room,next)=>{
        if (this.#get(next.roomId,room) || next.shortId && this.#get(next.shortId,room)) throw refused();
      },
      event:(EventType,EventData)=>notify({EventId:randomUUID(),EventTimestamp:new Date().toISOString(),EventType,EventData}),
    };
    for (const meta of rooms) {
      if (!validId(meta.roomId) || this.#get(meta.roomId)) throw refused();
      const room = this.#create({roomId:meta.roomId,shortId:meta.shortId||0,name:meta.name,title:meta.title,streaming:false});
      room.auto = meta.auto===true;
    }
  }

  #get(id,except) {
    for (const room of this.rooms) {
      if (room!==except && (room.id===id || room.metadata.shortId===id)) return room;
    }
  }

  #create(meta) {
    const room = new CaptureRoom(meta,this.options);
    this.rooms.add(room);
    return room;
  }

  // Serialize mutations without blocking health reads on a slow room lookup.
  handle(request) {
    if (this.shutdown.signal.aborted) throw refused();
    if (request.method==='GET' && request.route==='room') return [...this.rooms].map(room=>room.snapshot());
    const operation = (this.pending ?? Promise.resolve()).then(()=>this.#command(request));
    this.pending = operation.catch(()=>{});
    return operation;
  }

  async #command({route,body,method}) {
    const {signal} = this.shutdown;
    signal.throwIfAborted();
    if (route==='credentials/cookie' && method==='POST') {
      if (this.api.setCookie(body.cookie)) await Promise.all([...this.rooms].map(room=>room.refreshChat()));
      return {supported:true,configured:!!body.cookie};
    }
    if (route==='room' && method==='POST' && validId(body?.roomId)) {
      let room = this.#get(body.roomId);
      if (!room) {
        if (this.rooms.size>=64) throw refused();
        const info = await this.api.room(body.roomId,AbortSignal.any([signal,AbortSignal.timeout(8000)]));
        signal.throwIfAborted();
        room = this.#get(info.roomId);
        if (!room) {
          await this.changeRoom?.(info,false);
          signal.throwIfAborted();
          room = this.#get(info.roomId) ?? this.#create(info);
        }
      }
      room.auto = body.autoRecord===true;
      if (room.auto && !room.enabled) await room.start();
      return room.snapshot();
    }
    const match = /^room\/(\d+)(?:\/(config|start|stop|probe-auto-recording)(?:\?(.*))?)?$/.exec(route);
    if (!match || !validId(Number(match[1]))) throw refused();
    const room = this.#get(Number(match[1]));
    if (!room) throw refused();
    const params = new URLSearchParams(match[3]);
    if (method==='DELETE' && !match[2]) {
      if (room.task || room.enabled) throw refused();
      await this.changeRoom?.(room.metadata,true);
      await room.close();
      this.rooms.delete(room);
      return null;
    }
    if (method==='GET' && !match[2]) {
      await room.resolveOwner(AbortSignal.any([signal,AbortSignal.timeout(8000)]));
      return room.snapshot();
    }
    if (method!=='POST') throw refused();
    switch (match[2]) {
      case 'config':
        if (typeof body?.autoRecord!=='boolean') throw refused();
        room.auto = body.autoRecord;
        if (!room.auto && !room.task) await room.stop();
        break;
      case 'start':
        await room.start(params.get('resumeDiskFull'));
        break;
      case 'stop': {
        const expected = params.get('expectedTaskId');
        if (params.has('recover') && !expected) throw refused();
        await room.stop(expected);
        break;
      }
      case 'probe-auto-recording':
        return {checked:room.wanted && await room.probe()};
      default: throw refused();
    }
    return room.snapshot();
  }

  async close() {
    this.shutdown.abort();
    this.api.close?.();
    await Promise.all([...this.rooms].map(room=>room.close()));
    await this.pending;
  }
}

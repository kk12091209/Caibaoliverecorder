import { prepareCoreConfig, validId } from './bilibili-config.js';
export { defaultCoreConfig } from './bilibili-config.js';
import {recordingDiskLatch} from './recording-disk-latch.js';

export function roomEnabled(room) {
  return !!room.recording || (typeof room.recordingEnabled==='boolean'
    ? room.recordingEnabled : !!room.autoRecord && room.autoRecordForThisSession!==false);
}
// User intent survives core exits. The core's AutoRecordForThisSession does not.
export class BilibiliRooms {
  constructor(store) {
    this.diskLatch=recordingDiskLatch(store.root);
    this.store=store;this.entries=new Map();this.operations=new Map();
    // Pending commands follow the room object when a short id is resolved.
    // Only intent is persisted. A reconnect restores it from the core snapshot.
    this.pendingStarts=new WeakMap();
    const saved=store.setting('bilibili-rooms');
    for(const room of Array.isArray(saved)?saved:[])if(room&&validId(room.roomId)&&typeof room.enabled==='boolean'){
      this.entries.set(room.roomId,{roomId:room.roomId,enabled:room.enabled,autoRecord:room.autoRecord!==false,
        shortId:validId(room.shortId)?room.shortId:0,name:String(room.name||'').slice(0,100),title:String(room.title||'').slice(0,300)});
    }
  }
  save(){this.store.setting('bilibili-rooms',[...this.entries.values()]);}
  get(id){return this.entries.get(id)||(validId(id)?[...this.entries.values()].find(room=>room.shortId===id):undefined);}
  set(id,patch){
    const room=this.get(id);if(!room)throw new Error('直播间不存在或已移除。');
    Object.assign(room,patch);this.save();
    if(room.enabled&&room.autoRecord)this.pendingStarts.set(room,{retryAt:0,failures:0});
    else this.pendingStarts.delete(room);
    return room;
  }
  confirmStart(raw,{restore=false}={}){
    const room=this.get(raw.roomId);
    if(raw.storageFullStopped||raw.recordingStopReason==='disk_full'||raw.autoRecord===true&&raw.autoRecordForThisSession!==false)
      this.pendingStarts.delete(room);
    else if(restore&&room?.enabled&&room.autoRecord&&!this.pendingStarts.has(room))
      this.pendingStarts.set(room,{retryAt:0,failures:0});
    return this.pendingStarts.get(room);
  }
  remove(id){const room=this.get(id);if(room)this.entries.delete(room.roomId);this.save();}
  capture(rooms,{resume=[],prune=false}={}) {
    let changed=false;
    for(const raw of rooms){
      if(!validId(raw.roomId))continue;
      let room=this.entries.get(raw.roomId);
      // The core resolves a short room number to its permanent ID asynchronously.
      if(!room&&validId(raw.shortId)&&raw.shortId!==raw.roomId){
        room=this.entries.get(raw.shortId);
        if(room){this.entries.delete(room.roomId);room.roomId=raw.roomId;this.entries.set(room.roomId,room);changed=true;}
      }
      if(!room){
        const enabled=typeof raw.recordingEnabled==='boolean'?raw.recordingEnabled
          : raw.autoRecordForThisSession===false?false:!!raw.recording||!!raw.autoRecord||resume.includes(raw.roomId);
        room={roomId:raw.roomId,enabled,autoRecord:!!raw.autoRecord,shortId:0,name:'',title:''};
        this.entries.set(raw.roomId,room);changed=true;
      }
      if(validId(raw.shortId)&&room.shortId!==raw.shortId){room.shortId=raw.shortId;changed=true;}
      for(const [key,length] of [['name',100],['title',300]])if(typeof raw[key]==='string'){
        const value=raw[key].slice(0,length);if(room[key]!==value){room[key]=value;changed=true;}
      }
    }
    if(prune){const ids=new Set(rooms.map(room=>room.roomId));for(const id of this.entries.keys())if(!ids.has(id)&&!this.operations.has(id)){this.entries.delete(id);changed=true;}}
    if(changed)this.save();
    return rooms.map(raw=>this.project(raw));
  }
  storageFullStopped(raw) {
    if(raw?.recordingStopReason==='disk_full')return true;
    const room=this.get(raw?.roomId);
    const ids=new Set([raw?.roomId,raw?.shortId,room?.roomId,room?.shortId]);
    for(const id of ids)if(validId(id)&&this.diskLatch.isStopped('bilibili',id))return true;
    return false;
  }
  project(raw){
    const room=this.get(raw.roomId),stopped=!!raw.storageFullStopped||raw.recordingStopReason==='disk_full';
    if(!room&&!stopped)return raw;
    const enabled=!!room?.enabled&&!stopped;
    const pending=enabled&&this.pendingStarts.has(room);
    return {...raw,storageFullStopped:stopped,autoRecord:room?.autoRecord??raw.autoRecord,recordingEnabled:enabled,autoRecordForThisSession:enabled&&!pending,
      ...(pending?{recordingHealth:{state:'confirming',message:'录制核心尚未确认开启监控，稍后自动重试。'}}:{})};
  }
  sampleDiskStops(rooms){return rooms.map(raw=>({...raw,storageFullStopped:this.storageFullStopped(raw)}));}
  snapshot(){return this.sampleDiskStops([...this.entries.values()]).map(room=>this.project({...room,name:room.name||`直播间 ${room.roomId}`,streaming:false,recording:false}));}
  async serial(id,action) {
    if(!validId(id))throw new Error('直播间编号无效。');
    id=this.get(id)?.roomId??id;
    const previous=this.operations.get(id);
    const pending=(previous||Promise.resolve()).catch(()=>{}).then(action);
    this.operations.set(id,pending);
    try{return await pending;}finally{if(this.operations.get(id)===pending)this.operations.delete(id);}
  }
  prepareLaunch(directory, assertOpen, options) {
    return prepareCoreConfig(this, directory, assertOpen, options);
  }
}

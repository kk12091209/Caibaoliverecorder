import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {recordingDiskLatch} from './recording-disk-latch.js';

export function roomEnabled(room) {
  return !!room.recording || (typeof room.recordingEnabled==='boolean'
    ? room.recordingEnabled : !!room.autoRecord && room.autoRecordForThisSession!==false);
}
const validId=id=>Number.isInteger(id)&&id>0&&id<=2147483647;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
export function defaultCoreConfig(rooms=[]) {
  return {version:3,global:{RecordDanmaku:{HasValue:true,Value:true},RecordDanmakuGift:{HasValue:true,Value:true},RecordDanmakuGuard:{HasValue:true,Value:true},RecordDanmakuSuperChat:{HasValue:true,Value:false},CuttingMode:{HasValue:true,Value:0},RecordDanmakuFlushInterval:{HasValue:true,Value:0}},
    // Never start recording before restoring the saved user intent through the API.
    rooms:rooms.map(room=>({RoomId:{HasValue:true,Value:room.roomId},AutoRecord:{HasValue:true,Value:false}}))};
}
function configProblem(config) {
  if(!object(config))return '顶层必须为对象';
  if(config.version!==3)return '不支持的配置版本';
  // Missing containers use the core defaults; explicit null overrides those
  // defaults and would crash the core before it can expose its HTTP API.
  if(Object.hasOwn(config,'global')&&!object(config.global))return '全局配置 global 结构异常';
  if(Object.hasOwn(config,'rooms')&&!Array.isArray(config.rooms))return '房间列表 rooms 结构异常';
  // The core omits default values when saving: {HasValue:true} is a valid false.
  if(!(config.rooms??[]).every(room=>
    object(room)&&(room.RoomId==null||object(room.RoomId)&&(!room.RoomId.HasValue||validId(room.RoomId.Value)))&&
    (room.AutoRecord==null||object(room.AutoRecord)&&(!room.AutoRecord.HasValue||!Object.hasOwn(room.AutoRecord,'Value')||typeof room.AutoRecord.Value==='boolean'))))return '房间条目结构异常';
  return '';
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
  async prepareLaunch(directory,assertOpen) {
    // Runs only before launching an absent core, never while its config writer is live.
    // Persisted stops also win when a preceding HTTP stop/config request failed.
    const file=path.join(directory,'config.json'),stat=await fs.lstat(file);
    if(!stat.isFile()||stat.isSymbolicLink())throw new Error('录制核心配置文件异常，已保留原文件。');
    const original=await fs.readFile(file);let config,problem;
    try{config=JSON.parse(original.toString('utf8').replace(/^\uFEFF/,''));problem=configProblem(config);}
    catch(error){if(!(error instanceof SyntaxError))throw error;problem='JSON 无法解析';}
    if(problem) {
      const recovery=path.join(this.store.root,'recovery');
      await fs.mkdir(recovery,{recursive:true,mode:0o700});
      const recoveryStat=await fs.lstat(recovery);
      if(!recoveryStat.isDirectory()||recoveryStat.isSymbolicLink())throw new Error('录制配置恢复目录异常，已保留原文件。');
      assertOpen();
      const backup=path.join(recovery,'recorder-config-'+randomUUID()+'.json');
      await fs.writeFile(backup,original,{flag:'wx',mode:0o600,flush:true});
      const temporary=path.join(directory,`.config-start-${randomUUID()}.tmp`);
      try {
        assertOpen();await fs.writeFile(temporary,JSON.stringify(defaultCoreConfig([...this.entries.values()]),null,2),{flag:'wx',mode:0o600,flush:true});
        assertOpen();await fs.rename(temporary,file);
      } finally {await fs.rm(temporary,{force:true});}
      this.store.recovery??={};this.store.recovery.coreConfigRecovered=true;
      this.store.diagnostics?.record('数据恢复',`录制配置已备份并恢复（${problem}）；录像保留，沿用保存的录制开关`,{level:'警告',important:true});
      return;
    }
    let changed=false;
    for(const raw of config.rooms??[]){
      const id=raw.RoomId?.Value,room=this.get(id);
      if(room&&(!room.enabled||!room.autoRecord)&&!(raw.AutoRecord?.HasValue===true&&raw.AutoRecord.Value!==true)){
        raw.AutoRecord={HasValue:true,Value:false};changed=true;
      }
    }
    if(!changed)return;
    const temporary=path.join(directory,`.config-start-${randomUUID()}.tmp`);
    try{assertOpen();await fs.writeFile(temporary,JSON.stringify(config,null,2),{flag:'wx'});assertOpen();await fs.rename(temporary,file);}
    finally{await fs.rm(temporary,{force:true});}
  }
}

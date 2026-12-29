import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DouyinStreamChange as StreamChange} from './douyin-flv.js';
import {deferRecordingRoute, openRecordingInput} from './recording-input.js';
import {chatRate} from './chat-rules.js';
import {observeWrittenRecordingFiles,sealWrittenRecordingFiles} from './recording-file-receipts.js';
import {hasRecordingSpace, isOriginalDiskFull, isRecordingSpaceError, OriginalDiskSpaceGuard} from './recording-disk-space.js';
import {recordingDiskLatch} from './recording-disk-latch.js';
import {checkedFile, fingerprint} from './storage-files.js';

const diskStopMessage='原片磁盘空间或写入配额不足，录制已停止。腾出空间后请手动开始录制。';
const databaseDiskStopMessage='素材数据库空间不足，本次录制未开始。腾出空间后请手动开始录制。';

async function removeUnregisteredFile(root, file, handle, initialBytes) {
  if (!handle) return;
  const opened=await handle.stat({bigint:true});
  if (!opened.isFile() || opened.nlink!==1n) return;
  if (opened.size!==0n) {
    if (!initialBytes || opened.size!==BigInt(initialBytes.length)) return;
    const actual=Buffer.alloc(initialBytes.length);
    const {bytesRead}=await handle.read(actual,0,actual.length,0);
    if (bytesRead!==actual.length || !actual.equals(initialBytes)) return;
  }
  const atPath=await checkedFile(root,file,{missing:true});
  if (atPath?.nlink===1n && fingerprint(atPath)===fingerprint(opened)) await fs.unlink(file);
}

export const xmlText=value=>String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
export async function writeAll(file, bytes, position = null) {
  bytes = Buffer.from(bytes);
  let written = 0;
  while (written < bytes.length) {
    let result;
    try {result=await file.write(bytes, written, bytes.length - written, position === null ? null : position + written);}
    catch(error){if(isOriginalDiskFull(error))error.partialWriteBytes=written;throw error;}
    if (!result.bytesWritten) throw new Error('录像写入失败。');
    written += result.bytesWritten;
  }
}

// Windows append-only handles cannot truncate. Create a new file exclusively
// and append at explicit offsets so retries still work after a rollback.
export const openChatXml = file => fs.open(file, 'wx+');
export async function appendChatXml(file,bytes){
  const offset=(await file.stat()).size;
  try{await writeAll(file,bytes,offset);}
  catch(error){
    try{await file.truncate(offset);}
    catch{throw Object.assign(new Error('弹幕文件无法恢复写入位置。'),{code:'CHAT_XML_ROLLBACK_FAILED'});}
    throw error;
  }
}
export function chatXml(batch,platform='douyin'){
  return batch.messages.map(message=>`<d platform="${platform}" p="${message.time.toFixed(3)},1,25,${xmlText(message.color)},0,0,0,0" user="${xmlText(message.user)}" uid="${xmlText(message.id)}"${message.senderId?` sender_id="${xmlText(message.senderId)}"`:''}>${xmlText(message.text)}</d>\n`).join('')+
    batch.density.map(bucket=>`<density ts="${bucket.second}" count="${bucket.count}" kept="${bucket.kept}"/>\n`).join('')+
    (batch.gifts||[]).flatMap(g=>{
      const updates=g.updates?.length?g.updates:[{count:g.count,totalPrice:g.totalPrice}];
      return updates.map(update=>`<gift platform="${platform}" eventid="${xmlText(g.id)}" ts="${g.time.toFixed(3)}"${Number.isFinite(update.time)?` update_at="${update.time.toFixed(3)}"`:''} user="${xmlText(g.user)}"${g.senderId?` sender_id="${xmlText(g.senderId)}"`:''} giftid="${xmlText(g.giftId)}" giftname="${xmlText(g.name)}" giftcount="${update.count}"${update.totalPrice===null?'':` total_price="${update.totalPrice}"`} icon="${xmlText(g.icon)}"/>\n`);
    }).join('');
}

export class FlvRecorder {
  constructor(store,{platform,label,resolver,request=fetch,chat,userAgent,referer,streamUrl,streamRedirect,streamResource,ffmpeg,chatStatusMessage=()=>null,now=Date.now,pollMs=5000,idleMs=20000,mediaIdleMs=10000,watchdogMs=1000}={}) {
    for(const value of [pollMs,idleMs,mediaIdleMs,watchdogMs])if(!Number.isSafeInteger(value)||value<1)throw new Error('录制监测间隔无效。');
    Object.assign(this,{store,platform,label,resolver,request,chat,userAgent,referer,streamUrl,streamRedirect,streamResource,ffmpeg,chatStatusMessage,now,pollMs,idleMs,mediaIdleMs,watchdogMs});this.entries=new Map();this.started=false;this.closed=false;this.paused=false;this.shutdown=new AbortController();
    this.chat.setRateLimit?.(chatRate(store));
    this.diskLatch=recordingDiskLatch(store.root);
    this.credentialVersion=0;
    const savedRooms=store.setting(this.platform+'-rooms');
    this.savedRoomsJson = JSON.stringify(savedRooms ?? []);
    for(const saved of Array.isArray(savedRooms)?savedRooms:[])if(saved&&typeof saved.webRid==='string'&&/^\d{1,20}$/.test(saved.webRid)&&this.entries.size<64)this.entries.set(saved.webRid,this.entry(saved));
  }
  entry(saved){
    const room={webRid:saved.webRid,name:String(saved.name||this.label+'直播间').slice(0,100),title:String(saved.title||'').slice(0,300),autoRecord:saved.autoRecord!==false,enabled:saved.enabled!==false,followers:new Map(),streaming:false,recording:false,error:'',chatError:'',nextPoll:0,retryAt:0,recoveryFailures:0,recoveryReason:'',storageFullStopped:false,legacyDiskWait:saved.diskWait===true,startGeneration:0};
    try {
      if (saved.diskWait===true || saved.storageFullStopped===true) this.diskLatch.stop(this.platform,room.webRid);
      room.storageFullStopped=this.diskLatch.isStopped(this.platform,room.webRid);
      if (room.storageFullStopped) room.error=diskStopMessage;
    } catch {
      room.storageFullStopped=true;
      room.error='无法核对磁盘停录状态，请检查磁盘后手动开始录制。';
    }
    return room;
  }
  recordingForAnchor(key) {
    const room = [...this.entries.values()].find(item => item.recording && item.recordingAnchorKey === key);
    const session = room?.session && this.store.session(room.session);
    return session?.status === 'recording' ? session : null;
  }
  wanted(room){return room.enabled||[...room.followers].some(([uid,roomId])=>roomId===room.metadata?.roomId&&
    (!this.policy?.blocked(this.platform,uid)||this.continuesBroadcast(room)));}
  continuesBroadcast(room,metadata=room.metadata){
    return !!room.session&&metadata?.streaming===true&&room.actualRoom===metadata.roomId;
  }
  policyPending(room){return this.policy?.blocked(this.platform,room.metadata?.ownerId)&&
    (room.recording||this.continuesBroadcast(room));}
  get rooms(){return [...this.entries.values()].map(room=>{
    const targets=this.diskTargets?.(room)??[];
    const storageFullStopped=room.storageFullStopped || targets.length>0 && targets.every(t=>this.targetDiskStopped(t));
    return {platform:this.platform,roomId:this.platform+':'+room.webRid,webRid:room.webRid,name:room.name,title:room.title,followOnly:room.followOnly===true,streaming:room.streaming,recording:room.recording,recordingEnabled:!storageFullStopped&&this.wanted(room),storageFullStopped,followUsers:room.followers.size,autoRecord:room.autoRecord,autoRecordForThisSession:this.wanted(room),error:storageFullStopped?(room.error||diskStopMessage):room.error,chatError:this.chat.snapshot?.(room.sourceId)?.error||room.chatError,chatStatus:room.sourceId?(this.chat.snapshot?.(room.sourceId)??null):null,recordingHealth:room.recoveryReason?{state:'recovering',message:room.recoveryReason}:null,recordingProgress:room.progress?{...room.progress}:null,policyPending:!!this.policyPending(room)};
  });}
  async applyCredentials(){
    // Reauthenticate chat only; never interrupt the video writer on a login edit.
    const version=++this.credentialVersion;
    const current=()=>!this.closed&&version===this.credentialVersion;
    if(!this.entries.size||this.closed)return;
    let details;
    try{details=await this.resolver.cookie(AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(15000)]));}
    catch(error){
      if(!current())return;
      for(const room of this.entries.values()){
        if(room.metadata)room.metadata.cookie='';
        if(room.sourceId)this.chat.update?.(room.sourceId,{cookie:'',userUniqueId:room.metadata?.userUniqueId},{reauthenticate:true});
        room.credentialsPending=true;
        room.nextPoll=0;
      }
      throw error;
    }
    if(!current())return;
    for(const room of this.entries.values()){
      if(room.metadata)Object.assign(room.metadata,details);
      if(room.sourceId)this.chat.update?.(room.sourceId,details,{reauthenticate:true});
      room.credentialsPending=false;
    }
  }

  roomSettings(entries = this.entries) {
    return [...entries.values()].filter(room => !room.followOnly)
      .map(room => {
        const {webRid,name,title,autoRecord,enabled,storageFullStopped}=room;
        return {webRid,name,title,autoRecord,enabled,...(storageFullStopped && {storageFullStopped:true}),...this.roomLookupDetails?.(room)};
      });
  }
  save() {
    const rooms = this.roomSettings();
    const serialized = JSON.stringify(rooms);
    if (serialized === this.savedRoomsJson) return;
    this.store.setting(this.platform+'-rooms', rooms);
    this.savedRoomsJson = serialized;
  }
  async acquireFollow(uid,metadata,isCurrent=()=>true){
    this.assertOpen();let room=this.entries.get(metadata.webRid);
    this.policy?.assertAllowed(this.platform,uid);
    if(!room || !this.continuesBroadcast(room,metadata))this.policy?.assertAllowed(this.platform,metadata.ownerId);
    if(!room){if(this.entries.size>=64)throw Error(this.label+'监控房间已达上限。');room=this.entry({...metadata,autoRecord:false,enabled:false});room.followOnly=true;this.entries.set(room.webRid,room);}
    if(room.actualRoom&&room.actualRoom!==metadata.roomId)await this.finish(room);
    this.assertOpen();if(!isCurrent())throw Error('跟随任务已变化。');Object.assign(room,this.roomLookupDetails?.(metadata));room.metadata=metadata;room.name=metadata.name;room.title=metadata.title;room.streaming=metadata.streaming;room.followers.set(uid,metadata.roomId);room.nextPoll=this.now()+15000;this.maybeRecord(room);
  }
  async releaseFollow(uid,webRid){
    const room=this.entries.get(webRid);if(!room)return;room.followers.delete(uid);
    if(!this.wanted(room))await this.finish(room);
    if(room.followOnly&&!room.followers.size&&!room.enabled&&this.entries.get(webRid)===room)this.entries.delete(webRid);
  }
  start(){
    if(this.closed||this.started)return;this.started=true;
    // Only recover our namespace. Bilibili's independent writer is untouched.
    for(const session of this.store.all("SELECT id FROM sessions WHERE room=0 AND status IN ('recording','waiting')"))if(this.store.setting(this.platform+'-session:'+session.id)){
      this.store.run('UPDATE sources SET closed=1 WHERE session=? AND closed=0',session.id);this.store.run("UPDATE sessions SET status='finishing' WHERE id=?",session.id);
    }
    this.schedule();void this.poll().catch(error=>this.reportPollError(error));
  }
  reportPollError(error){if(!this.closed)this.store.diagnostics?.record(this.label+'监控循环',error,{level:'错误'});}
  schedule(){if(this.closed||this.paused||!this.started||this.timer)return;this.timer=setTimeout(async()=>{this.timer=null;try{await this.poll();}catch(error){this.reportPollError(error);}finally{this.schedule();}},this.pollMs);}
  assertOpen(){if(this.closed)throw new Error('录制服务已关闭。');}
  room(key){const room=this.entries.get(String(key).replace(this.platform+':',''));if(!room)throw new Error('直播间不存在。');return room;}
  resolvedEntry(metadata,autoRecord) {
    const room=this.entry({...metadata,autoRecord,enabled:autoRecord});
    room.metadata=metadata;room.streaming=metadata.streaming;room.nextPoll=this.now()+15000;
    return room;
  }
  async add(descriptor,autoRecord=true){
    this.assertOpen();const existing=this.entries.get(descriptor.webRid);if(existing){this.policy?.assertAllowed(this.platform,descriptor.metadata?.ownerId??existing.metadata?.ownerId);if(existing.followOnly){existing.followOnly=false;existing.autoRecord=autoRecord;existing.enabled=autoRecord;this.save();this.maybeRecord(existing);}return this.rooms.find(room=>room.webRid===descriptor.webRid);}
    if(this.entries.size>=64)throw new Error(this.label+'监控房间已达上限。');
    const metadata=descriptor.metadata||await this.resolver.room(descriptor.webRid,{signal:AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(15000)])});this.assertOpen();
    this.validateMetadata?.({webRid:descriptor.webRid},metadata);
    this.policy?.assertAllowed(this.platform,metadata.ownerId);
    // Another concurrent request may have added this same room.
    if(!this.entries.has(descriptor.webRid)){if(this.entries.size>=64)throw new Error(this.label+'监控房间已达上限。');const room=this.resolvedEntry(metadata,autoRecord);this.entries.set(room.webRid,room);this.save();this.maybeRecord(room);}
    return this.rooms.find(room=>room.webRid===descriptor.webRid);
  }
  poll(force=false){
    if(this.closed||this.paused||!this.started)return Promise.resolve();if(this.polling)return this.polling;
    this.polling=(async()=>{
      // A closed file can outlive a full SQLite volume and the live room.
      // Its local state must settle even if every remote lookup now fails.
      for(const room of this.entries.values()){
        if(room.active || !room.pendingSourceClose || this.now()<(room.closeRetryAt||0))continue;
        try {this.finishSource(room);}
        catch(error){
          room.closeRetryAt=this.now()+30000;
          if(!isRecordingSpaceError(error))this.reportPollError(error);
        }
      }
      // Follow-only rooms have no direct subscription. Keep checking them while
      // any follower is attached, even when the last lookup was inconclusive.
      // An explicit refresh may also resolve a legacy room into its host
      // identity. Scheduled polls never refresh a stopped legacy binding.
      const monitored=room=>this.entries.get(room.webRid)===room &&
        (room.enabled||room.followers.size>0||force&&!room.followOnly&&!!this.onRoomMetadata);
      const rooms=[...this.entries.values()].filter(room=>monitored(room)&&(force||this.now()>=room.nextPoll));let cursor=0;
      const scan=async()=>{while(cursor<rooms.length&&!this.closed&&!this.paused){const room=rooms[cursor++];
        if(!monitored(room))continue;
        const version=this.credentialVersion;
        try{
          const details=this.roomLookupDetails?.(room);
          const metadata=await this.resolver.room(room.webRid,{signal:AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(15000)]),...details});
          if(this.closed||!monitored(room)||version!==this.credentialVersion)continue;
          if(this.validateMetadata?.(room,metadata,details)===false)continue;
          room.metadata=metadata;room.name=metadata.name;room.title=metadata.title;room.streaming=metadata.streaming;if(!room.blocked&&!room.storageFullStopped)room.error='';
          if(room.sourceId)this.chat.update?.(room.sourceId,{cookie:metadata.cookie,userUniqueId:metadata.userUniqueId},{reauthenticate:room.credentialsPending===true});
          room.credentialsPending=false;
          room.nextPoll=this.now()+(metadata.streaming?15000:30000);
          if(!room.active&&room.retryAt>this.now())room.nextPoll=Math.min(room.nextPoll,room.retryAt);
          const capturingRoom = room.actualRoom || room.openingRoomId;
          if(!metadata.streaming||capturingRoom&&capturingRoom!==metadata.roomId){await this.finish(room);}
          if(this.policy?.blocked(this.platform,metadata.ownerId)){
            if(!this.policyPending(room)&&!room.followOnly&&await this.policy.removeIfBlocked(this.platform,metadata.ownerId,room.name,
              ()=>this.removeRoom(room.webRid,true)))continue;
          }else await this.onRoomMetadata?.(room,metadata);
          if(this.closed||!monitored(room)||version!==this.credentialVersion)continue;
          this.maybeRecord(room);
        }catch(error){
          if(this.closed||!monitored(room)||version!==this.credentialVersion)continue;
          if(this.onRoomLookupError?.(room,error))continue;
          this.store.diagnostics?.record(this.label+`开播检查 ${room.webRid}`,error,{level:'警告'});
          if(!room.storageFullStopped)room.error=this.label+'连接失败，正在重试。';
          room.nextPoll=this.now()+15000;
        }
      }};
      await Promise.all([scan(),scan()]);
      if(!this.closed) {
        try {this.save();}
        catch(error){if(!isRecordingSpaceError(error))throw error;}
      }
    })().finally(()=>{this.polling=null;});return this.polling;
  }
  maybeRecord(room){
    if(this.closed||this.paused||!this.started||room.active||this.now()<room.retryAt)return;
    if(room.pendingSourceClose||room.storageFullStopped||room.blocked||!this.wanted(room)||!room.streaming)return;
    if(!this.continuesBroadcast(room)){
      try{this.policy?.assertAllowed(this.platform,room.metadata?.ownerId);}
      catch(error){room.error=error.message;return;}
    }
    if(!room.metadata?.stream&&!room.metadata?.streams?.length){this.store.diagnostics?.record(this.label+'录制',`房间 ${room.webRid}：未提供可录制的画质或线路，继续监控`,{level:'警告'});room.error='已开播，平台暂未提供可录制的线路。';return;}
    try {
      const targets=this.diskTargets?.(room)??[];
      const allowed=targets.filter(target=>this.prepareTargetDisk(target));
      if (targets.length && !allowed.length)return;
      if (!this.diskLatch.prepare(this.platform,room.webRid)) {
        room.storageFullStopped=true;room.error=diskStopMessage;return;
      }
    } catch (error) {
      room.storageFullStopped=true;room.error='无法准备磁盘停录保护，请检查磁盘后手动开始录制。';
      this.store.diagnostics?.record(this.label+'录制',error,{level:'警告'});return;
    }
    clearTimeout(room.recoveryTimer);room.recoveryTimer=null;
    room.active=this.capture(room).catch(error=>{
      this.store.diagnostics?.record(this.label+'录制',error,{level:'错误'});
      if(room.storageFullStopped)return;
      if(isRecordingSpaceError(error)&&room.pendingSourceClose){
        room.error='素材库空间不足，正在等待保存录像信息。';room.retryAt=this.now()+30000;
      }else {if(!this.closed)room.error='录像写入失败，请检查磁盘后重试。';room.blocked=true;}
    }).finally(()=>{room.active=null;room.recording=false;room.abort=null;room.openingRoomId=null;room.sourceId=null;room.progress=null;room.nextPoll=room.recoveryTimer?room.retryAt:0;});
  }
  targetDiskStopped(target) {
    if (target.storageFullStopped===undefined) {
      try {target.storageFullStopped=this.diskLatch.isStopped(this.platform+'-user',target.uid);}
      catch {target.storageFullStopped=true;}
    }
    return target.storageFullStopped;
  }
  migrateTargetDiskStop(target) {
    // The earlier auto-resume build recorded diskWait only on the room.
    const oldRoom=this.entries.get(target.ownWebRid||target.roomId);
    if (!oldRoom?.legacyDiskWait)return;
    target.storageFullStopped=true;
    try {this.diskLatch.stop(this.platform+'-user',target.uid);}
    catch(error){this.store.diagnostics?.record(this.label+'主播停录保护',error,{level:'错误'});}
  }
  prepareTargetDisk(target) {
    if (this.targetDiskStopped(target))return false;
    if(!target.diskPermitReady) {
      try {target.diskPermitReady=this.diskLatch.prepare(this.platform+'-user',target.uid);}
      catch {target.diskPermitReady=false;}
      target.storageFullStopped=!target.diskPermitReady;
    }
    return target.diskPermitReady;
  }
  stopForFullDisk(room) {
    if (room.storageFullStopped)return;
    room.storageFullStopped=true;room.error=diskStopMessage;room.startGeneration++;
    room.recoveryReason='';clearTimeout(room.recoveryTimer);room.recoveryTimer=null;
    for (const target of this.diskTargets?.(room)??[]) {
      target.storageFullStopped=true;target.diskPermitReady=false;
      try {this.diskLatch.stop(this.platform+'-user',target.uid);}
      catch(error){this.store.diagnostics?.record(this.label+'主播停录保护',error,{level:'错误'});}
    }
    try {this.diskLatch.stop(this.platform,room.webRid);}
    catch(error){this.store.diagnostics?.record(this.label+'磁盘停录保护',error,{level:'错误'});}
    try {this.save();} catch(error){this.store.diagnostics?.record(this.label+'停录状态',error,{level:'警告'});}
    this.store.diagnostics?.record(this.label+'录制',`房间 ${room.webRid}：${diskStopMessage}`,{level:'警告'});
  }
  async clearDiskStop(webRid,target,isCurrent=()=>true) {
    const room=this.entries.get(webRid), generation=room?.startGeneration;
    const clearTarget=target && this.targetDiskStopped(target);
    const clearRoom=room?.storageFullStopped || webRid && this.diskLatch.isStopped(this.platform,webRid);
    if (!clearTarget && !clearRoom) return;
    if(room?.active) await room.active;
    const directory=path.join(this.store.root,'originals',this.platform,webRid||'');
    if (!await hasRecordingSpace(directory) || !await hasRecordingSpace(this.store.root)) {
      throw new Error('原片磁盘或素材库的可用空间仍不足 2 GiB，或无法核实可用空间。录制保持停止。');
    }
    if(this.closed || !isCurrent() || this.entries.get(webRid)!==room || room?.startGeneration!==generation) throw new Error('录制操作已变化，请重新确认。');
    if (room?.pendingSourceClose)this.finishSource(room);
    if (clearRoom && room) {
      room.storageFullStopped=false;
      try {this.save();this.diskLatch.clear(this.platform,webRid);}
      catch(error){room.storageFullStopped=true;throw error;}
      room.error='';
    } else if (clearRoom) this.diskLatch.clear(this.platform,webRid);
    if (clearTarget) {this.diskLatch.clear(this.platform+'-user',target.uid);target.storageFullStopped=false;target.diskPermitReady=true;}
    if(room){room.blocked=false;room.retryAt=0;room.nextPoll=0;}
  }
  finishSource(room) {
    const close=room.pendingSourceClose;
    if (!close) return;
    this.store.transaction(()=>{
      if (close.source) {
        this.store.run('UPDATE sources SET closed=MAX(closed,?),error=? WHERE id=?',close.closed,close.error,close.source);
        this.store.run("UPDATE sessions SET status=?,error=? WHERE id=? AND deleted_at=''",close.status,close.error,close.session);
      } else {
        this.store.run("UPDATE sessions SET status='finishing' WHERE id=? AND deleted_at='' AND status IN ('recording','waiting')",close.session);
      }
    });
    room.pendingSourceClose=null;room.closeRetryAt=0;
  }
  async capture(room){
    const metadata=room.metadata,abort=new AbortController();room.abort=abort;room.openingRoomId=metadata.roomId;
    let input,flv,xml,file,xmlFile,initialXml,source,session,normalizer,radioCapture,spaceError,writingOriginal=false,registering=false;
    let completeBytes=0;
    let chatWriteBlocked=false;
    const reportChatFileError=(stage,error)=>{
      room.chatError='弹幕文件'+stage+'失败。';
      this.store.diagnostics?.record(this.label+'弹幕',`房间 ${room.webRid}：${room.chatError}${error.code?'（'+error.code+'）':''}`,{level:'警告'});
    };
    let lastData=this.now(),lastMedia=lastData,lastVideo=lastData,mediaValue=-1,videoValue=null,recordError,recoverable;
    let openedAt, stable=false, endedByInput=false;
    const watchdog=setInterval(()=>{
      if(abort.signal.aborted||!input||room.progress?.inFlightWriteSince!=null)return;
      const at=this.now();
      const reason=at-lastData>=this.idleMs?'直播连接长时间未收到数据。'
        :at-lastMedia>=this.mediaIdleMs||normalizer?.videoTime!==null&&normalizer?.videoTime!==undefined&&at-lastVideo>=this.mediaIdleMs?'直播仍收到数据，但有效画面时间未推进。':'';
      if(reason){this.store.diagnostics?.record(this.label+'录制恢复',`房间 ${room.webRid}：${reason} 保留已录内容并重连。`,{level:'警告'});abort.abort(new StreamChange(reason));}
    },this.watchdogMs);
    const signal=AbortSignal.any([this.shutdown.signal,abort.signal]);
    const directory=path.join(this.store.root,'originals',this.platform,room.webRid);
    const spaceGuard=new OriginalDiskSpaceGuard(directory,this.now);
    try{
      input=await openRecordingInput(metadata,this,signal,room.routePass,room.deferredRoutes);
      signal.throwIfAborted();
      if(!this.continuesBroadcast(room,metadata)){
        try{this.policy?.assertAllowed(this.platform,metadata.ownerId);}
        catch(error){room.error=error.message;return;}
        if(!this.wanted(room))return;
      }
      room.routePass=0;room.error='';
      normalizer=input.normalizer;openedAt=lastData=lastMedia=lastVideo=this.now();
      const wall=new Date(this.now()).toISOString();
      writingOriginal=true;
      await fs.mkdir(directory,{recursive:true});file=path.join(directory,wall.replace(/[^\d]/g,'')+'-'+randomUUID()+'.flv');
      await spaceGuard.check(completeBytes,13,signal); // Standard FLV header and first PreviousTagSize.
      signal.throwIfAborted();
      flv=await fs.open(file,'wx');
      writingOriginal=false;
      xmlFile=file.replace(/\.flv$/i,'.xml');
      initialXml=Buffer.from(`<?xml version="1.0" encoding="utf-8"?>\n<i><CaibaoRecordInfo platform="${this.platform}" roomid="${metadata.roomId}" web_rid="${room.webRid}" start_time="${wall}" title="${xmlText(metadata.title)}"/>\n`);
      try {
        xml=await openChatXml(xmlFile);
        await appendChatXml(xml,initialXml);
      } catch (error) {
        chatWriteBlocked=true;
        reportChatFileError('初始化',error);
      }
      signal.throwIfAborted();
      registering=true;
      ({session,source}=this.store.transaction(()=>{
        let current=room.session&&this.store.session(room.session);
        if(!current){
          current=this.store.createSession({room:0,title:metadata.title||metadata.name,created:wall});
          this.store.setting(this.platform+'-session:'+current.id,{platform:this.platform,webRid:room.webRid,roomId:metadata.roomId,hostName:metadata.name});
        }
        const start=Math.max(0,current.duration,(Date.parse(wall)-Date.parse(current.created))/1000);
        const next=this.store.addSource(current.id,file,start,wall);
        if (!xml) {
          // The recorder never owned a file at the derived XML path.
          next.xml='';
          this.store.run("UPDATE sources SET xml='' WHERE id=?",next.id);
        }
        this.store.run('INSERT INTO source_storage(source,eligible) VALUES(?,1)',next.id);
        this.store.setting('linkmic-owner:'+next.id,{id:metadata.ownerId||'',name:metadata.name,roomId:metadata.roomId});
        if(input.candidate.cameraLayout)this.store.setting('recording-camera:'+next.id,input.candidate.cameraLayout);
        this.store.run("UPDATE sessions SET status='recording',error='' WHERE id=?",current.id);
        return {session:current,source:next};
      }));
      registering=false;
      room.session=session.id;
      room.actualRoom=metadata.roomId;
      if(this.platform==='douyin')radioCapture=this.store.linkmic?.watchRadio?.(source,metadata,{now:this.now,signal,syntheticRadioVideo:input.syntheticRadioVideo===true});
      room.sourceId=source.id;
      await observeWrittenRecordingFiles(this.store,source,[flv,xml]);
      room.recording=true;this.followCaptured?.(room);this.store.diagnostics?.record(this.label+'录制',`房间 ${room.webRid}：开始写入录像；素材 ${source.id}`);
      try {
        room.recordingAnchorKey ??= this.anchorKeyForRecording?.(room, metadata);
        if (room.recordingAnchorKey) this.onRecordingOpened?.(session, room.recordingAnchorKey);
      } catch (error) {
        this.store.diagnostics?.record('自动投稿', error, {level:'警告'});
      }
      room.progress={observedAt:this.now(),bytes:0,mediaMs:0,writeLatencyMs:0,inFlightWriteSince:null};
      const startChat = async () => {
        const chatCredentials=this.resolver.cookie?await this.resolver.cookie(signal):room.metadata||metadata;
        if(signal.aborted||room.sourceId!==source.id)return;
        this.chat.start(source.id,{roomId:metadata.roomId,userUniqueId:chatCredentials.userUniqueId,cookie:chatCredentials.cookie,sourceStart:Date.parse(wall)},
        {write:async batch=>{
          if(chatWriteBlocked)throw new Error('弹幕文件暂时无法写入。');
          try{await appendChatXml(xml,chatXml(batch,this.platform));}
          catch(error){if(error.code==='CHAT_XML_ROLLBACK_FAILED')chatWriteBlocked=true;throw error;}
        },status:(status,detail)=>{
          if(['connected','first-frame','first-comment','first-gift','first-write'].includes(status))room.chatError='';
          else if(status==='write-failed')room.chatError='弹幕保存失败。';
          else if(status==='retry')room.chatError='弹幕连接重试中。';
          const event=this.chatStatusMessage(room.webRid,status,detail);if(event)this.store.diagnostics?.record(this.label+'弹幕',event.message,{level:event.level});
        }});
      };
      if (!chatWriteBlocked) void startChat().catch(()=>{
        if(signal.aborted||room.sourceId!==source.id)return;
        room.chatError='弹幕暂时无法连接。';this.store.diagnostics?.record(this.label+'弹幕',`房间 ${room.webRid}：弹幕采集未能启动。`,{level:'警告'});
      });
      for await(const frames of input.frames){
        if(signal.aborted)break;
        const started=this.now();let written=0;
        room.progress.inFlightWriteSince=started;
        writingOriginal=true;
        for(const bytes of frames){
          if(spaceGuard.due(completeBytes,bytes.length))await spaceGuard.check(completeBytes,bytes.length,signal);
          await writeAll(flv,bytes);written+=bytes.length;completeBytes+=bytes.length;
        }
        writingOriginal=false;
        room.progress.bytes+=written;room.progress.mediaMs=normalizer.duration*1000;
        radioCapture?.advance(source.start+normalizer.duration);
        lastData=this.now();room.progress.writeLatencyMs=Math.max(0,lastData-started);room.progress.inFlightWriteSince=null;room.progress.observedAt=lastData;
        if(room.progress.mediaMs>mediaValue){mediaValue=room.progress.mediaMs;lastMedia=this.now();}
        if(normalizer.videoTime!==null&&(videoValue===null||normalizer.videoTime>videoValue)){
          const advanced=videoValue!==null;videoValue=normalizer.videoTime;lastVideo=this.now();
          if(advanced&&room.recoveryReason){room.recoveryReason='';room.error='';this.store.diagnostics?.record(this.label+'录制恢复',`房间 ${room.webRid}：已重新收到有效画面，继续录制。`);}
        }
        if(!stable&&this.now()-openedAt>=30000&&this.now()-lastVideo<this.mediaIdleMs&&normalizer.videoTime>=20000){
          stable=true;room.recoveryFailures=0;room.deferredRoutes?.clear();
        }
      }
      endedByInput=!signal.aborted;
      if(signal.aborted&&signal.reason?.code==='DOUYIN_STREAM_CHANGE')throw signal.reason;
    }catch(error){
      recoverable=signal.aborted?(signal.reason?.code==='DOUYIN_STREAM_CHANGE'?signal.reason:null):error.code==='DOUYIN_STREAM_CHANGE'?error:null;
      if(!this.closed&&(!room.abort?.signal.aborted||room.abort.signal.reason?.message==='直播连接超时。'))this.store.diagnostics?.record(this.label+'录制连接',error,{level:'警告'});
      if(writingOriginal && (isOriginalDiskFull(error) || error.code==='RECORDING_LOW_SPACE')){
        spaceError=error;this.stopForFullDisk(room);
        // Each buffer is one complete FLV header or tag. Drop only a short write
        // acknowledged by this writer on its exclusive-create file handle.
        if(flv && error.partialWriteBytes>0) {
          try {
            const stat=await flv.stat();
            if(stat.nlink===1 && stat.size===completeBytes+error.partialWriteBytes) await flv.truncate(completeBytes);
          } catch(trimError){this.store.diagnostics?.record(this.label+'原片尾包保留',trimError,{level:'警告'});}
        }
      }
      else if(registering && isRecordingSpaceError(error)){
        spaceError=error;this.stopForFullDisk(room);room.error=databaseDiskStopMessage;
        if(room.session)room.pendingSourceClose={session:room.session};
      }
      else if(error.code==='RECORDING_INPUT_UNAVAILABLE'){room.routePass=(room.routePass||0)+1;room.error=error.message;}
      else if(!recoverable&&!signal.aborted&&input){recordError=error;room.blocked=true;room.error=error.message;}
      else if(!this.closed&&!abort.signal.aborted)room.error='直播连接中断，正在重试。';
    }finally{
      clearInterval(watchdog);if(!signal.aborted)abort.abort();
      if(radioCapture)this.store.linkmic.finishRadio(source.id);
      try {await input?.close();} catch(error){this.store.diagnostics?.record(this.label+'关闭直播连接',error,{level:'警告'});}
      if(source){
        try { await this.chat.stop(source.id); }
        catch { this.store.diagnostics?.record(this.label+'弹幕',`房间 ${room.webRid}：弹幕收尾失败。`,{level:'警告'}); }
        if (xml) {
          try {
            if (!chatWriteBlocked) await appendChatXml(xml,'</i>\n');
            await xml.sync();
          } catch (error) {reportChatFileError('收尾',error);}
        }
        try {await flv.sync();}
        catch(error){
          if(isOriginalDiskFull(error)){spaceError=error;this.stopForFullDisk(room);}
          else {recordError??=error;room.blocked=true;room.error='录像保存失败，请检查磁盘。';}
        }
        try {if((await flv.stat()).size<13)recordError??=new Error('本次录制未收到完整画面。');}
        catch(error){recordError??=error;room.blocked=true;room.error='录像保存失败，请检查磁盘。';}
        try { await sealWrittenRecordingFiles(this.store,source,[flv,xml]); }
        catch (error) { this.store.diagnostics?.record('素材文件登记',error,{level:'警告'}); }
      } else if (flv) {
        // No recorder writes begin until database registration is committed.
        // A path may already have been replaced, even though our handle is still open.
        for(const [name,handle,initial] of [[file,flv],[xmlFile,xml,initialXml]]){
          try {await removeUnregisteredFile(this.store.root,name,handle,initial);}
          catch(error){this.store.diagnostics?.record(this.label+'未开始录制的文件',error,{level:'警告'});}
        }
      }
      const [,videoClose]=await Promise.allSettled([xml?.close(),flv?.close()]);
      if(videoClose.status==='rejected') {
        if(isOriginalDiskFull(videoClose.reason)){spaceError=videoClose.reason;this.stopForFullDisk(room);}
        else {recordError??=videoClose.reason;room.blocked=true;room.error='录像保存失败，请检查磁盘。';}
      }
      if(spaceError){room.session=null;room.actualRoom=null;room.recordingAnchorKey=null;}
      if(source){
        this.store.diagnostics?.record(this.label+'录制',`房间 ${room.webRid}：结束当前文件；${recordError?'文件错误：'+recordError.message:spaceError?diskStopMessage:!room.enabled?'用户停止':this.closed?'应用退出':'直播结束或连接中断，将按监控设置继续'}`,{level:recordError?'错误':spaceError?'警告':'信息'});
        // An unsupported/empty/failed source has no index work left to wait for.
        // Preserve its originals and expose the error; it remains deletable.
        const continueSession=!recordError && !spaceError && this.wanted(room) && !this.closed;
        room.pendingSourceClose={source:source.id,session:session.id,closed:recordError?2:1,error:recordError?.message||'',status:continueSession?'waiting':'finishing'};
        this.finishSource(room);
      }
      if(source&&!recordError&&!spaceError&&!stable&&(recoverable||endedByInput)&&!this.closed&&room.streaming&&this.wanted(room)){
        // A valid first frame followed by a short EOF or stall is not a healthy
        // recording. Prefer other current routes next time, but retain this one
        // as a fallback. Repeated failures move to the back of that group.
        room.deferredRoutes??=new Set();
        deferRecordingRoute(room.deferredRoutes,input.key);
      }
      room.retryAt=this.now()+3000;
      if((recoverable||endedByInput)&&!recordError&&!spaceError&&!this.closed&&room.streaming&&this.wanted(room)){
        // A clean EOF can also be a CDN disconnect. Recheck the room before
        // opening a new source, without waiting for the normal 15 s live poll.
        const delay=recoverable?Math.min(30000,1000*2**Math.min(room.recoveryFailures++,5)):3000;
        room.retryAt=this.now()+delay;
        if(recoverable){
          room.recoveryReason=`直播流切换或停滞，正在恢复录制（${delay/1000} 秒后重试）`;
          this.store.diagnostics?.record(this.label+'录制恢复',`房间 ${room.webRid}：${recoverable.message} ${delay/1000} 秒后重新查询直播地址。`,{level:'警告'});
        }
        clearTimeout(room.recoveryTimer);
        const scheduleRetry=wait=>{
          const timer=setTimeout(async()=>{
            // A concurrent scan may already have taken its snapshot of due rooms.
            if(this.polling)await this.polling.catch(()=>{});
            if(room.recoveryTimer!==timer)return;
            room.recoveryTimer=null;
            if(this.closed||this.paused||room.active||this.entries.get(room.webRid)!==room||!this.wanted(room))return;
            // The timer clock can fire before the wall-clock retry deadline.
            // Keep the remaining delay without consuming another backoff step.
            const remaining=room.retryAt-this.now();
            if(remaining>0)return scheduleRetry(Math.min(30000,Math.ceil(remaining)));
            room.nextPoll=0;void this.poll().catch(error=>this.reportPollError(error));
          },wait);
          room.recoveryTimer=timer;timer.unref?.();
        };
        scheduleRetry(delay);
      }
    }
  }
  async startRoom(key,{manual=true}={}){this.assertOpen();const room=this.room(key);this.policy?.assertAllowed(this.platform,room.metadata?.ownerId,{requireIdentity:false});if(manual)await this.clearDiskStop(room.webRid);room.followOnly=false;room.enabled=true;room.blocked=false;if(!room.storageFullStopped)room.error='';room.recoveryFailures=0;room.recoveryReason='';clearTimeout(room.recoveryTimer);room.recoveryTimer=null;room.retryAt=0;room.nextPoll=0;this.save();await this.poll();this.maybeRecord(room);}
  async setAuto(key,enabled){this.assertOpen();const room=this.room(key);if(enabled)this.policy?.assertAllowed(this.platform,room.metadata?.ownerId,{requireIdentity:false});room.followOnly=false;room.autoRecord=!!enabled;if(enabled){room.enabled=true;room.blocked=false;room.retryAt=0;room.nextPoll=0;}else if(!room.active||room.storageFullStopped){room.startGeneration++;room.enabled=false;if(!this.wanted(room))await this.finish(room);}this.save();await this.poll();}
  async finish(room){
    room.routePass=0;
    clearTimeout(room.recoveryTimer);room.recoveryTimer=null;room.recoveryFailures=0;
    room.abort?.abort();await room.active;
    room.recoveryReason='';
    room.deferredRoutes?.clear();
    this.finishSource(room);
    if(room.session){this.store.run("UPDATE sessions SET status='finishing' WHERE id=? AND status IN ('recording','waiting')",room.session);room.session=null;room.actualRoom=null;}
    room.recordingAnchorKey = null;
    if(!room.autoRecord)room.enabled=false;
  }
  async stopRoom(key){this.assertOpen();const room=this.room(key);room.startGeneration++;room.enabled=false;this.save();if(!this.wanted(room))await this.finish(room);}
  async removeRoom(key,confirmed){if(confirmed!==true)throw new Error('请先确认是否移除这个监控房间。');await this.stopRoom(key);this.entries.delete(this.room(key).webRid);this.save();}
  async stopForExit(){this.stoppingForExit=true;this.paused=true;clearTimeout(this.timer);this.timer=null;await Promise.all([...this.entries.values()].map(room=>this.finish(room)));}
  async pauseIdle(){
    const busy=()=>[...this.entries.values()].some(room=>room.active||room.recording);
    if(busy())return false;
    this.paused=true;clearTimeout(this.timer);this.timer=null;
    try {
      await this.polling;
      if(!busy())return true;
    } catch(error) {
      this.resume();throw error;
    }
    this.resume();return false;
  }
  resume(){if(this.closed||this.stoppingForExit)return;this.paused=false;this.schedule();}
  close(){return this.closing??=(async()=>{this.closed=true;this.paused=true;clearTimeout(this.timer);this.shutdown.abort();await this.polling;await Promise.all([...this.entries.values()].map(room=>this.finish(room)));await this.chat.close();})();}
}

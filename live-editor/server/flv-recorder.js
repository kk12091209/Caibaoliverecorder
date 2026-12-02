import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DouyinStreamChange as StreamChange} from './douyin-flv.js';
import {deferRecordingRoute, openRecordingInput} from './recording-input.js';
import {chatRate} from './chat-rules.js';
import {observeWrittenRecordingFiles,sealWrittenRecordingFiles} from './recording-file-receipts.js';
import {hasRecordingSpace, isRecordingSpaceError} from './recording-disk-space.js';

const spaceWaitMessage='录制空间或写入配额不足，恢复可写且可用空间达到 2 GiB 后会自动续录。';

export const xmlText=value=>String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
export async function writeAll(file, bytes, position = null) {
  bytes = Buffer.from(bytes);
  let written = 0;
  while (written < bytes.length) {
    const result = await file.write(bytes, written, bytes.length - written, position === null ? null : position + written);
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
    this.credentialVersion=0;
    const savedRooms=store.setting(this.platform+'-rooms');
    this.savedRoomsJson = JSON.stringify(savedRooms ?? []);
    for(const saved of Array.isArray(savedRooms)?savedRooms:[])if(saved&&typeof saved.webRid==='string'&&/^\d{1,20}$/.test(saved.webRid)&&this.entries.size<64)this.entries.set(saved.webRid,this.entry(saved));
  }
  entry(saved){return {webRid:saved.webRid,name:String(saved.name||this.label+'直播间').slice(0,100),title:String(saved.title||'').slice(0,300),autoRecord:saved.autoRecord!==false,enabled:saved.enabled!==false,followers:new Map(),streaming:false,recording:false,error:'',chatError:'',nextPoll:0,retryAt:0,recoveryFailures:0,recoveryReason:'',diskWait:saved.diskWait===true,diskCheckAt:0,diskDelay:0};}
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
  get rooms(){return [...this.entries.values()].map(room=>({platform:this.platform,roomId:this.platform+':'+room.webRid,webRid:room.webRid,name:room.name,title:room.title,followOnly:room.followOnly===true,streaming:room.streaming,recording:room.recording,recordingEnabled:this.wanted(room),followUsers:room.followers.size,autoRecord:room.autoRecord,autoRecordForThisSession:this.wanted(room),error:room.error,chatError:this.chat.snapshot?.(room.sourceId)?.error||room.chatError,chatStatus:room.sourceId?(this.chat.snapshot?.(room.sourceId)??null):null,recordingHealth:room.recoveryReason?{state:'recovering',message:room.recoveryReason}:null,recordingProgress:room.progress?{...room.progress}:null,policyPending:!!this.policyPending(room)}));}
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

  save() {
    const rooms = [...this.entries.values()].filter(room => !room.followOnly)
      .map(({webRid,name,title,autoRecord,enabled,diskWait}) => ({webRid,name,title,autoRecord,enabled,...(diskWait && {diskWait:true})}));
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
    this.assertOpen();if(!isCurrent())throw Error('跟随任务已变化。');room.metadata=metadata;room.name=metadata.name;room.title=metadata.title;room.streaming=metadata.streaming;room.followers.set(uid,metadata.roomId);room.nextPoll=this.now()+15000;this.maybeRecord(room);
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
  async add(descriptor,autoRecord=true){
    this.assertOpen();const existing=this.entries.get(descriptor.webRid);if(existing){this.policy?.assertAllowed(this.platform,descriptor.metadata?.ownerId??existing.metadata?.ownerId);if(existing.followOnly){existing.followOnly=false;existing.autoRecord=autoRecord;existing.enabled=autoRecord;this.save();this.maybeRecord(existing);}return this.rooms.find(room=>room.webRid===descriptor.webRid);}
    if(this.entries.size>=64)throw new Error(this.label+'监控房间已达上限。');
    const metadata=descriptor.metadata||await this.resolver.room(descriptor.webRid,{signal:AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(15000)])});this.assertOpen();
    this.validateMetadata?.({webRid:descriptor.webRid},metadata);
    this.policy?.assertAllowed(this.platform,metadata.ownerId);
    // Another concurrent request may have added this same room.
    if(!this.entries.has(descriptor.webRid)){if(this.entries.size>=64)throw new Error(this.label+'监控房间已达上限。');const room=this.entry({...metadata,autoRecord,enabled:autoRecord});room.metadata=metadata;room.streaming=metadata.streaming;room.nextPoll=this.now()+15000;this.entries.set(room.webRid,room);this.save();this.maybeRecord(room);}
    return this.rooms.find(room=>room.webRid===descriptor.webRid);
  }
  poll(force=false){
    if(this.closed||this.paused||!this.started)return Promise.resolve();if(this.polling)return this.polling;
    this.polling=(async()=>{
      const rooms=[...this.entries.values()].filter(room=>force||this.now()>=room.nextPoll);let cursor=0;
      const scan=async()=>{while(cursor<rooms.length&&!this.closed&&!this.paused){const room=rooms[cursor++];
        try{
          const version=this.credentialVersion;
          const metadata=await this.resolver.room(room.webRid,{signal:AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(15000)])});
          if(this.closed||!this.entries.has(room.webRid)||version!==this.credentialVersion)continue;
          this.validateMetadata?.(room,metadata);
          room.metadata=metadata;room.name=metadata.name;room.title=metadata.title;room.streaming=metadata.streaming;if(!room.blocked)room.error='';
          if(room.sourceId)this.chat.update?.(room.sourceId,{cookie:metadata.cookie,userUniqueId:metadata.userUniqueId},{reauthenticate:room.credentialsPending===true});
          room.credentialsPending=false;
          room.nextPoll=this.now()+(metadata.streaming?15000:30000);
          const capturingRoom = room.actualRoom || room.openingRoomId;
          if(!metadata.streaming||capturingRoom&&capturingRoom!==metadata.roomId){await this.finish(room);}
          if(this.policy?.blocked(this.platform,metadata.ownerId)){
            if(!this.policyPending(room)&&!room.followOnly&&await this.policy.removeIfBlocked(this.platform,metadata.ownerId,room.name,
              ()=>this.removeRoom(room.webRid,true)))continue;
          }else await this.onRoomMetadata?.(room,metadata);
          if(this.closed||version!==this.credentialVersion)continue;
          this.maybeRecord(room);
        }catch(error){if(!this.closed){this.store.diagnostics?.record(this.label+`开播检查 ${room.webRid}`,error,{level:'警告'});room.error=this.label+'连接失败，正在重试。';room.nextPoll=this.now()+15000;}}
      }};
      await Promise.all([scan(),scan()]);if(!this.closed)this.save();
    })().finally(()=>{this.polling=null;});return this.polling;
  }
  maybeRecord(room){
    if(this.closed||this.paused||!this.started||room.active||room.blocked||!this.wanted(room)||!room.streaming||this.now()<room.retryAt||this.now()<room.diskCheckAt)return;
    if(!this.continuesBroadcast(room)){
      try{this.policy?.assertAllowed(this.platform,room.metadata?.ownerId);}
      catch(error){room.error=error.message;return;}
    }
    if(!room.metadata?.stream&&!room.metadata?.streams?.length){this.store.diagnostics?.record(this.label+'录制',`房间 ${room.webRid}：未提供可录制的画质或线路，继续监控`,{level:'警告'});room.error='已开播，平台暂未提供可录制的线路。';return;}
    room.active=this.capture(room).catch(error=>{
      this.store.diagnostics?.record(this.label+'录制',error,{level:'错误'});
      if(isRecordingSpaceError(error) && !room.blocked) {
        if (room.diskCheckAt<=this.now()) this.waitForDisk(room);
      }
      else {if(!this.closed)room.error='录像写入失败，请检查磁盘后重试。';room.blocked=true;}
    }).finally(()=>{room.active=null;room.recording=false;room.abort=null;room.openingRoomId=null;room.sourceId=null;room.progress=null;room.nextPoll=0;});
  }
  setDiskWait(room,waiting) {
    if (room.diskWait===waiting) return;
    room.diskWait=waiting;
    // If the database volume is also full, the poller retries this save.
    try {this.save();} catch (error) {if (!isRecordingSpaceError(error)) throw error;}
  }
  waitForDisk(room) {
    if (!room.diskWait) this.store.diagnostics?.record(this.label+'录制恢复',`房间 ${room.webRid}：${spaceWaitMessage}`,{level:'警告'});
    this.setDiskWait(room,true);
    room.diskDelay=Math.min(300000,room.diskDelay?room.diskDelay*2:30000);
    room.diskCheckAt=this.now()+room.diskDelay;
    room.recoveryReason=spaceWaitMessage;
  }
  endDiskWait(room) {
    if (!room.diskWait) return;
    this.setDiskWait(room,false);
    room.diskCheckAt=0;room.diskDelay=0;room.recoveryReason='';
    if (!room.blocked) this.store.diagnostics?.record(this.label+'录制恢复',`房间 ${room.webRid}：磁盘空间已恢复，原片已继续写入。`);
  }
  finishSource(room) {
    const close=room.pendingSourceClose;
    if (!close) return;
    this.store.transaction(()=>{
      this.store.run('UPDATE sources SET closed=MAX(closed,?),error=? WHERE id=?',close.closed,close.error,close.source);
      this.store.run("UPDATE sessions SET status=?,error=? WHERE id=? AND deleted_at=''",close.status,close.error,close.session);
    });
    room.pendingSourceClose=null;
  }
  async capture(room){
    const metadata=room.metadata,abort=new AbortController();room.abort=abort;room.openingRoomId=metadata.roomId;
    let input,flv,xml,source,session,normalizer,spaceError;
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
    try{
      if (room.diskWait) {
        // Original files and the SQLite/chunk store may live on separate volumes.
        const ready=await hasRecordingSpace(directory) && await hasRecordingSpace(this.store.root);
        signal.throwIfAborted();
        if (!ready) {this.waitForDisk(room);return;}
        this.finishSource(room); // The previous SQLite transaction may have encountered the same full volume.
        room.recoveryReason='';
      }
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
      await fs.mkdir(directory,{recursive:true});const file=path.join(directory,wall.replace(/[^\d]/g,'')+'-'+randomUUID()+'.flv');
      flv=await fs.open(file,'wx');
      session=room.session&&this.store.session(room.session);
      if(!session){session=this.store.createSession({room:0,title:metadata.title||metadata.name,created:wall});room.session=session.id;this.store.setting(this.platform+'-session:'+session.id,{platform:this.platform,webRid:room.webRid,roomId:metadata.roomId,hostName:metadata.name});}
      room.actualRoom=metadata.roomId;
      const start=Math.max(0,session.duration,(Date.parse(wall)-Date.parse(session.created))/1000);
      try {
        xml=await openChatXml(file.replace(/\.flv$/i,'.xml'));
        await appendChatXml(xml,`<?xml version="1.0" encoding="utf-8"?>\n<i><CaibaoRecordInfo platform="${this.platform}" roomid="${metadata.roomId}" web_rid="${room.webRid}" start_time="${wall}" title="${xmlText(metadata.title)}"/>\n`);
      } catch (error) {
        chatWriteBlocked=true;
        reportChatFileError('初始化',error);
      }
      source=this.store.addSource(session.id,file,start,wall);
      if (!xml) {
        // The recorder never owned a file at the derived XML path.
        source.xml='';
        this.store.run("UPDATE sources SET xml='' WHERE id=?",source.id);
      }
      this.store.run('INSERT INTO source_storage(source,eligible) VALUES(?,1)',source.id);
      this.store.setting('linkmic-owner:'+source.id,{id:metadata.ownerId||'',name:metadata.name,roomId:metadata.roomId});
      if(input.candidate.cameraLayout)this.store.setting('recording-camera:'+source.id,input.candidate.cameraLayout);
      room.sourceId=source.id;
      await observeWrittenRecordingFiles(this.store,source,[flv,xml]);
      this.store.run("UPDATE sessions SET status='recording',error='' WHERE id=?",session.id);room.recording=true;this.followCaptured?.(room);this.store.diagnostics?.record(this.label+'录制',`房间 ${room.webRid}：开始写入录像；素材 ${source.id}`);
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
        for(const bytes of frames){await writeAll(flv,bytes);written+=bytes.length;}
        room.progress.bytes+=written;room.progress.mediaMs=normalizer.duration*1000;
        lastData=this.now();room.progress.writeLatencyMs=Math.max(0,lastData-started);room.progress.inFlightWriteSince=null;room.progress.observedAt=lastData;
        if(room.progress.mediaMs>mediaValue){mediaValue=room.progress.mediaMs;lastMedia=this.now();}
        if(normalizer.videoTime!==null&&(videoValue===null||normalizer.videoTime>videoValue)){
          const advanced=videoValue!==null;videoValue=normalizer.videoTime;lastVideo=this.now();
          if(advanced&&room.recoveryReason){room.recoveryReason='';room.error='';this.store.diagnostics?.record(this.label+'录制恢复',`房间 ${room.webRid}：已重新收到有效画面，继续录制。`);}
        }
        if(!stable&&this.now()-openedAt>=30000&&this.now()-lastVideo<this.mediaIdleMs&&normalizer.videoTime>=20000){
          stable=true;room.recoveryFailures=0;room.deferredRoutes?.clear();
          this.endDiskWait(room);
        }
      }
      endedByInput=!signal.aborted;
      if(signal.aborted&&signal.reason?.code==='DOUYIN_STREAM_CHANGE')throw signal.reason;
    }catch(error){
      recoverable=signal.aborted?(signal.reason?.code==='DOUYIN_STREAM_CHANGE'?signal.reason:null):error.code==='DOUYIN_STREAM_CHANGE'?error:null;
      if(!this.closed&&(!room.abort?.signal.aborted||room.abort.signal.reason?.message==='直播连接超时。'))this.store.diagnostics?.record(this.label+'录制连接',error,{level:'警告'});
      if(error.code==='RECORDING_INPUT_UNAVAILABLE'){room.routePass=(room.routePass||0)+1;room.error=error.message;}
      else if(!signal.aborted && isRecordingSpaceError(error))spaceError=error;
      else if(!recoverable&&!signal.aborted&&input){recordError=error;room.blocked=true;room.error=error.message;}
      else if(!this.closed&&!abort.signal.aborted)room.error='直播连接中断，正在重试。';
    }finally{
      clearInterval(watchdog);if(!signal.aborted)abort.abort();
      await input?.close();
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
          if(isRecordingSpaceError(error))spaceError=error;
          else {recordError??=error;room.blocked=true;room.error='录像保存失败，请检查磁盘。';}
        }
        try {if((await flv.stat()).size<13)recordError??=new Error('本次录制未收到完整画面。');}
        catch(error){recordError??=error;room.blocked=true;room.error='录像保存失败，请检查磁盘。';}
        try { await sealWrittenRecordingFiles(this.store,source,[flv,xml]); }
        catch (error) { this.store.diagnostics?.record('素材文件登记',error,{level:'警告'}); }
      }
      await Promise.allSettled([xml?.close(),flv?.close()]);
      if (spaceError && !room.blocked) this.waitForDisk(room);
      else if (room.blocked || source && !recordError) this.endDiskWait(room);
      if(source){
        this.store.diagnostics?.record(this.label+'录制',`房间 ${room.webRid}：结束当前文件；${recordError?'文件错误：'+recordError.message:spaceError?spaceWaitMessage:!room.enabled?'用户停止':this.closed?'应用退出':'直播结束或连接中断，将按监控设置继续'}`,{level:recordError?'错误':spaceError?'警告':'信息'});
        // An unsupported/empty/failed source has no index work left to wait for.
        // Preserve its originals and expose the error; it remains deletable.
        const continueSession=(!recordError || spaceError && !room.blocked) && this.wanted(room) && !this.closed;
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
      if(recoverable&&!recordError&&!spaceError&&!this.closed&&this.wanted(room)){
        const delay=Math.min(30000,1000*2**Math.min(room.recoveryFailures++,5));
        room.retryAt=this.now()+delay;room.nextPoll=room.retryAt;room.recoveryReason=`直播流切换或停滞，正在恢复录制（${delay/1000} 秒后重试）`;
        this.store.diagnostics?.record(this.label+'录制恢复',`房间 ${room.webRid}：${recoverable.message} ${delay/1000} 秒后重新查询直播地址。`,{level:'警告'});
        clearTimeout(room.recoveryTimer);room.recoveryTimer=setTimeout(()=>{
          room.recoveryTimer=null;
          if(!this.closed&&!this.paused&&this.entries.get(room.webRid)===room&&this.wanted(room)){room.nextPoll=0;void this.poll().catch(error=>this.reportPollError(error));}
        },delay);room.recoveryTimer.unref?.();
      }
    }
  }
  async startRoom(key){this.assertOpen();const room=this.room(key);this.policy?.assertAllowed(this.platform,room.metadata?.ownerId,{requireIdentity:false});room.followOnly=false;room.enabled=true;room.blocked=false;room.error='';room.recoveryFailures=0;room.recoveryReason='';clearTimeout(room.recoveryTimer);room.recoveryTimer=null;room.diskCheckAt=0;room.retryAt=0;room.nextPoll=0;this.save();await this.poll();this.maybeRecord(room);}
  async setAuto(key,enabled){this.assertOpen();const room=this.room(key);if(enabled)this.policy?.assertAllowed(this.platform,room.metadata?.ownerId,{requireIdentity:false});room.followOnly=false;room.autoRecord=!!enabled;if(enabled){room.enabled=true;room.blocked=false;room.diskCheckAt=0;room.retryAt=0;room.nextPoll=0;}else if(!room.active||room.diskWait&&!room.recording){room.enabled=false;if(!this.wanted(room))await this.finish(room);}this.save();await this.poll();}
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
  async stopRoom(key){this.assertOpen();const room=this.room(key);room.enabled=false;this.save();if(!this.wanted(room))await this.finish(room);}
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

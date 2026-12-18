import { spawn } from 'node:child_process';
import {observeCoreRecordingFiles} from './recording-file-receipts.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { availableLocalPort, findOwnedCore, stopOwnedCore } from './local-endpoint.js';
import { alive } from './service-runtime.js';
import {BilibiliRooms,roomEnabled,defaultCoreConfig} from './bilibili-rooms.js';
import {BilibiliStandby} from './bilibili-standby.js';
import {scanRecordings} from './recording-scan.js';
import {RecordingRecovery} from './recording-recovery.js';
import {hasRecordingSpace} from './recording-disk-space.js';
import {inside} from './storage-files.js';

const confirmedOwner=room=>room?.recordingPolicyOwnerId??room?.uid;

export const CHAT_ONLY_CONFIG={
  optionalRecordDanmaku:{hasValue:true,value:true},
  optionalRecordDanmakuSuperChat:{hasValue:true,value:true},
  optionalRecordDanmakuGift:{hasValue:true,value:true},
  optionalRecordDanmakuGuard:{hasValue:true,value:true}
};

export class Recorder {
  constructor(store,{executable,port=17861,editorPort=17860,lifecycle={},credentials,policy}={}) {
    this.store=store;this.executable=executable;this.port=port;this.editorPort=editorPort;
    this.credentials=credentials;this.credentialStatus={applied:false,error:''};
    this.policy=policy;
    this.roomState=new BilibiliRooms(store);
    this.directory=path.join(store.root,'originals');this.rooms=this.roomState.snapshot();this.online=false;this.error='';this.log='';
    this.secret=store.setting('recorder-secret')||randomBytes(24).toString('hex');store.setting('recorder-secret',this.secret);
    this.webhookSecret=store.setting('webhook-secret')||randomBytes(24).toString('hex');store.setting('webhook-secret',this.webhookSecret);
    store.diagnostics?.protectSecret(this.secret);store.diagnostics?.protectSecret(this.webhookSecret);
    this.openings=new Map();this.lastFullScan=0;this.lastScan=0;
    this.pollBusy=false;this.process=null;this.childRunning=false;this.closed=false;this.monitoring=false;this.starting=null;
    this.failures=0;this.retryAt=0;this.shutdown=new AbortController();
    this.lifecycle={fetch,spawn,now:Date.now,isAlive:alive,availablePort:availableLocalPort,findOwned:findOwnedCore,stopProcess:stopOwnedCore,hasRecordingSpace,healthMs:2000,retryMs:1000,maxRetryMs:30000,startupMs:30000,startupPollMs:250,requestMs:10000,...lifecycle};
    this.standby=new BilibiliStandby({
      now:()=>performance.now(),
      eligible:room=>room.autoRecord===true&&this.roomState.get(room.roomId)?.enabled===true
        && !room.storageFullStopped && !room.policyPending
        && !this.policy?.blocked('bilibili',confirmedOwner(room)),
      probe:async id=>{
        const room=this.roomState.get(id);
        if(this.quitting||this.closed||!this.online||!room?.enabled||this.roomState.pendingStarts.has(room))return false;
        const result=await this.api(`room/${id}/probe-auto-recording`,{});
        return result?.checked===true;
      },
    });
    this.recovery=new RecordingRecovery({now:lifecycle.progressNow,report:(id,message,level='信息')=>store.diagnostics?.record('B站录制恢复',`房间 ${id}：${message}`,{level,important:true})});
    this.automaticPort=port===0;this.ownedEndpoint=null;this.quitting=false;
    if(this.automaticPort){const saved=store.setting('recorder-endpoint');if(saved?.directory===this.directory&&saved.executable===executable&&Number.isInteger(saved.pid)&&saved.pid>0&&saved.port>0&&saved.port<65536){this.ownedEndpoint=saved;this.port=saved.port;}}
    this.storageEligibilitySince=Date.now();
  }
  assertOpen(){if(this.closed){const error=new Error('录制监控已关闭。');error.code='RECORDER_CLOSED';throw error;}}
  async api(route,body,method=body===undefined?'GET':'POST') {
    this.assertOpen();let response;
    try{response=await this.lifecycle.fetch(`http://127.0.0.1:${this.port}/api/${route}`,{method,headers:{'Content-Type':'application/json',Authorization:`Basic ${Buffer.from('editor:'+this.secret).toString('base64')}`},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(this.lifecycle.requestMs)])});}
    catch(cause){
      this.assertOpen();const error=new Error(cause.name==='TimeoutError'?'录制核心连接超时，正在尝试恢复。':'录制核心暂时无法连接，正在尝试恢复。',{cause});
      error.connectionRefused=cause.code==='ECONNREFUSED'||cause.cause?.code==='ECONNREFUSED';throw error;
    }
    this.assertOpen();
    if(!response.ok){const error=new Error(response.status===401||response.status===403?'录制核心鉴权失败，正在自动重连。':`录制核心请求失败：${response.status}`);error.coreStatus=response.status;throw error;}
    const text=await response.text();this.assertOpen();return text?JSON.parse(text):null;
  }
  start() {
    if(this.closed||this.quitting)return Promise.resolve(false);
    this.monitoring=true;this.schedule();return this.ensureReady();
  }
  get lowPowerWaiting(){
    return this.standby.watching&&this.online&&!this.rooms.some(room=>room.recording||room.streaming&&room.recordingEnabled!==false);
  }
  schedule(){
    if(this.closed||this.quitting||!this.monitoring||this.timer)return;
    const interval=this.lowPowerWaiting?Math.max(this.lifecycle.healthMs,5000):this.lifecycle.healthMs;
    this.timer=setTimeout(async()=>{this.timer=null;try{await this.poll();}catch(error){this.failed(error);}finally{this.schedule();}},interval);
  }
  failed(error){
    // A health request can finish after an intentional stop has begun.
    if(this.closed||this.quitting)return;
    this.store.diagnostics?.record('B站录制核心',error,{level:'警告'});this.online=false;this.error=error.message;this.failures=Math.min(this.failures+1,16);
    this.retryAt=this.lifecycle.now()+Math.min(this.lifecycle.maxRetryMs,this.lifecycle.retryMs*2**(this.failures-1));
  }
  ensureReady(){
    if(this.closed||this.quitting)return Promise.resolve(false);
    if(this.starting)return this.starting;
    if(this.lifecycle.now()<this.retryAt)return Promise.resolve(false);
    this.starting=this.connect().then(()=>{
      if(this.closed)return false;
      this.store.diagnostics?.record('B站录制核心','已连接；监控恢复，沿用保存的录制开关');this.online=true;this.lastFullScan=0;this.lastScan=0;this.error='';this.failures=0;this.retryAt=0;return true;
    }).catch(error=>{this.failed(error);return false;}).finally(()=>{this.starting=null;});
    return this.starting;
  }
  async pause(ms){
    if(this.closed)return;
    await new Promise(resolve=>{
      const done=()=>{clearTimeout(timer);this.shutdown.signal.removeEventListener('abort',done);resolve();};
      const timer=setTimeout(done,ms);this.shutdown.signal.addEventListener('abort',done,{once:true});
    });
  }
  async connect() {
    this.assertOpen();
    if(!this.executable)throw new Error('未配置录制核心，请检查程序组件是否完整。');
    await fs.mkdir(this.directory,{recursive:true});
    this.assertOpen();
    const config=path.join(this.directory,'config.json');
    try{await fs.access(config);}catch(error){
      if(error.code!=='ENOENT')throw error;this.assertOpen();
      try{await fs.writeFile(config,JSON.stringify(defaultCoreConfig([...this.roomState.entries.values()]),null,2),{flag:'wx',mode:0o600});}
      catch(error){if(error.code!=='EEXIST')throw error;}
    }
    this.assertOpen();
    if(this.automaticPort){
      if(this.ownedEndpoint&&!this.lifecycle.isAlive(this.ownedEndpoint.pid)){this.ownedEndpoint=null;this.port=0;this.store.setting('recorder-endpoint',null);}
      if(!this.ownedEndpoint&&!this.childRunning){
        const found=await this.lifecycle.findOwned({executable:this.executable,directory:this.directory});this.assertOpen();
        if(found){this.ownedEndpoint=found;this.port=found.port;this.store.setting('recorder-endpoint',found);}
      }
      if(!this.port)await this.launchCore();
    }
    try{await this.api('room');}catch(error){
      this.assertOpen();
      // A listening but unauthorized/unresponsive core must never cause a second writer.
      if(!error.connectionRefused)throw error;
      if(!this.childRunning&&!(this.automaticPort&&this.ownedEndpoint&&this.lifecycle.isAlive(this.ownedEndpoint.pid)))await this.launchCore();
      const deadline=this.lifecycle.now()+this.lifecycle.startupMs;
      while(true){
        this.assertOpen();
        if(!this.childRunning&&this.childFailure)throw this.childFailure;
        try{await this.api('room');break;}catch(probeError){
          this.assertOpen();if(probeError.coreStatus||this.lifecycle.now()>=deadline)throw probeError;
          await this.pause(this.lifecycle.startupPollMs);
        }
      }
    }
    this.assertOpen();
    await this.applyCredentials();
    await this.api('config/global',{
      optionalWebHookUrlsV2:{hasValue:true,value:`http://127.0.0.1:${this.editorPort}/internal/recorder-event?token=${this.webhookSecret}`},
      ...CHAT_ONLY_CONFIG,
      optionalRecordDanmakuFlushInterval:{hasValue:true,value:0},optionalCuttingMode:{hasValue:true,value:0},
      optionalRecordingQuality:{hasValue:true,value:'avc10000,avc400,avc250,avc150,avc80,avc*'}
    });
    this.assertOpen();const rooms=await this.api('room');this.assertOpen();
    const resume=this.store.setting('recorder-resume-rooms');
    this.roomState.capture(rooms,{resume:Array.isArray(resume)?resume:[]});
    for(const room of rooms)await this.roomState.serial(room.roomId,()=>{
      const resumeRoom=Array.isArray(resume)&&resume.includes(room.roomId);
      if(this.roomState.confirmStart(room,{restore:true}))return this.retryMonitorStart(room,resumeRoom);
      return this.restoreRoom(room,resumeRoom);
    });
    if(Array.isArray(resume))this.store.setting('recorder-resume-rooms',null);
    // Reapply room overrides after each reconnection; the core may have restarted separately.
    for(const room of rooms){this.assertOpen();await this.api(`room/${room.roomId}/config`,CHAT_ONLY_CONFIG);}
    this.assertOpen();const latest=this.roomState.sampleDiskStops(await this.api('room'));
    for(const raw of latest)this.roomState.confirmStart(raw);
    this.rooms=this.roomState.capture(latest,{prune:true});this.recovery.rooms.clear();
  }
  applyCredentials(){
    if(!this.credentials)return Promise.resolve();
    const operation=(this.credentialPending||Promise.resolve()).catch(()=>{}).then(async()=>{
      const cookie=this.credentials.get('bilibili');
      try{const result=await this.api('credentials/cookie',{cookie});
        if(result?.supported!==true||result.configured!==!!cookie)throw new Error('Unsupported runtime credentials');
        this.credentialStatus={applied:!!cookie,error:''};this.credentialRetry=false;
      }catch(error){
        const wasApplied=this.credentialStatus.applied;
        this.credentialStatus={applied:wasApplied,error:cookie?(error.coreStatus===404?'当前录制核心尚不支持安全登录态，请使用配套的新核心。':'Cookie 已安全保存，等待录制核心连接后应用。'):wasApplied?'本机保存已删除，等待核心连接后清除运行中的登录态。':''};
        this.credentialRetry=true;this.credentialRetryAt=this.lifecycle.now()+30000;
      }
    });
    this.credentialPending=operation;
    return operation.finally(()=>{if(this.credentialPending===operation)this.credentialPending=null;});
  }
  async restoreRoom(raw,resume=false){
    this.assertOpen();const room=this.roomState.get(raw.roomId);if(!room)return;
    if(this.roomState.storageFullStopped(raw))return;
    const automatic=room.enabled&&room.autoRecord;
    if(automatic&&this.roomState.pendingStarts.has(room))this.policy?.assertAllowed('bilibili',confirmedOwner(raw));
    if(!!raw.autoRecord!==automatic)await this.api(`room/${raw.roomId}/config`,{autoRecord:automatic});
    if(!room.enabled){if(raw.recording||raw.autoRecordForThisSession!==false)await this.api(`room/${raw.roomId}/stop`,{});}
    else if(resume||raw.autoRecordForThisSession===false||!room.autoRecord&&!raw.recording){
      if(automatic&&this.roomState.pendingStarts.has(room)){
        this.policy?.assertAllowed('bilibili',confirmedOwner(raw));
        if(this.quitting||this.roomState.storageFullStopped(raw))return;
      }
      await this.api(`room/${raw.roomId}/start`,{});
    }
  }
  async retryMonitorStart(raw,resume=false){
    const room=this.roomState.get(raw.roomId),pending=this.roomState.confirmStart(raw);
    if(!pending||this.quitting||this.closed||!room?.enabled||!room.autoRecord)return false;
    if(raw.policyPending||this.policy?.blocked('bilibili',confirmedOwner(raw)))return false;
    if(this.policy?.switching||this.lifecycle.now()<pending.retryAt)return false;
    try{
      await this.restoreRoom(raw,resume);
      return true;
    }catch(error){
      if(!this.closed&&!this.quitting)this.store.diagnostics?.record('B站监控',`房间 ${raw.roomId}：开启监控待确认，稍后自动重试。${error.message}`,{level:'警告'});
      return false;
    }finally{
      // HTTP success alone does not confirm the setting. Limit retries until
      // a subsequent room snapshot has both automatic and session permission.
      pending.retryAt=this.lifecycle.now()+Math.min(30000,2000*2**Math.min(4,pending.failures++));
    }
  }
  async launchCore(){
      try{await fs.access(this.executable);}catch{
        throw new Error('找不到录制核心。请完整解压发布包并保留 runtime/recorder，或通过 RECORDER_PATH 指定录制核心。');
      }
      this.assertOpen();this.childFailure=null;this.coreStopReason='';
      await this.roomState.prepareLaunch(this.directory,()=>this.assertOpen());this.assertOpen();
      if(this.automaticPort){this.port=await this.lifecycle.availablePort();this.assertOpen();}
      const env = {
        ...process.env, BREC_SKIP_DISABLE_QUICK_EDIT:'1', BILILIVERECORDER_DISABLE_FILE_LOG:'1', BREC_EPHEMERAL_AUTH:'1',
        BREC_HLS_ENDPOINT:`http://127.0.0.1:${this.editorPort}/internal/recorder-hls`,
        BREC_HLS_TOKEN:this.webhookSecret,
        CAIBO_RECORDING_LATCH_DIR:this.roomState.diskLatch.directory,
        ...(process.platform==='darwin'&&process.env.EDITOR_DESKTOP_MANAGED==='1'?{CAIBO_MEASURE_BILIBILI_OPENING:'1'}:{}),
        ...(this.policy ? {CAIBO_RECORDING_POLICY_FILE:this.policy.coreFile} : {}),
      };
      const child=this.lifecycle.spawn(this.executable,['run','--http-bind',`http://127.0.0.1:${this.port}`,'--http-basic-user','editor','--http-basic-pass',this.secret,'--enable-file-browser','false',this.directory],{windowsHide:true,detached:true,stdio:['ignore','pipe','pipe'],env});
      this.store.diagnostics?.attach(child.stdout,'B站核心输出');this.store.diagnostics?.attach(child.stderr,'B站核心错误');
      // Always drain the pipes, including embedded/test users without diagnostics.
      if(!this.store.diagnostics){child.stdout?.resume();child.stderr?.resume();}
      this.process=child;this.childRunning=!!child.pid;
      if(this.automaticPort&&child.pid){this.ownedEndpoint={pid:child.pid,port:this.port,executable:this.executable,directory:this.directory};this.store.setting('recorder-endpoint',this.ownedEndpoint);}
      child.on('error',e=>{
        if(this.closed||this.process!==child)return;
        if(!child.pid)this.childRunning=false;
        this.childFailure=new Error(`录制核心无法启动：${e.message}。请检查运行组件是否完整。`);
        if(!this.starting)this.failed(this.childFailure);
      });
      child.on('exit',(code,signal)=>{
        if(this.closed||this.process!==child)return;
        const expected=!!this.coreStopReason;
        this.childRunning=false;this.online=false;
        this.store.diagnostics?.record('B站录制核心退出',JSON.stringify({pid:child.pid,code,signal:signal??null,expected,reason:this.coreStopReason||'非主动退出'}),
          {level:expected&&(code===0||signal==='SIGINT')?'信息':'警告',important:true});
        if(expected){this.childFailure=null;return;}
        this.childFailure=new Error(`录制核心已退出 (${signal||code})，正在尝试恢复。`);
        if(!this.starting)this.failed(this.childFailure);
      });
      child.unref();
  }
  async poll(){
    if(this.closed||this.quitting||this.pollBusy)return;this.pollBusy=true;
    try{
      if(!this.online){await this.ensureReady();return;}
      if(this.credentialRetry&&this.lifecycle.now()>=this.credentialRetryAt)await this.applyCredentials();
      const openings=new Map(this.openings);
      let rooms=this.roomState.sampleDiskStops(await this.api('room'));this.assertOpen();
      // Snapshots are consumed frequently by SSE. Sample the filesystem here,
      // before SQLite writes that can also fail on the full volume.
      this.rooms=rooms.map(room=>this.roomState.project(room));this.roomState.capture(rooms);
      let repaired=false;
      for(const raw of rooms){
        const intent=this.roomState.get(raw.roomId);
        if(intent?.enabled===false&&(raw.autoRecord||raw.recording||raw.autoRecordForThisSession!==false)){
          await this.roomState.serial(raw.roomId,async()=>{if(this.roomState.get(raw.roomId)?.enabled===false){await this.restoreRoom(raw);repaired=true;}});
        }else if(this.roomState.pendingStarts.has(intent)){
          if(await this.roomState.serial(raw.roomId,()=>this.retryMonitorStart(raw)))repaired=true;
        }
      }
      if(repaired){
        rooms=this.roomState.sampleDiskStops(await this.api('room'));
        for(const raw of rooms)this.roomState.confirmStart(raw);
      }
      rooms=await this.applyRecordingPolicy(rooms);
      await this.recoverRecordings(rooms);
      this.assertOpen();this.rooms=this.roomState.capture(rooms,{prune:true}).map(room=>({...room,recordingHealth:room.recordingHealth??this.recovery.health(room.roomId),recordingObservedAt:this.lifecycle.now()}));this.error='';
      if (!this.quitting) void this.standby.tick(this.rooms);
      for(const session of this.store.all("SELECT * FROM sessions WHERE room>0 AND status IN ('recording','waiting')")){
        const room=this.rooms.find(r=>Number(r.roomId)===session.room);
        if(openings.get(session.room)!==this.openings.get(session.room))continue;
        if(room&&!room.recording&&room.storageFullStopped){
          // On a filesystem that refused the permit unlink, the running core
          // still holds the stop. Re-read its state to avoid using a pre-resume poll.
          await this.roomState.serial(room.roomId,async()=>{
            if(openings.get(session.room)!==this.openings.get(session.room))return;
            if(this.roomState.storageFullStopped({roomId:room.roomId}))this.finishDiskStoppedRoom(room.roomId);
            else{
              const latest=await this.api(`room/${room.roomId}`);
              if(latest?.recordingStopReason==='disk_full'&&!latest.recording&&openings.get(session.room)===this.openings.get(session.room))this.finishDiskStoppedRoom(room.roomId);
            }
          });
        }else if(room&&!room.recording&&!room.streaming){this.store.run("UPDATE sessions SET status='finished' WHERE id=?",session.id);this.store.run('UPDATE sources SET closed=1 WHERE session=? AND closed=0',session.id);}
      }
      const scanInterval=this.lowPowerWaiting?60000:10000;
      if(!this.lastScan||Date.now()-this.lastScan>scanInterval){
        const full=!this.lastFullScan||Date.now()-this.lastFullScan>=60000;
        try{await this.reconcile({full,openings});if(!this.closed)this.lastScan=Date.now();}
        catch(e){if(!this.closed)this.error=`素材同步失败：${e.message}`;}
      }
    }catch(e){this.failed(e);}finally{this.pollBusy=false;}
  }
  async applyRecordingPolicy(rooms) {
    if (!this.policy?.hasRules('bilibili')) return rooms;
    const kept = [];
    for (const room of rooms) {
      if (!this.policy.blocked('bilibili', confirmedOwner(room))) kept.push(room);
      else if (room.recording || room.recordingPolicyContinuation) {
        kept.push({...room, policyPending:true});
      } else if (!await this.policy.removeIfBlocked('bilibili', confirmedOwner(room), room.name || String(room.roomId),
        () => this.removeRoom(room.roomId, true))) {
        kept.push(room);
      }
    }
    return kept;
  }
  async recoverRecordings(rooms){
    this.recovery.prune(new Set(rooms.map(room=>room.roomId)));
    for(const raw of rooms){
      if(this.closed||this.quitting)return;
      await this.roomState.serial(raw.roomId,async()=>{
        if(this.closed||this.quitting)return;
        if(raw.storageFullStopped||raw.recordingStopReason==='disk_full'){this.recovery.forget(raw.roomId);return;}
        // The native core verifies the same broadcast before reconnecting.
        // A forced stop here would clear its continuation permission.
        const intent=this.roomState.get(raw.roomId);
        if(raw.policyPending||this.policy?.switching||this.roomState.pendingStarts.has(intent))return;
        const enabled=intent?.enabled===true;
        this.recovery.observe(raw,enabled);
        if(!enabled)return;
        const action=this.recovery.action(raw.roomId,raw);if(!action)return;
        // Mark before requesting: a timeout is ambiguous, so never assume the
        // old writer has stopped. A subsequent GET must confirm Recording=false.
        this.recovery.requested(raw.roomId,action);
        // A manual stop must close chat even if the video task has already exited.
        const expected=action==='stop'&&raw.recordingTaskId?'?expectedTaskId='+encodeURIComponent(raw.recordingTaskId)+'&recover=1':'';
        try{await this.api(`room/${raw.roomId}/${action}${expected}`,{});}
        catch(error){if(!this.closed&&!this.quitting)this.store.diagnostics?.record('B站录制恢复',`房间 ${raw.roomId}：恢复请求未确认；继续检查旧任务状态。${error.message}`,{level:'警告'});}
      });
    }
  }
  reconcile(options){return scanRecordings(this,options);}
  async event(event){
    this.assertOpen();
    if(!event?.EventId||!event.EventData||typeof event.EventId!=='string')throw new Error('录制事件无效。');
    const d=event.EventData,type=event.EventType,room=Number(d.RoomId);
    if(!Number.isInteger(room)||room<=0)throw new Error('房间编号无效。');
    const diskStopped=type==='SessionEnded'&&d.StopReason==='disk_full'&&this.roomState.storageFullStopped({roomId:room});
    if(diskStopped){
      this.recovery.forget(room);
      this.rooms=this.rooms.map(raw=>raw.roomId===room?this.roomState.project({...raw,recording:false,storageFullStopped:true}):raw);
    }
    if(this.store.get('SELECT id FROM events WHERE id=?',event.EventId))return;
    if(type==='FileOpening'||type==='FileClosed'){
      const full=path.resolve(this.directory,String(d.RelativePath||''));const relative=path.relative(this.directory,full);
      if(relative.startsWith('..')||path.isAbsolute(relative)||!full.toLowerCase().endsWith('.flv'))throw new Error('录制文件路径无效。');
      if(this.store.wasSourceDeleted(full)){this.store.run('INSERT OR IGNORE INTO events VALUES(?)',event.EventId);return;}
      if(type==='FileOpening')this.openings.set(room,event.EventId);
      let source=this.store.get('SELECT * FROM sources WHERE path=?',full);
      if(!source){
        let session=this.store.get("SELECT * FROM sessions WHERE room=? AND status IN ('recording','waiting') ORDER BY created DESC LIMIT 1",room);
        if(!session)session=this.store.createSession({title:d.Title||d.Name||`直播间 ${room}`,room,created:d.FileOpenTime||event.EventTimestamp});
        const start=Math.max(0,session.duration,(Date.parse(d.FileOpenTime||event.EventTimestamp)-Date.parse(session.created))/1000);
        source=this.store.addSource(session.id,full,start,d.FileOpenTime||event.EventTimestamp,type==='FileClosed');
        // Only a new, observed live opening opts into future transient-chunk
        // release. Historical scans, imports and late openings never opt in.
        if(type==='FileOpening'&&source.closed===0&&Number.isFinite(Date.parse(d.FileOpenTime))&&Date.parse(d.FileOpenTime)>=this.storageEligibilitySince) {
          this.store.run("INSERT INTO source_storage(source,eligible) VALUES(?,1) ON CONFLICT(source) DO NOTHING",source.id);
        }
        this.store.run("UPDATE sessions SET status='recording' WHERE id=?",session.id);
      }
      // New cores report an exclusive XML create result, including on a
      // close-only recovery. Older cores omit it and keep their original path.
      if (d.DanmakuFileCreated===false && source.xml && Date.parse(source.wall)===Date.parse(d.FileOpenTime)) {
        source.xml='';
        this.store.run("UPDATE sources SET xml='' WHERE id=?",source.id);
      }
      if(type==='FileOpening'&&Number.isFinite(Date.parse(d.FileOpenTime))){
        const session=this.store.session(source.session);
        if(session?.room===room)this.store.transaction(()=>{
          this.store.run('UPDATE sources SET live_opened=1 WHERE id=? AND live_opened=0',source.id);
          this.onRecordingOpened?.(session);
        });
      }
      try { await observeCoreRecordingFiles(this.store,source,type,d); }
      catch (error) { this.store.diagnostics?.record('素材文件登记',error,{level:'警告'}); }
      if(type==='FileClosed')this.store.run('UPDATE sources SET closed=MAX(closed,1) WHERE id=?',source.id);
    }else if(type==='SessionEnded'){
      if(d.StopReason==='disk_full'){
        // A delayed webhook from before a manual resume must not end its new session.
        if(diskStopped)this.finishDiskStoppedRoom(room);
      }else this.store.run("UPDATE sessions SET status=? WHERE room=? AND status IN ('recording','waiting')",d.Streaming?'waiting':'finished',room);
    }else if(type==='StreamEnded'){
      this.store.run("UPDATE sessions SET status='finished' WHERE room=? AND status IN ('recording','waiting')",room);
      this.store.run("UPDATE sources SET closed=1 WHERE closed=0 AND session IN (SELECT id FROM sessions WHERE room=? AND status='finished')",room);
    }
    this.store.run('INSERT OR IGNORE INTO events VALUES(?)',event.EventId);
    if(['FileOpening','FileClosed','SessionEnded','StreamEnded'].includes(type)){
      const openSeconds=(Date.parse(d.FileCloseTime)-Date.parse(d.FileOpenTime))/1000;
      const metrics=type==='FileClosed'?`；媒体时长 ${Number.isFinite(d.Duration)&&d.Duration>0?d.Duration.toFixed(1):'未知'} 秒；打开至关闭 ${Number.isFinite(openSeconds)&&openSeconds>=0?openSeconds.toFixed(1):'未知'} 秒；文件 ${Number.isFinite(d.FileSize)?d.FileSize:'未知'} 字节`:'';
      const reason=type==='SessionEnded'&&d.StopReason==='disk_full'?'；原片存储空间不足，已停止录制':'';
      this.store.diagnostics?.record('B站录制事件',`房间 ${room}：${type}${metrics}${reason}`);
    }
  }
  finishDiskStoppedRoom(id){
    this.store.transaction(()=>{
      this.store.run("UPDATE sources SET closed=1 WHERE closed=0 AND session IN (SELECT id FROM sessions WHERE room=? AND status IN ('recording','waiting'))",id);
      this.store.run(`UPDATE sessions SET status=CASE
        WHEN EXISTS(SELECT 1 FROM sources WHERE session=sessions.id) THEN 'finishing' ELSE 'finished' END
        WHERE room=? AND status IN ('recording','waiting')`,id);
    });
  }
  async roomControl(id){if(!this.roomState.get(id))this.roomState.capture(await this.api('room'));this.assertOpen();const room=this.roomState.get(id);if(!room)throw new Error('直播间不存在或已移除。');return room;}
  async addRoom(input){
    let id=await resolveRoom(input.url);
    const automatic=input.autoRecord!==false;
    let identity;
    if (this.policy?.hasRules('bilibili')) {
      identity=await this.resolver.room(String(id),{signal:AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(10000)])});
      id=identity?.roomId ?? id;
    }
    const result=await this.roomState.serial(id,async()=>{
      this.policy?.assertAllowed('bilibili', identity?.uid);
      const stopped=this.roomState.storageFullStopped({roomId:id});
      const result=await this.api('room',{roomId:id,autoRecord:automatic&&!stopped});this.assertOpen();
      this.roomState.capture([result||{roomId:id,autoRecord:automatic,autoRecordForThisSession:automatic}]);
      this.roomState.set(result?.roomId||id,{autoRecord:automatic,enabled:automatic});return result&&this.roomState.project({...result,storageFullStopped:stopped});
    });await this.poll();return result;
  }
  async ownerForManualStart(id) {
    if (this.policy?.hasRules('bilibili')) return confirmedOwner(await this.api(`room/${id}`));
  }
  async checkResumeSpace(id){
    const last=this.store.get(`SELECT src.path FROM sources src JOIN sessions s ON s.id=src.session
      WHERE s.room=? ORDER BY src.wall DESC,src.start DESC LIMIT 1`,id);
    const dirs=new Set([this.directory,this.store.root]);
    if(last?.path&&inside(this.directory,last.path))dirs.add(path.dirname(last.path));
    for(const dir of dirs)if(!await this.lifecycle.hasRecordingSpace(dir)){
      throw new Error('存储空间不足，请先释放空间，确保数据目录与原片所在磁盘均有至少 2 GiB 可用，再手动开始录制。');
    }
  }
  async startRoom(id,{enableAuto=false}={}){return this.roomState.serial(id,async()=>{
    const room=await this.roomControl(id);
    const native=this.rooms.find(item=>item.roomId===room.roomId);
    let resumeToken;
    if(this.roomState.storageFullStopped(native??room)){
      await this.checkResumeSpace(room.roomId);
      const latest=await this.api(`room/${room.roomId}`);
      if(this.roomState.storageFullStopped(latest??room)){
        if(latest?.recordingStopReason!=='disk_full'||!latest.diskFullSessionId)throw new Error('录制核心尚未确认本次磁盘停录，请稍后再手动开始录制。');
        resumeToken=latest.diskFullSessionId;
      }
    }
    const owner=await this.ownerForManualStart(id);
    this.policy?.assertAllowed('bilibili',owner);
    this.recovery.forget(id);
    this.roomState.set(id,{enabled:true,...(enableAuto?{autoRecord:true}:{})});
    if(resumeToken){
      this.finishDiskStoppedRoom(room.roomId);
      // Only this explicit user action can return the current native incident token.
      // Keep the monitor disabled in the core until this incident actually cleared.
      const resumed=await this.api(`room/${room.roomId}/start?resumeDiskFull=${encodeURIComponent(resumeToken)}`,{});
      if(this.roomState.storageFullStopped(resumed??room))throw new Error('原片存储仍处于停录状态，请检查可用空间后再手动开始。');
      this.policy?.assertAllowed('bilibili',owner);
      await this.api(`room/${room.roomId}/config`,{autoRecord:room.autoRecord});
      return;
    }
    await this.api(`room/${id}/config`,{autoRecord:room.autoRecord});
    this.policy?.assertAllowed('bilibili',owner);
    const result=await this.api(`room/${id}/start`,{});this.assertOpen();
    if(this.roomState.storageFullStopped(result??room))throw new Error('原片存储空间不足，已停止录制。释放空间后请再次手动开始。');
  });}
  async setAuto(id,enabled){return this.roomState.serial(id,async()=>{
    await this.roomControl(id);
    const owner=enabled?await this.ownerForManualStart(id):undefined;
    if(enabled){this.policy?.assertAllowed('bilibili',owner);this.recovery.forget(id);}
    const current=this.rooms.find(room=>room.roomId===id);
    const room=this.roomState.set(id,{autoRecord:!!enabled,...(enabled?{enabled:true}:current?.recording?{}:{enabled:false})});
    if(enabled&&this.roomState.storageFullStopped(current??room))return;
    await this.api(`room/${id}/config`,{autoRecord:room.enabled&&room.autoRecord});
    if(enabled){this.policy?.assertAllowed('bilibili',owner);await this.api(`room/${id}/start`,{});}this.assertOpen();
  });}
  async stopRoom(id,{remember=true}={}){return this.roomState.serial(id,async()=>{
    this.recovery.forget(id);
    if(remember){await this.roomControl(id);this.roomState.set(id,{enabled:false});}
    await this.api(`room/${id}/config`,{autoRecord:false});await this.api(`room/${id}/stop`,{});this.assertOpen();
    this.store.run("UPDATE sessions SET status='finishing' WHERE room=? AND status IN ('recording','waiting')",id);
  });}
  async removeRoom(room,confirmed){
    if(confirmed!==true)throw new Error('请先确认是否移除这个监控房间。');
    // Wait for the writer to close before removing the room; Dispose only requests a stop.
    await this.stopRoom(room);
    let stopped=false;
    for(let n=0;n<40;n++){
      const rooms=await this.api('room');this.assertOpen();
      if(!rooms.find(r=>Number(r.roomId)===room)?.recording){stopped=true;break;}
      await this.pause(250);this.assertOpen();
    }
    if(!stopped)throw new Error('已关闭自动录制，录制核心仍在收尾，请稍后重试移除。');
    await this.api(`room/${room}`,undefined,'DELETE');
    this.assertOpen();
    this.roomState.remove(room);
    this.store.run("UPDATE sessions SET status='finishing' WHERE room=? AND status IN ('recording','waiting')",room);
    this.store.run('UPDATE sources SET closed=1 WHERE closed=0 AND session IN (SELECT id FROM sessions WHERE room=?)',room);
    await this.poll();
  }
  async roomsForExit(){
    if(!this.executable)return this.rooms;
    if(this.starting)await this.starting;
    if(!this.online&&!this.childRunning&&(!this.ownedEndpoint||!this.lifecycle.isAlive(this.ownedEndpoint.pid)))return this.rooms;
    return this.roomState.capture(await this.api('room'));
  }
  rememberExitRooms(rooms){
    const resume=rooms.filter(roomEnabled).map(room=>room.roomId);
    this.store.setting('recorder-resume-rooms',resume);
  }
  async stopCore(endpoint,reason){
    this.coreStopReason=reason;
    this.store.diagnostics?.record('录制核心停止请求',JSON.stringify({pid:endpoint.pid,reason}),{important:true});
    try{
      const stopped=await this.lifecycle.stopProcess({...endpoint,report:event=>{
        const normal=event.stage==='SIGINT'&&['sent','exited'].includes(event.outcome);
        this.store.diagnostics?.record('录制核心退出',JSON.stringify({...event,reason}),{level:normal?'信息':'警告',important:true});
      }});
      if(!stopped)this.coreStopReason='';
      return stopped;
    }catch(error){this.coreStopReason='';throw error;}
  }
  async stopForExit(rooms){
    this.quitting=true;this.monitoring=false;clearTimeout(this.timer);this.timer=null;
    let stopError;
    if(this.executable){
      try{
        const ids=rooms.filter(roomEnabled).map(room=>room.roomId);
        await Promise.all(ids.map(id=>this.stopRoom(id,{remember:false})));
        const deadline=this.lifecycle.now()+5000;
        while((await this.api('room')).some(room=>room.recording)){
          if(this.lifecycle.now()>=deadline)throw new Error('录制收尾超时。');
          await this.pause(50);
        }
      }catch(error){stopError=error;}
      // The user confirmed stopping tasks. If the core cannot finish normally,
      // stop only our verified core, keeping the recorded FLV/XML for recovery.
      const endpoint=this.ownedEndpoint??(this.process?.pid?{pid:this.process.pid,port:this.port,executable:this.executable,directory:this.directory}:await this.lifecycle.findOwned({executable:this.executable,directory:this.directory}));
      if(endpoint){
        if(!await this.stopCore(endpoint,'用户请求退出'))throw new Error('录制核心未能退出。');
        this.store.setting('recorder-endpoint',null);this.ownedEndpoint=null;this.childRunning=false;
      }else if(this.childRunning)throw new Error('无法确认录制核心，已保留录像。');
    }
    this.store.run("UPDATE sources SET closed=1 WHERE closed=0 AND session IN (SELECT id FROM sessions WHERE room>0 AND status IN ('recording','waiting','finishing'))");
    this.store.run("UPDATE sessions SET status='finishing' WHERE room>0 AND status IN ('recording','waiting')");
    this.online=false;
    if(stopError)this.error=stopError.message;
  }
  async stopIdle(){
    if(!this.executable)return true;
    if(!this.online)return !this.starting&&!this.childRunning&&(!this.ownedEndpoint||!this.lifecycle.isAlive(this.ownedEndpoint.pid));
    const rooms=await this.api('room');
    if(rooms.some(room=>room.recording))return false;
    // Temporarily stop idle monitors, preserving the user's enabled rooms for
    // the next launch. API stop gracefully handles a stream starting in a race.
    const resume=this.roomState.capture(rooms).filter(roomEnabled).map(room=>room.roomId);
    this.store.setting('recorder-resume-rooms',resume);
    for(const id of resume)await this.stopRoom(id,{remember:false});
    if((await this.api('room')).some(room=>room.recording))return false;
    const endpoint=this.ownedEndpoint;
    if(!endpoint)return false;
    this.quitting=true;clearTimeout(this.timer);this.timer=null;
    const stopped=await this.stopCore(endpoint,'后台空闲退出');
    if(stopped){this.store.setting('recorder-endpoint',null);return true;}
    this.quitting=false;this.schedule();return false;
  }
  close(){
    this.closed=true;this.monitoring=false;clearTimeout(this.timer);this.timer=null;this.shutdown.abort();
    // Only monitoring stops. The independent core keeps recording across editor restarts.
    this.process?.unref();
  }
}

export function roomNumber(value){
  const text=String(value).trim(); if(/^\d+$/.test(text)&&Number(text)>0)return Number(text);
  let url;try{url=new URL(text);}catch{throw new Error('请输入 B 站直播间链接或房间号。');}
  if(url.hostname!=='live.bilibili.com')throw new Error('首版仅支持 B 站直播间。');
  const id=url.pathname.match(/^\/(?:blanc\/)?(\d+)/)?.[1];if(!id||Number(id)<=0)throw new Error('链接中没有有效的直播间号。');return Number(id);
}

export async function resolveRoom(value){
  const text=String(value).trim(),link=text.match(/https?:\/\/[^\s<>]+/)?.[0]||text;
  if(/^\d+$/.test(link))return roomNumber(link);
  let url;try{url=new URL(link);}catch{throw new Error('请输入 B 站直播链接或房间号。');}
  for(let attempt=0;attempt<5;attempt++){
    if(url.hostname==='live.bilibili.com')return roomNumber(url.href);
    if(url.hostname!=='b23.tv'||!['https:','http:'].includes(url.protocol)||url.port)throw new Error('首版仅支持 B 站直播链接和 b23.tv 分享链接。');
    const response=await fetch(url,{redirect:'manual',headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(12000)});
    const next=response.headers.get('location');await response.body?.cancel();
    if(!next)throw new Error('分享链接未返回直播间，请改用 live.bilibili.com 的完整链接。');
    url=new URL(next,url);
  }
  throw new Error('分享链接跳转次数过多，请使用完整直播间链接。');
}

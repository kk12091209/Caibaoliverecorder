import path from 'node:path';
import { BilibiliCore } from './bilibili-core.js';
import { resolveBilibiliRoom } from './bilibili-room.js';
import { roomEnabled } from './bilibili-rooms.js';
import { BilibiliStandby } from './bilibili-standby.js';
import { scanRecordings } from './recording-scan.js';
import { RecordingRecovery } from './recording-recovery.js';
import { inside } from './storage-files.js';
import { recordBilibiliEvent } from './bilibili-events.js';
import { transitionRecording } from './recording-sessions.js';

const confirmedOwner=room=>room?.recordingPolicyOwnerId??room?.uid;

export class BilibiliRecorder extends BilibiliCore {
  constructor(store, options = {}) {
    super(store, options);
    const {lifecycle = {}} = options;
    this.openings=new Map();this.lastFullScan=0;this.lastScan=0;
    this.storageEligibilitySince=Date.now();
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
  async connect() {
    await this.connectCore();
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
    for(const room of rooms){this.assertOpen();await this.configureRoom(room.roomId);}
    this.assertOpen();const latest=this.roomState.sampleDiskStops(await this.api('room'));
    for(const raw of latest)this.roomState.confirmStart(raw);
    this.rooms=this.roomState.capture(latest,{prune:true});this.recovery.rooms.clear();
  }
  async restoreRoom(raw,resume=false){
    this.assertOpen();const room=this.roomState.get(raw.roomId);if(!room)return;
    if(this.roomState.storageFullStopped(raw))return;
    const automatic=room.enabled&&room.autoRecord;
    if (automatic && this.roomState.pendingStarts.has(room)) {
      // A cold worker imports intent before it has queried the current owner.
      // Resolve that identity before arming a monitored room under a policy.
      if (this.capture && this.policy?.hasRules('bilibili') && !confirmedOwner(raw)) {
        raw=await this.api('room/'+raw.roomId);
        this.assertOpen();
        if (this.quitting || !room.enabled || this.roomState.storageFullStopped(raw)) return;
      }
      this.policy?.assertAllowed('bilibili',confirmedOwner(raw));
    }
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
        }else if(room&&!room.recording&&!room.streaming){
          this.store.transaction(()=>transitionRecording(this.store,session.id,'finished',{seal:true}));
        }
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
  event(event) { return recordBilibiliEvent(this, event); }
  finishDiskStoppedRoom(id){
    this.store.transaction(()=>{
      this.store.run("UPDATE sources SET closed=1 WHERE closed=0 AND session IN (SELECT id FROM sessions WHERE room=? AND status IN ('recording','waiting'))",id);
      this.store.run(`UPDATE sessions SET status=CASE
        WHEN EXISTS(SELECT 1 FROM sources WHERE session=sessions.id) THEN 'finishing' ELSE 'finished' END
        WHERE room=? AND status IN ('recording','waiting')`,id);
    });
  }
  async roomControl(id){if(!this.roomState.get(id))this.roomState.capture(await this.api('room'));this.assertOpen();const room=this.roomState.get(id);if(!room)throw new Error('直播间不存在或已移除。');return room;}
  async addRoom(input,signal=this.shutdown.signal){
    let id=await resolveBilibiliRoom(input.url,signal);
    signal.throwIfAborted();
    const automatic=input.autoRecord!==false;
    let identity;
    if (this.policy?.hasRules('bilibili')) {
      identity=await this.resolver.room(String(id),{signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])});
      id=identity?.roomId ?? id;
    }
    const result=await this.roomState.serial(id,async()=>{
      signal.throwIfAborted();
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
    if(!this.executable && this.bilibiliEngine!=='caibo')return this.rooms;
    if(this.starting)await this.starting;
    if(!this.online&&!this.childRunning&&(!this.ownedEndpoint||!this.lifecycle.isAlive(this.ownedEndpoint.pid)))return this.rooms;
    return this.roomState.capture(await this.api('room'));
  }
  rememberExitRooms(rooms){
    const resume=rooms.filter(roomEnabled).map(room=>room.roomId);
    this.store.setting('recorder-resume-rooms',resume);
  }
  markCoreStopped() {
    this.ownedEndpoint=null;
    this.childRunning=false;
    this.online=false;
    this.capture?.close();
    this.capture=null;
    this.store.setting('recorder-endpoint',null);
  }
  async stopForExit(rooms){
    this.quitting=true;this.monitoring=false;clearTimeout(this.timer);this.timer=null;
    let stopError;
    if (!this.capture && this.captureRunning()) throw Error('暂时无法确认独立录制进程，已保留录像，请稍后重试。');
    if(this.executable || this.capture){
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
        this.markCoreStopped();
      }else if(this.childRunning)throw new Error('无法确认录制核心，已保留录像。');
    }
    this.store.run("UPDATE sources SET closed=1 WHERE closed=0 AND session IN (SELECT id FROM sessions WHERE room>0 AND status IN ('recording','waiting','finishing'))");
    this.store.run("UPDATE sessions SET status='finishing' WHERE room>0 AND status IN ('recording','waiting')");
    this.online=false;
    if(stopError)this.error=stopError.message;
  }
  async stopIdle(){
    if(!this.executable && this.bilibiliEngine!=='caibo')return true;
    if(!this.online)return !this.starting&&!this.childRunning&&(!this.ownedEndpoint||!this.lifecycle.isAlive(this.ownedEndpoint.pid))&&!this.captureRunning();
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
    if(stopped){this.markCoreStopped();return true;}
    this.quitting=false;this.schedule();return false;
  }
}

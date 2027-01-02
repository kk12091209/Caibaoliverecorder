import os from 'node:os';
import { bilibiliProgress } from '../shared/bilibili-status.js';
import { matchesRecording } from './recording-sessions.js';
import { limitedLiveDevice, measuredLoad, minimumLiveMemory, smallLiveDevice, warmHardwareWait, windowsLoadReady } from './live-system-resources.js';
import {monitorEventLoopDelay} from 'node:perf_hooks';

const MiB=1024**2;
const liveSessions = "SELECT id,room,status,error,duration FROM sessions WHERE deleted_at='' AND status IN ('recording','waiting')";
const finite=value=>Number.isFinite(value)&&value>=0;

// Read-only admission telemetry. Nothing here participates in a writer's await
// chain, and unavailable observations never count as a healthy recording.
export class LiveRecordingHealth {
  constructor({store,recorder,ingestor,media,blocked=()=>false,resources=async()=>null,
    now=Date.now,platform=process.platform,loopMonitor=()=>monitorEventLoopDelay({resolution:20})}={}) {
    Object.assign(this,{store,recorder,ingestor,media,blocked,resources,now,platform,loopMonitor});
    this.progress=new Map();this.backlog=new Map();this.monitor=null;this.closed=false;
  }
  loopDelay() {
    if(!this.monitor){this.monitor=this.loopMonitor();this.monitor.enable();return 0;}
    const delay=Number(this.monitor.max)/1e6;this.monitor.reset();return finite(delay)?delay:undefined;
  }
  recordingProgress(room,sourceId,at) {
    const telemetry=room.recordingProgress ?? (room.platform==='bilibili' ? bilibiliProgress(room) : null);
    if(!telemetry||!finite(telemetry.observedAt)||!finite(telemetry.bytes)||!finite(telemetry.mediaMs))return 'observing';
    const key=room.platform+':'+room.roomId,previous=this.progress.get(key);
    let state=previous;
    if(!state||state.source!==sourceId||telemetry.bytes<state.bytes||telemetry.mediaMs<state.mediaMs){
      state={source:sourceId,bytes:telemetry.bytes,mediaMs:telemetry.mediaMs,started:at,advanced:null};
      this.progress.set(key,state);
    } else if(telemetry.bytes>state.bytes&&telemetry.mediaMs>state.mediaMs){
      state.bytes=telemetry.bytes;state.mediaMs=telemetry.mediaMs;state.advanced=telemetry.observedAt;
    }
    while(this.progress.size>64)this.progress.delete(this.progress.keys().next().value);
    if(telemetry.observedAt>at+1000||at-telemetry.observedAt>8000)return 'unhealthy';
    if(at-(state.advanced??state.started)>=8000)return 'unhealthy';
    return state.advanced===null?'observing':'healthy';
  }
  matches(session, room, addresses) {
    return matchesRecording(this.store,session,room,addresses);
  }
  writer(session, room, at, sources=this.store.sources(session.id)) {
    const open=sources.filter(source=>source.closed===0);
    if(session.status!=='recording'||session.error||room.error||room.recordingHealth||sources.some(source=>source.error))return {recordingState:'unhealthy'};
    if(open.length!==1)return {recordingState:'observing'};
    const source=open[0],progressState=this.recordingProgress(room,source.id,at);
    const ingest=this.ingestor.healthSnapshot?.(source.id);
    if(!ingest||!finite(ingest.observedAt)||ingest.observedAt>at+1000||at-ingest.observedAt>8000){
      return {recordingState:ingest?'unhealthy':'observing'};
    }
    if(!finite(ingest.unreadBytes)||!finite(ingest.writeLatencyMs))return {recordingState:'observing'};
    const pending=ingest.unreadBytes>MiB;
    if(pending&&!this.backlog.has(source.id))this.backlog.set(source.id,at);
    if(!pending)this.backlog.delete(source.id);
    while(this.backlog.size>64)this.backlog.delete(this.backlog.keys().next().value);
    const ingestLagMs=pending?Math.max(0,at-this.backlog.get(source.id)):0;
    const writer=room.recordingProgress?.outputOnly ? null : room.recordingProgress;
    const recordingWriteHealthy=ingest.writeLatencyMs<=500&&
      (!finite(ingest.inFlightWriteSince)||at-ingest.inFlightWriteSince<=500)&&
      (!writer||(finite(writer.writeLatencyMs)&&writer.writeLatencyMs<=500&&
        (!finite(writer.inFlightWriteSince)||at-writer.inFlightWriteSince<=500)));
    // Socket read-ahead is volatile. A draining file must not grant
    // background work, acknowledge a slow append or hide a hard stop.
    const queued=writer?.queuedInputBytes>0;
    const recordingState=queued&&recordingWriteHealthy&&progressState==='healthy'?'observing':progressState;
    let header;try{header=JSON.parse(source.header);}catch{}
    const latency=sample=>Math.max(sample.writeLatencyMs,finite(sample.inFlightWriteSince)?at-sample.inFlightWriteSince:0);
    // Original media is the priority. Some recorder integrations only expose
    // index writes, in which case they keep the more conservative limit.
    const writeLatencyMs=latency(writer||ingest),indexWriteLatencyMs=latency(ingest);
    // Use the same session clock as the render window. A reconnect must
    // re-establish progress, but previously sealed media is still eligible.
    const sourceSeconds=(source.start??0)+source.duration;
    // The progress stamp advances only when both media time and byte
    // count advance. Index-only platforms cannot supply this evidence.
    // The legacy Bilibili core supplies output counters every two seconds.
    // Only an engine with real write samples may claim writer latency.
    const outputAdvancedAt=this.progress.get(room.platform+':'+room.roomId)?.advanced;
    const writerAdvancedAt=writer?outputAdvancedAt:undefined;
    // A completed sample is stronger than a short in-flight write. Older
    // transports cannot provide it. Never infer an acknowledgement from size.
    const ioSettledAt=!queued&&writer?.inFlightWriteSince===null&&ingest.inFlightWriteSince===null&&
      finite(ingest.lastProgressAt)&&finite(writerAdvancedAt)&&ingest.unreadBytes<=256*1024
      ? Math.min(writerAdvancedAt,ingest.lastProgressAt) : undefined;
    // A parser read isn't a committed chunk. Keep a separate, comparable
    // receipt for confirming an in-flight write after the pressure poll.
    const ioProgress=writer&&Number.isSafeInteger(writer.bytes)&&finite(writer.mediaMs)&&
      finite(ingest.committedAt)&&source.pos===ingest.committedPos&&Number.isSafeInteger(source.pos)&&
      (writer.inFlightWriteSince===null||finite(writer.inFlightWriteSince))&&
      (ingest.inFlightWriteSince===null||finite(ingest.inFlightWriteSince))
      ? {bytes:writer.bytes,media:writer.mediaMs,pos:source.pos,at:ingest.committedAt,
        commitConfirmed:ingest.commitConfirmed,long:ingest.longWriteAt,writing:writer.inFlightWriteSince,indexing:ingest.inFlightWriteSince,
        pairedParts:ingest.pairedParts,maxPartSyncMs:ingest.maxPartSyncMs,
        queued:writer.queuedInputBytes,peakQueued:writer.peakQueuedInputBytes,longestWrite:writer.longestWriteMs,
        stamp:writer.writerSampledAt,measured:writer.writeLatencyMs,slowAt:writer.slowWriteAt,slowMs:writer.slowWriteMs,rawLong:writer.longWriteAt}
      : undefined;
    const current=ingest.writeStage&&finite(ingest.writeStageAt)?performance.now()-ingest.writeStageAt:0;
    const inFlight=current>(ingest.slowestStageMs||0);
    const indexWriteStage=inFlight?ingest.writeStage:ingest.slowestStage;
    const indexStageMs=inFlight?current:ingest.slowestStageMs;
    const db=this.store?.lastTransactionWait;
    const databaseWait=db&&finite(at-db.at)&&at-db.at<=1000?db:undefined;
    return {ioProgress,indexWriteStage,indexStageMs,databaseWait,writerSource:source.id,writerCheckedAt:at,writerAdvancedAt,outputAdvancedAt,ioSettledAt,indexPending:pending,recordingState,recordingHealthy:recordingState==='healthy',recordingWriteHealthy,ingestLagMs,writeLatencyMs,indexWriteLatencyMs,
      sourceSeconds,sourceReady:finite(sourceSeconds)&&sourceSeconds>=102&&!!header?.video&&!!header?.audio};
  }
  automaticWorkHealthy(evidence=this.publicationState()) {
    return evidence.state==='healthy' && os.availableParallelism()>=4;
  }

  publicationState(evidence=this.writerState()) {
    return evidence.state==='limited'?{state:'observing',reason:'录制期间保守上传'}:evidence;
  }

  writerState() {
    const at=this.now();
    const sessions=this.store.all(liveSessions),rooms=this.recorder.rooms.filter(room=>room.recording);
    if (!sessions.length && !rooms.length) {
      this.unmatchedSince = undefined;
      this.observingSince = undefined;
      return {state:'idle'};
    }
    if (this.closed) return {state:'paused',reason:'录制状态检查已关闭'};
    if (rooms.length !== sessions.length || !sessions.length) {
      this.unmatchedSince ??= at;
      const waiting = sessions.find(session=>session.status==='waiting') ||
        (at - this.unmatchedSince >= 8_000);
      return {state:waiting?'paused':'observing',reason:waiting?'等待录制重连':'正在确认新录制'};
    }
    this.unmatchedSince = undefined;
    if (this.platform === 'darwin') this.samplePublicationMemory(at);
    // Never carry a health decision or a room binding across polls.
    const sources=rooms.length>1 ? this.store.writerSources?.(sessions.map(s=>s.id)) : null;
    const addresses=rooms.length>1 ? new Map() : null;
    const writers=rooms.map(room=>{
      const session=sessions.find(candidate=>this.matches(candidate,room,addresses));
      const rows=session && sources ? sources.get(session.id)??[] : undefined;
      return {room:String(room.webRid||room.roomId),health:session&&this.writer(session,room,at,rows)};
    });
    const stalled=writers.find(({health})=>health?.recordingState==='unhealthy');
    if (stalled) return {state:'paused',reason:'录制进度停滞或正在重连',room:stalled.room};
    const observing=writers.find(({health})=>!health||health.recordingState==='observing');
    if (observing) {
      this.observingSince ??= at;
      return {state:at-this.observingSince>=8_000?'paused':'observing',reason:'等待录制写入观测',room:observing.room};
    }
    this.observingSince = undefined;
    const slow=writers.find(({health})=>!health.recordingWriteHealthy||health.ingestLagMs>5000);
    if (slow) return {state:'pressure',reason:'录制写入变慢或索引积压',room:slow.room};
    if (this.loopDelay()>250) return {state:'pressure',reason:'后台响应变慢'};
    // On macOS immediately-free pages exclude reclaimable file cache. Share
    // the existing bounded memory-pressure sampler used by the render queue.
    if(this.platform==='darwin'){
      const sample=this.automaticMemory;
      if (!sample||at-sample.at>35000||!finite(sample.bytes))return {state:'observing',reason:'等待系统资源观测'};
      if (sample.bytes<768*MiB)return {state:'pressure',reason:'可用内存偏低'};
    } else if(os.freemem()<768*MiB)return {state:'pressure',reason:'可用内存偏低'};
    // Small hosts still defer uploads. A single low-rate cache reader can
    // proceed only after all writer, index, memory and loop checks above.
    if (os.availableParallelism()<4) return {state:'limited'};
    return {state:'healthy'};
  }
  samplePublicationMemory(at) {
    if (this.automaticMemoryPending || this.automaticMemory && at - this.automaticMemory.at < 5000) return;
    this.automaticMemoryPending = Promise.resolve().then(()=>this.media.idlePolicy?.resources())
      .then(value=>{ this.automaticMemory={at:this.now(),bytes:value?.available}; },
        ()=>{ this.automaticMemory={at:this.now(),bytes:undefined}; })
      .finally(()=>{ this.automaticMemoryPending=null; });
  }

  async context() {
    const known=this.encoderSource===this.media.exportEncoder;
    const at=this.now(),base={recordingCount:0,recordingState:'observing',recordingHealthy:false,
      recordingWriteHealthy:false,hardwareAvailable:known&&this.hardwareAvailable===true,softwareAvailable:known&&this.softwareAvailable===true,sourceReady:false,foreground:this.closed||!!this.blocked()};
    if(this.closed)return base;
    base.loopDelayMs=this.loopDelay();
    const sessions=this.store.all(liveSessions),rooms=this.recorder.rooms.filter(room=>room.recording);
    base.recordingCount=Math.max(sessions.length,rooms.length);
    if(sessions.length!==1||rooms.length!==1)return base;
    const session=sessions[0],room=rooms[0];
    if(!this.matches(session,room))return base;
    base.sessionId=session.id;base.recordingIdentity=session.id;
    Object.assign(base,this.writer(session,room,at));
    if(!base.recordingHealthy||!base.recordingWriteHealthy||base.foreground||base.ingestLagMs>15000||base.loopDelayMs>250||!['darwin','win32'].includes(this.platform))return base;
    if(base.hardwareAvailable||base.softwareAvailable||known&&this.probeSession===session.id)return base;
    // Probe hardware only on a healthy, powered device. The shared resource
    // sampler and Media cache bound the cost, including unavailable hardware.
    const resource=await this.resources();
    const windows=this.platform==='win32';
    const wait=reason=>({...base,resourceWait:reason});
    if(!resource?.supported)return wait(resource?.reason||'resources-unavailable');
    if(!finite(resource.sampledAt)||this.now()-resource.sampledAt>30000||resource.sampledAt>this.now()+1000)return wait('resources-stale');
    if(resource.acPower!==true||resource.lowPowerMode!==false)return wait('power-saving');
    if(smallLiveDevice(resource))return wait('small-device');
    if(limitedLiveDevice(resource)&&resource.cpuUsage>.45)return wait('cpu-busy');
    if(windows){
      if(!windowsLoadReady(resource))return wait('cpu-observation');
      if(resource.cpuUsage>.6||base.ingestLagMs>5000)return wait('cpu-busy');
    }else{
      if(resource.source==='macos-native'&&!measuredLoad(resource))return wait('cpu-observation');
      if(resource.thermal==='serious'||resource.thermal==='critical')return wait('thermal-pressure');
      if(resource.thermal!=='nominal'){
        const reason=warmHardwareWait(resource);
        if(reason)return wait(reason);
      }
      if(resource.cpuUsage>.7)return wait('cpu-busy');
    }
    if(!finite(resource.availableMemoryBytes)||resource.availableMemoryBytes<minimumLiveMemory(resource.totalMemoryBytes,windows))return wait('memory-pressure');
    // An absent GPU does not prove that the bundled software encoder works.
    // Coalesce simultaneous polls, including the tiny one-thread CPU trial.
    this.probing??=Promise.resolve().then(async()=>{
      const mode=this.media.liveEncoderMode?await this.media.liveEncoderMode():
        await this.media.liveHardwareAvailable?.()===true?'hardware':null;
      this.hardwareAvailable=mode==='hardware';
      this.softwareAvailable=mode==='software';
      this.encoderSource=this.media.exportEncoder;
      this.probeSession=session.id;
    }).finally(()=>{this.probing=null;});
    await this.probing;
    // Native sampling and the first tiny encoder probe may take time. Admission
    // must use the writer/index state after those awaits, never the old snapshot.
    const fresh=await this.context();
    fresh.loopDelayMs=Math.max(base.loopDelayMs||0,fresh.loopDelayMs||0);
    return fresh;
  }
  close(){this.closed=true;this.monitor?.disable();this.monitor=null;this.progress.clear();this.backlog.clear();}
}

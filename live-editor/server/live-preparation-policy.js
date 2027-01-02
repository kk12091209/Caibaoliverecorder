import {checkWriterSample} from './live-writer-sample.js';
import { canObserveRest, checkRestCommit, noteRestIncident, observeRest } from './live-idle-recovery.js';
import { GiB, limitedLiveDevice, liveSystemResources, measuredLoad, minimumLiveMemory, smallLiveDevice, warmHardwareWait } from './live-system-resources.js';
import { beginRecoveryTrial, confirmRecoveryProgress, deferRecoveryTrial, noteRecoveryIncident, parkedLoop, recoveryTrial, observeRecoveryTrial } from './live-loop-recovery.js';
import { watchIdleStall, pollIdleWriter, verifyIdleStall, recentCommit } from './live-write-observation.js';
import { LiveHardwarePacing } from './live-hardware-pacing.js';
import { liveBlockSeconds } from './render-live-state.js';
import { catchUpPressure, LivePreparationFeedback, observePacedBlock,
  openingPressure, openingTrial, trialFailure } from './live-preparation-feedback.js';

// Only a separate recorder clock can prove that the original stream kept
// advancing while the editor and the index were briefly slow together.
function canCheckWriter(c,at) {
  return c.recordingState==='healthy'&&c.recordingWriteHealthy===true&&c.ingestLagMs===0&&
    c.writerSource!=null&&Number.isFinite(c.writerAdvancedAt)&&c.writerAdvancedAt>=0&&
    c.writerAdvancedAt<=at&&at-c.writerAdvancedAt<=1000&&
    Number.isFinite(c.sourceSeconds)&&c.sourceSeconds>=0&&
    Number.isFinite(c.writeLatencyMs)&&c.writeLatencyMs>=0&&c.writeLatencyMs<=100&&
    Number.isFinite(c.indexWriteLatencyMs)&&c.indexWriteLatencyMs>=0&&c.indexWriteLatencyMs<=400&&
    Number.isFinite(c.loopDelayMs)&&c.loopDelayMs>=0;
}

// A metadata check or an existing cache hit cannot establish an encoder
// baseline. This also keeps startup recovery on its longer observation path.
function canRetryWrite(state,c){
  return state.failures===3&&state.recovery?.write&&state.published?.source!=null&&state.published.source===c?.writerSource&&
    state.published.generation===c.generation;
}

export class LivePreparationPolicy {
  constructor({now=Date.now,resources=liveSystemResources({now}),windowMs=60000,budgetMs=18000,
    healthyMs=30000,sampleMaxAgeMs=30000,tailSeconds=90,adaptive=true}={}) {
    if(!(windowMs>0&&budgetMs>0&&budgetMs<=windowMs&&healthyMs>=0&&sampleMaxAgeMs>0))throw new Error('Invalid live preparation budget');
    Object.assign(this,{now,resources,windowMs,budgetMs,healthyMs,sampleMaxAgeMs,tailSeconds});
    this.adaptive=adaptive&&budgetMs===18000&&windowMs===60000;
    this.nextCatchUpAt=0;
    this.sessions=new Map();this.history=[];this.active=null;this.grant=null;this.nextStartAt=0;this.lastNow=-Infinity;this.evaluation=0;
  }
  state(identity) {
    let state=this.sessions.get(identity);
    if(!state){state={feedback:new LivePreparationFeedback(),hardware:new LiveHardwarePacing(),healthySince:null,failures:0,cooldownUntil:0,fault:null,disabled:false};this.sessions.set(identity,state);}
    while(this.sessions.size>16)this.sessions.delete(this.sessions.keys().next().value);
    return state;
  }
  used(at=this.now()) {
    this.history=this.history.filter(interval=>interval.end>at-this.windowMs);
    return this.history.reduce((sum,interval)=>sum+Math.max(0,Math.min(at,interval.end)-Math.max(at-this.windowMs,interval.start)),0)+
      (this.active?Math.max(0,at-Math.max(at-this.windowMs,this.active.startedAt)):0);
  }
  fault(state,reason,at,context) {
    if(this.adaptive)noteRestIncident(state,reason,context,at,this.active);
    noteRecoveryIncident(state,reason,context,at);
    if(state.recovery===false&&state.disabled)state.haltedBy=reason;
    state.stallRecheck=null;
    state.healthySince=null;
    if(state.idleCheck?.renewed&&!this.active){
      state.feedback.reset();state.fault=reason;
      state.cooldownUntil=Math.max(state.cooldownUntil,at+60000);
      return;
    }
    const loopHold=reason==='event-loop-pressure'&&parkedLoop(state,context);
    if(state.fault){
      if(state.disabled&&(state.recovery?.write||loopHold))state.cooldownUntil=Math.max(state.cooldownUntil,at+300000);
      return;
    }
    const observation=state.feedback.observedMs,processed=state.feedback.productiveSeconds;
    // Repeated stalls during the same hold reset its full deadline. Never
    // count past the three incidents while waiting for proof of recovery.
    const parked=this.adaptive&&(loopHold||!this.active&&(canRetryWrite(state,context)||canObserveRest(state,context)));
    if(parked)state.feedback.reset();
    else {
      // A provisional idle incident cannot replace older committed debt.
      const tracked=state.idleCheck?undefined:!state.trialTried&&state.failures<2?context:null;
      state.feedback.fault(reason,tracked,at);
      state.failures++;
    }
    state.fault=reason;
    state.cooldownUntil=Math.max(state.cooldownUntil,at+[60000,120000,300000][Math.min(2,state.failures-1)]);
    if(state.failures>=3){state.disabled=true;state.disabledBy??=reason;}
    if(['recording-write-pressure','index-pressure','event-loop-pressure'].includes(reason))
      return {at:context.sourceSeconds,write:context.writeLatencyMs,index:context.indexWriteLatencyMs,loop:context.loopDelayMs,
        stage:context.indexWriteStage,stageMs:context.indexStageMs,database:context.databaseWait,
        active:!!this.active,observation,processed,failures:state.failures};
  }
  async evaluate(context={}) {
    const revision=++this.evaluation,at=this.now(),identity=String(context.recordingIdentity||context.sessionId||'');
    this.grant=null;
    let delivery;
    const result=(reason,{allowed=false,urgent=false,retryAfterMs=null}={})=>{
      if((this.active?.loopTrial||this.active?.writeTrial)&&reason!=='already-processing')urgent=true;
      if(urgent&&(this.active?.startupTrial||this.active?.loopTrial||this.active?.writeTrial)){
        this.active.trialReason??=reason;
        this.active.lastDelay??={loop:context.loopDelayMs,write:context.writeLatencyMs,index:context.indexWriteLatencyMs};
        this.active.proof=null;
      }
      return {allowed,reason,urgent,retryAfterMs,tailSeconds:this.tailSeconds,
        ...(delivery==='resolved'?{writerConfirmed:true}:{}),
        budgetMs:this.active?.budgetMs??this.budgetMs,usedMs:this.used(this.now())};
    };
    if(at<this.lastNow){
      this.lastNow=at;this.nextCatchUpAt=this.nextStartAt=at+this.windowMs;
      for(const state of this.sessions.values()){state.healthySince=null;state.opening=null;state.feedback.reset();}
      return result('clock-changed',{urgent:!!this.active,retryAfterMs:this.windowMs});
    }
    this.lastNow=at;
    if(!identity||context.recordingCount!==1){
      for(const state of this.sessions.values()){state.opening=null;state.feedback.reset();}
      return result('single-recording-required',{urgent:!!this.active});
    }
    const state=this.state(identity);
    state.firstSeen??=at;
    if(state.recovery&&(context.writerSource!==state.recovery.source||context.generation!==state.recovery.generation)){
      state.recovery=false;state.haltedBy='recording-changed';
    }
    state.feedback.confirmCharge(context,at);
    checkRestCommit(state,context,at);
    confirmRecoveryProgress(state.recovery,context,at);
    if(state.recovery?.separate&&!state.recovery.isolated){
      state.recovery=false;state.haltedBy='io-confirmation';
    }
    if(state.opening&&(state.opening.source!==context.writerSource||state.opening.generation!==context.generation||
       context.softwareAvailable!==true||context.hardwareAvailable))state.opening=null;
    if(this.active&&(this.active.identity!==identity||this.active.writerSource!==undefined&&
      context.writerSource!==undefined&&this.active.writerSource!==context.writerSource)){
      state.feedback.reset();
      return result('recording-changed',{urgent:true});
    }
    const feedback=state.feedback;
    const unsafe=(reason)=>{
      // Severe stops also count in the report. Base jobs already have
      // the incident cooldown and must not pay a second penalty for it.
      if(this.active)this.active.safetyStop=true;
      if(this.active?.catchUp)this.active.pressure=true;
      state.opening=this.adaptive&&!this.active?openingPressure(state,context,reason,at,this.tailSeconds):null;
      state.idleCheck=this.adaptive&&!this.active&&!state.stallRecheck?
        watchIdleStall(state,context,at,revision,this.history.at(-1)?.end??-Infinity,reason):null;
      if(this.active?.loopTrial||this.active?.writeTrial)this.active.trialReason??=reason;
      const incident=this.fault(state,reason,this.now(),context);
      const stopped=state.disabled&&!state.opening&&!state.idleCheck;
      const waiting=stopped&&this.adaptive&&(canRetryWrite(state,context)||canObserveRest(state,context));
      const decision=stopped&&!waiting ? result('disabled-for-recording',{urgent:true}) :
        result(reason,{urgent:true,retryAfterMs:Math.max(0,state.cooldownUntil-this.now())});
      if(stopped)decision.disabledBy=state.disabledBy;
      if(stopped&&state.haltedBy)decision.haltedBy=state.haltedBy;
      if(incident)decision.incident=incident;
      return decision;
    };
    if(context.recordingState==='observing'||context.recordingHealthy===undefined){feedback.reset();state.healthySince=null;return result('recording-observation',{urgent:!!this.active,retryAfterMs:1000});}
    if(context.recordingHealthy!==true){state.awaitingWriter=null;return unsafe('recording-unhealthy');}
    if(this.adaptive)delivery=checkWriterSample(state,context,at,!!this.active);
    if(delivery==='waiting'){
      // Revoke the grant immediately and require an entirely new health
      // observation. The delay alone isn't proof of a failed append.
      state.healthySince=null;feedback.reset();
      return result('recording-observation',{urgent:true,retryAfterMs:1000});
    }
    if(delivery==='unconfirmed')return unsafe('recording-unhealthy');
    if(delivery==='slow')context={...context,recordingWriteHealthy:false,
      writeLatencyMs:Math.max(context.writeLatencyMs,context.ioProgress.slowMs)};
    if(context.recordingWriteHealthy===false){
      // The hard write gate combines both writers. Only attribute a stall
      // to indexing alone when the original stream has its own good sample.
      const indexOnly=Number.isFinite(context.writeLatencyMs)&&context.writeLatencyMs>=0&&context.writeLatencyMs<=500&&
        Number.isFinite(context.indexWriteLatencyMs)&&context.indexWriteLatencyMs>500;
      return unsafe(indexOnly?'index-pressure':'recording-write-pressure');
    }
    if(Number.isFinite(context.ingestLagMs)&&context.ingestLagMs>15000)return unsafe('ingest-behind');
    const pending=state.stallRecheck;
    if(pending){
      // Nothing can start on a provisional reading. The same writer must
      // advance both bytes and media, and the index must seal a later time.
      if(this.active||at<pending.at||at-pending.at>5000||!canCheckWriter(context,at)||
        context.writerSource!==pending.source||context.generation!==pending.generation||
        context.sourceSeconds<pending.seconds||context.loopDelayMs>250)return unsafe('event-loop-pressure');
      // A joint editor/index delay while already resting gets just one
      // additional poll. It must confirm *both* clocks on the same source.
      if(pending.duringHold&&(revision!==pending.revision+1||at-pending.at>2500||
         context.indexPending!==false||!recentCommit(context,at)||context.ioSettledAt<=pending.at||
         context.writerAdvancedAt<=pending.at||context.sourceSeconds<=pending.seconds||
         context.indexWriteLatencyMs>150||context.loopDelayMs>100))return unsafe('event-loop-pressure');
      if(context.writerAdvancedAt<=pending.at||context.sourceSeconds===pending.seconds||
        context.indexWriteLatencyMs>150||context.loopDelayMs>100)
        return result('event-loop-pressure',{retryAfterMs:1000});
      state.stallRecheck=null;
    }
    if(Number.isFinite(context.loopDelayMs)&&context.loopDelayMs>250){
      // A repeated stall or one during work keeps the full incident policy.
      const isolated=!this.active&&context.loopDelayMs<=500&&context.recordingState==='healthy'&&
        context.recordingWriteHealthy===true&&context.ingestLagMs===0&&
        Number.isFinite(context.writeLatencyMs)&&context.writeLatencyMs>=0&&context.writeLatencyMs<=100&&
        Number.isFinite(context.indexWriteLatencyMs)&&context.indexWriteLatencyMs>=0&&
        at-(state.lastStallAt??-Infinity)>=30000;
      state.lastStallAt=at;feedback.reset();
      if(!isolated)return unsafe('event-loop-pressure');
      state.healthySince=null;
      if(context.indexWriteLatencyMs>150){
        const duringHold=!context.foreground&&this.adaptive&&at<state.cooldownUntil&&state.recovery?.write&&
          state.software===false&&context.hardwareAvailable===true&&context.indexPending===false&&
          context.writerSource===state.published?.source&&context.generation===state.published?.generation&&
          context.writeLatencyMs<=60&&recentCommit(context,at)&&at-(this.history.at(-1)?.end??-Infinity)>=10000;
        if(!(context.foreground===true||duringHold)||state.disabled||!canCheckWriter(context,at))
          return unsafe('event-loop-pressure');
        state.stallRecheck={at,source:context.writerSource,generation:context.generation,seconds:context.sourceSeconds,
          duringHold,revision};
        return result('event-loop-pressure',{retryAfterMs:1000});
      }
      state.resumeAt=at+Math.max(this.healthyMs,5000);
      return result('event-loop-pressure',{retryAfterMs:state.resumeAt-at});
    }
    pollIdleWriter(state,context,at,revision);
    if(context.foreground){
      if(state.opening)state.opening.window=null;
      if(this.adaptive&&state.recovery?.write&&!state.disabled&&!state.fault)feedback.observePriority(context,at);
      else feedback.reset();
      return result('foreground',{urgent:!!this.active,retryAfterMs:1000});
    }
    const software=context.hardwareAvailable!==true&&context.softwareAvailable===true;
    if(context.hardwareAvailable!==true&&!software){state.healthySince=null;return result(context.resourceWait||'hardware-unavailable',{urgent:!!this.active});}
    if(state.software!==software){
      state.software=software;state.healthySince=null;feedback.reset();
      if(this.active)return result('encoder-changed',{urgent:true});
    }
    let resource;
    try{resource=await this.resources();}catch{state.healthySince=null;return result('resources-unavailable',{urgent:!!this.active});}
    if(revision!==this.evaluation)return result('superseded',{retryAfterMs:1000});
    const checked=this.now();
    // Budget the grant from the writer snapshot, including any async power
    // check. A slow system helper must never refresh an old writer decision.
    const writerAt=context.writerCheckedAt??at;
    if(!Number.isFinite(writerAt)||writerAt>checked||checked-writerAt>1000){
      feedback.reset();
      return result('recording-observation',{urgent:!!this.active,retryAfterMs:1000});
    }
    if(!resource?.supported||!Number.isFinite(resource.sampledAt)||resource.sampledAt>checked+1000||checked-resource.sampledAt>this.sampleMaxAgeMs){
      state.healthySince=null;return result(resource?.reason||'resources-stale',{urgent:!!this.active});
    }
    if(resource.acPower!==true||resource.lowPowerMode!==false){state.healthySince=null;return result('power-saving',{urgent:!!this.active});}
    const windows=resource.source==='windows-native',small=limitedLiveDevice(resource);
    if(smallLiveDevice(resource)){state.healthySince=null;return result('small-device',{urgent:!!this.active});}
    if((windows||resource.source==='macos-native'||software)&&!measuredLoad(resource)){state.healthySince=null;return result('cpu-observation',{urgent:!!this.active,retryAfterMs:10000});}
    if(windows&&context.ingestLagMs>5000)return unsafe('ingest-behind');
    if(resource.cpuUsage>.9&&this.active)return unsafe('cpu-pressure');
    if(!windows&&!['nominal','fair','serious','critical'].includes(resource.thermal)){state.healthySince=null;return result('thermal-unavailable',{urgent:!!this.active});}
    if(resource.thermal==='serious'||resource.thermal==='critical')return unsafe('thermal-pressure');
    if(!Number.isFinite(resource.availableMemoryBytes)) {state.healthySince=null;return result('memory-unavailable',{urgent:!!this.active});}
    if(resource.availableMemoryBytes<minimumLiveMemory(resource.totalMemoryBytes,windows))return unsafe('memory-pressure');
    // Start with ample headroom. Once a job is running its own CPU cost is
    // included in the next sample, so use a separate stop threshold. Losing
    // headroom yields the worker without counting a recorder failure.
    const pause=(reason,urgent=true)=>{
      if(state.opening?.window)state.opening.window.quiet=null;
      if(this.active?.startupTrial)urgent=true;
      // Keep the writer's initial 30 s observation. A transient index/CPU
      // spike asks for another 5 s of headroom, not a brand-new recording.
      if(this.active){
        this.active.proof=null;
        if(urgent)this.active.pressure=true;
      }
      // The CPU reading averages the last 10 s and may include the job that
      // just ended. An idle poll can still prove the writer is advancing.
      // Keep the verified queue, never the grant. The normal pause and a
      // fresh, stricter load check still apply before every acceleration.
      const recentHardware=!software&&this.adaptive&&resource.thermal==='fair'&&
        state.hardware.window&&feedback.units>0;
      const idleLoad=!this.active&&state.healthySince!==null&&(feedback.pending>0||recentHardware)&&
        reason==='cpu-busy'&&resource.cpuUsage<=.5&&resource.availableMemoryBytes>=3.5*GiB;
      if(idleLoad){
        // A ten-second CPU sample may still cover the previous encode.
        // Wait for a new low reading. Persistent load discards the bonus.
        if(checked-feedback.lastCompleted>12000)feedback.sustained=0;
        feedback.indexRecheck=null;
        feedback.observe(context,checked,resource);
      }else if(software&&!this.active&&reason==='index-pressure')feedback.pauseIndex(context,checked);
      else if(this.adaptive&&reason==='cpu-busy'&&!this.active&&state.recovery?.write&&!state.disabled&&!state.fault)
        feedback.observePriority(context,checked);
      else feedback.clearWork();
      state.resumeAt=checked+5000;
      return result(reason,{urgent:urgent&&!!this.active,retryAfterMs:5000});
    };
    let tempered=null;
    const hardware=state.hardware;
    const monitored=this.adaptive&&!software&&resource.source==='macos-native';
    const hold=monitored?hardware.observe(context,resource,checked,revision):'recording-observation';
    if(this.active?.tempered){
      const stop=hardware.check(this.active,hold,checked);
      if(stop)return pause(stop);
    }
    if(this.active?.catchUp||this.active?.startupTrial||this.active?.tempered){
      const pressure=catchUpPressure(context,resource,checked,this.active);
      if(pressure)return pause(pressure);
    }
    const warm=!windows&&resource.thermal==='fair';
    if(software){
      if(warm)return pause('thermal-warm');
      if(resource.availableMemoryBytes<3*GiB)return pause('memory-pressure');
      if(context.recordingWriteHealthy!==true||!Number.isFinite(context.writeLatencyMs)||context.writeLatencyMs>150)
        return pause('recording-write-pressure');
      if(!Number.isFinite(context.loopDelayMs)||context.loopDelayMs>200)return pause('event-loop-pressure');
      if(!Number.isFinite(context.ingestLagMs)||context.ingestLagMs>2000)return pause('ingest-behind');
      if(!Number.isFinite(context.indexWriteLatencyMs)||context.indexWriteLatencyMs>400)return pause('index-pressure');
      if(resource.cpuUsage>(this.active ? .78 : small ? .25 : .35))return pause('cpu-busy');
      // A single slow index fsync can coincide with a healthy, advancing
      // writer. Defer new work immediately. A second slow sample stops it.
      if(context.indexWriteLatencyMs>150||context.loopDelayMs>100){
        state.slowSince??=checked;
        return pause(context.indexWriteLatencyMs>150?'index-pressure':'event-loop-pressure',checked-state.slowSince>=750);
      }
      state.slowSince=null;
    }else if(warm){
      if(!this.active){
        const reason=warmHardwareWait(resource);
        if(reason==='cpu-busy'&&monitored&&!state.disabled&&!state.fault&&!hold){
          const rest=Math.min(this.nextStartAt,this.nextCatchUpAt)-checked;
          // This sample includes our own last block. Preserve the original
          // debt, and recheck after it, without restarting a 5 s timer on
          // every poll of the same counters. No work may start here.
          if(rest>0&&hardware.overlaps(feedback,this.history.at(-1),resource)){
            feedback.observe(context,checked,resource);
            return {...result('work-budget',{retryAfterMs:Math.ceil(rest)}),overlap:true};
          }
          tempered=hardware.offer(context,resource,checked,feedback,small);
        }
        if(reason&&!tempered)return pause(reason);
      }else if(resource.availableMemoryBytes<3*GiB)return pause('memory-pressure');
      else if(resource.cpuUsage>.78)return pause('cpu-busy');
    }else if(small&&resource.cpuUsage>(this.active ? .78 : .45)){
      return pause('cpu-busy');
    }else if(Number.isFinite(resource.cpuUsage)&&resource.cpuUsage>(windows ? .60 : .70)){
      return pause('cpu-busy',false);
    }
    state.fault=null;
    const verifiedIdle=verifyIdleStall(state,context,resource,checked,revision);
    if(state.idleCheck||verifiedIdle){
      state.healthySince=null;
      return {...result('recovery-cooldown',{retryAfterMs:Math.max(1000,state.cooldownUntil-checked)}),
        ...(verifiedIdle==='loop'?{verifiedLoop:true}:verifiedIdle?{verifiedIdle:true,verifiedPending:verifiedIdle==='pending'}:{})};
    }
    let restart=null,trial=null;
    if(state.disabled){
      if(this.active?.loopTrial||this.active?.writeTrial){
        if(!observeRecoveryTrial(this.active,context,resource,checked)||checked-this.active.startedAt>=20000){
          this.active.trialReason??='trial-timeout';
          return pause('disabled-for-recording');
        }
        return result('already-processing',{retryAfterMs:1000});
      }
      if(this.active?.startupTrial){
        observePacedBlock(this.active,context,resource,checked);
        if(!this.active.proof||checked-this.active.startedAt>=20000)return pause('disabled-for-recording');
        return result('already-processing',{retryAfterMs:1000});
      }
      const eligible=state.recovery?.write?canRetryWrite(state,context):!!state.recovery;
      const recovery=this.adaptive&&(eligible&&(!state.trialTried||state.recovery?.repeat)&&state.recovery||
        !this.active&&observeRest(state,context,resource,checked,revision));
      const opening=software&&state.opening;
      if(state.failures!==3||(!opening&&!recovery))
        return {...result('disabled-for-recording',{urgent:!!this.active}),disabledBy:state.disabledBy,haltedBy:state.haltedBy};
      if(checked>=state.cooldownUntil){
        if(recovery)trial=recoveryTrial(recovery,context,resource,checked,revision,software);
        else restart=openingTrial(opening,context,resource,checked,revision);
      }
      if(!restart&&!trial)return {...result('recovery-cooldown',{retryAfterMs:Math.max(1000,state.cooldownUntil-checked)}),
        disabledBy:state.disabledBy,observing:checked>=state.cooldownUntil?recovery?.wait:undefined,
        ...(recovery?.write?{writeRecovery:checked<state.cooldownUntil?'cooldown':'observing'}:{})};
      state.healthySince=trial?recovery.window.start:opening.window.quiet;
    }
    if(checked<state.cooldownUntil){state.healthySince=null;return result('recovery-cooldown',{retryAfterMs:state.cooldownUntil-checked});}
    if(state.healthySince===null){state.healthySince=checked;feedback.reset();}
    if(this.active)feedback.indexRecheck=null;
    feedback.observe(context,checked,resource);
    if(checked-state.healthySince<this.healthyMs)return result('health-observation',{retryAfterMs:this.healthyMs-(checked-state.healthySince)});
    if(!this.active&&checked<feedback.baseAfter)return result('recovery-cooldown',{retryAfterMs:feedback.baseAfter-checked});
    if(!this.active&&checked<state.resumeAt)return result('health-observation',{retryAfterMs:state.resumeAt-checked});
    if(this.active){
      if(this.active.proof){
        observePacedBlock(this.active,context,resource,checked);
        if(!software&&this.active.shortened&&!this.active.proof)return pause('recording-observation');
      }
      return result('already-processing',{retryAfterMs:1000});
    }
    // A single live worker reads sealed media at a bounded rate. Keep the
    // original picture, cadence and cache profile. Large inputs can wait.
    const pace=software?{mode:'software',readRate:small?1:resource.cores<8?1.5:2.5,
      maxPixels:small||resource.cores<8?1280*720:1920*1080}:
      small||warm?{mode:'hardware',readRate:small?2:4,maxPixels:1920*1080}:null;
    // Keep the same hardware grid across cool/warm transitions. A short
    // job can finish and publish before the recorder is stopped.
    const blockSeconds=liveBlockSeconds(pace,60,measuredLoad(resource));
    if(context.sourceReady!==true||context.sourceSeconds<this.tailSeconds+blockSeconds)
      return result('source-not-ready',{retryAfterMs:1000});
    const last=this.history.at(-1);
    // Step back through the normal rate before returning to 6x.
    const catchUp=!tempered&&!restart&&!trial&&!(warm&&last?.tempered)&&this.adaptive&&feedback.canCatchUp(context,resource,checked,{software,small});
    // Neither the last nor the next grant can borrow a larger allowance
    // from its neighbour. A shrinking backlog or rising load reinstates
    // the longer rest before the next block, even after a fast success.
    const proof=trial||restart||(catchUp?feedback.pacingProof(context,resource,checked,software):null);
    const standard=catchUp?(small?20000:software||warm?22000:24000):this.budgetMs;
    const budgetMs=standard+(proof?.bonus||tempered?.bonus||0);
    const used=this.used(checked);
    const repay=last&&(last.shortened||last.tempered||tempered)?last.start+(last.end-last.start)*this.windowMs/budgetMs:0;
    const notBefore=catchUp||tempered?Math.max(this.nextCatchUpAt,repay):this.nextStartAt;
    if(checked<notBefore||used>=budgetMs){
      const windowWait=used>=budgetMs?Math.max(1000,(this.history[0]?.start??checked)+this.windowMs-checked+1000):0;
      return {...result('work-budget',{retryAfterMs:Math.max(1000,notBefore-checked,windowWait)}),budgetMs};
    }
    const damped=!software&&(trial||state.trialTried&&feedback.baseStrikes);
    const selected=damped?{mode:'hardware',readRate:2,maxPixels:1920*1080}:
      tempered?{...pace,readRate:tempered.readRate}:feedback.pace(pace,catchUp,!!restart||!!trial);
    const shortened=!!proof?.bonus;
    this.grant={identity,at:writerAt,writerSource:context.writerSource,generation:context.generation,notBefore,blockSeconds,budgetMs,catchUp,small,
      thermal:resource.thermal,proof,shortened,startupTrial:!!restart,loopTrial:!!trial&&!trial.write,writeTrial:!!trial?.write,tempered,startSeconds:context.sourceSeconds};
    return {...result('ready',{allowed:true,retryAfterMs:0}),blockSeconds,budgetMs,
      ...(catchUp?{catchUp:true}:{}),...(tempered?{tempered:true}:{}),...(selected?{pace:selected}:{})};
  }
  start(identity) {
    const at=this.now(),grant=this.grant;identity=String(identity);
    if(this.active||!grant||grant.identity!==identity||at<grant.at||at-grant.at>1000||
      at<grant.notBefore||this.used(at)>=grant.budgetMs)return null;
    if(grant.tempered&&at>grant.tempered.expires)return null;
    if((grant.loopTrial||grant.writeTrial)&&at>grant.proof.expires)return null;
    if((grant.shortened||grant.startupTrial)&&
       (at-grant.proof.writerAt>1000||at-grant.proof.indexAt>3000||at-grant.proof.cpuAt>12000))return null;
    const state=this.state(identity);
    state.attempted=true;state.opening=null;
    const token={...grant,startedAt:at};
    if(token.writeTrial&&state.writeResumed)token.attempt=2;
    if(grant.loopTrial||grant.writeTrial||grant.startupTrial)beginRecoveryTrial(state,token);
    this.active=token;this.grant=null;return token;
  }
  published(state,token,at){
    const last=state.published;
    const same=last&&last.source===token.writerSource&&last.generation===token.generation;
    const count=state.software?0:same?last.count+1:1;
    state.published={source:token.writerSource,generation:token.generation,at,count};
  }
  finish(token,{outcome='success',elapsedMs,completedSeconds,pendingSeconds,reason}={}) {
    if(!token||token!==this.active)return false;
    const at=this.now(),duration=Math.max(0,at-token.startedAt,Number.isFinite(elapsedMs)?elapsedMs:0);
    this.active=null;this.grant=null;
    this.history.push({start:at-duration,end:at,shortened:token.shortened,tempered:!!token.tempered});
    // A block may exceed its allowance; charge every millisecond, including
    // cancellation, and repay the overrun through rest rather than redoing it.
    this.nextStartAt=Math.max(this.nextStartAt,at,token.startedAt+duration*this.windowMs/this.budgetMs);
    const state=this.state(token.identity);
    state.hardware.finish(token,at,outcome,completedSeconds,pendingSeconds,duration);
    if(token.startupTrial||token.loopTrial||token.writeTrial){
      // The stop stays latched during the trial. Only one whole published
      // block can retire one incident. Resume at the full base rest.
      token.trialReason=trialFailure(token,at,duration,completedSeconds,pendingSeconds,outcome,reason);
      if(!token.trialReason&&state.disabled&&state.failures===3&&!state.fault){
        state.disabled=false;state.disabledBy=null;state.haltedBy=null;state.failures--;state.healthySince=null;
        state.feedback.recoverTrial(token);token.recovered=true;
        this.published(state,token,at);
        if(token.writeTrial){
          state.restGuard=null;
          state.writeResumed={source:token.writerSource,generation:token.generation,
            count:state.published.count,second:!!state.writeResumed};
        }
      }else{
        token.trialReason??='recording-unhealthy';
        deferRecoveryTrial(state,token,at);
      }
      this.nextCatchUpAt=this.nextStartAt;this.used(at);return true;
    }
    if(outcome==='success'&&!state.disabled&&!state.fault){
      if(completedSeconds===token.blockSeconds&&Number.isFinite(pendingSeconds)&&pendingSeconds>=0)
        this.published(state,token,at);
      if(state.feedback.finish(at,completedSeconds,pendingSeconds,token,duration)){
        state.failures--;token.verifiedRecovery=true;
        // Once *all* transient strikes have been earned back, a later
        // incident starts its own history. A spent trial stays spent.
        if(!state.failures&&!state.trialTried){state.recovery=null;state.haltedBy=null;state.restGuard=null;}
      }
    }else{
      state.feedback.clearWork();
      if(token.pressure&&outcome==='interrupted')state.feedback.interrupted(at,token);
    }
    // If pressure returns, the full base rest applies even to a fast unit.
    this.nextCatchUpAt=(token.catchUp||token.tempered)&&state.feedback.units?
      Math.max(at,token.startedAt+duration*this.windowMs/token.budgetMs):this.nextStartAt;
    if(outcome==='failure')this.fault(state,'processing-failed',at);
    this.used(at);return true;
  }
}

import { GiB, measuredLoad, within } from './live-system-resources.js';
import { recentCommit, observeCommits, confirmedAfter, remoteReceipt } from './live-write-observation.js';

// Only a bounded, editor-only delay can extend an existing loop hold.
// Old output counters cannot prove that a new write has finished.
export function parkedLoop(state,c){
  const track=state.recovery;
  return state.failures===3&&track&&!track.write&&!track.external&&
    track.source===c?.writerSource&&track.generation===c?.generation;
}

// Two disjoint kinds of pressure can only share the stricter write path
// after every previous incident got a new, independent commit. Never mix
// overlapping stalls, a different generation, or an unverified writer.
export function confirmRecoveryProgress(track,c,at){
  const p=track?.pending;
  if(!p)return;
  if(!within(at-p.at,5000)||c.sourceSeconds<p.seconds||c.recordingState!=='healthy'||c.indexPending!==false||
     c.ingestLagMs!==0||c.writerSource!==track.source||c.generation!==track.generation){
    track.pending=null;track.isolated=false;
    return;
  }
  if(confirmedAfter(p,c,at))track.pending=null;
}

function classifyIncident(state,reason,c,at,old){
  const loop=reason==='event-loop-pressure',external=c?.writerAdvancedAt==null;
  const write=reason==='recording-write-pressure'||reason==='index-pressure';
  if((state.trialTried&&!old?.repeat)||(!loop&&!write)||c?.writerSource==null||c.generation==null||
     c.recordingState!=='healthy'||c.ingestLagMs!==0||old&&(old.source!==c.writerSource||
     old.generation!==c.generation||old.external!==external))return false;
  const separate=!!old&&(old.separate||old.write!==write);
  const limit=state.disabled&&!state.trialTried&&!separate?2500:1500;
  const valid=loop
    ? c.recordingWriteHealthy===true&&within(c.writeLatencyMs,150)&&within(c.indexWriteLatencyMs,400)&&
      within(c.loopDelayMs,2000)&&within(c.writerCheckedAt-(c.writerAdvancedAt??c.outputAdvancedAt),(external?2600:1000)+c.loopDelayMs)&&
      (!old?.repeat||c.indexPending===false&&within(c.loopDelayMs,1000)&&within(c.writeLatencyMs,100)&&
        within(c.indexWriteLatencyMs,140)&&recentCommit(c,at))
    : !external&&c.recordingWriteHealthy===false&&c.indexPending===false&&
      within(at-c.writerCheckedAt,1000)&&within(at-c.writerAdvancedAt,2500)&&
      within(c.writeLatencyMs,limit)&&within(c.indexWriteLatencyMs,limit)&&
      Math.max(c.writeLatencyMs,c.indexWriteLatencyMs)>500&&within(c.loopDelayMs,500)&&
      (!state.fault||within(at-old?.since,2500));
  if(!valid)return false;
  // A loop peak can predate the poll. Beyond one second require the
  // independent writes to have finished in the last half-second, with both
  // latency readings already back inside the quiet interval. This cannot
  // reduce the charge, and still requires a new commit after this poll.
  const independent=loop?recentCommit(c,at)&&(c.loopDelayMs<=1000
    ? within(c.writeLatencyMs,80)&&within(c.indexWriteLatencyMs,150)
    : within(at-c.ioSettledAt,500)&&within(c.writeLatencyMs,60)&&within(c.indexWriteLatencyMs,100))
    : within(c.loopDelayMs,100)&&within(c.writeLatencyMs,1500)&&within(c.indexWriteLatencyMs,1500);
  const isolated=independent&&!external&&c.indexPending===false&&c.hardwareAvailable===true&&
    c.writerSource===state.published?.source&&c.generation===state.published?.generation&&
    (!old||old.isolated&&(state.fault?old.lastWrite===write:!old.pending));
  if(separate&&(!isolated||state.trialTried))return false;
  return {source:c.writerSource,generation:c.generation,external,write:write||separate,lastWrite:write,
    separate,isolated,pending:isolated?{at,seconds:c.sourceSeconds}:null,
    repeat:old?.repeat===true,since:state.fault?old.since:at};
}

export function noteRecoveryIncident(state,reason,c,at) {
  if(state.recovery!==false)state.recovery=classifyIncident(state,reason,c,at,state.recovery);
}

// A trial interrupted by a front-end action or an inconclusive CPU
// reading may be attempted again. Never translate a recording fault,
// encoder error, pending write, or change of source into a soft failure.
const transient=new Set(['foreground','cpu-busy','cpu-observation','event-loop-pressure',
  'no-block','trial-timeout','trial-observation','io-confirmation']);

export function beginRecoveryTrial(state,token){
  state.trialTried=true;
  token.separate=token.proof.separate;
  token.resting=token.proof.resting;
  token.measured=false;
  if(!token.loopTrial||token.proof.external){
    if(token.writeTrial)state.restGuard=false;
    state.recovery=false;
    return;
  }
  state.recovery.repeat=true;
  state.recovery.window=null;
  state.loopAttempts=(state.loopAttempts||0)+1;
  token.attempt=state.loopAttempts;
}

export function deferRecoveryTrial(state,token,at){
  if(!token.loopTrial||!state.recovery?.repeat||state.failures!==3||
      !transient.has(token.trialReason)){
    state.recovery=false;
    return;
  }
  // Start a new, fully observed minute AFTER this hold. Keep every second
  // of the work budget debt, including time spent aborting the last trial.
  const delay=[120000,300000,600000,1200000][Math.min(3,state.loopAttempts-1)];
  state.cooldownUntil=Math.max(at+delay,state.cooldownUntil);
  state.recovery.window=null;
  state.healthySince=null;
  token.retryMs=state.cooldownUntil-at;
}

// Both the observation and the active trial use the same recording gates.
// A short index sync may extend observation, never authorize a launch.
function sampleFailure(track,c,r,at,active,settledSync=false) {
  if(track.strong&&(!remoteReceipt(c.ioProgress,at)||!within(at-c.ioProgress.at,2500)||
     c.ioProgress.long>=(track.evidenceSince??track.window?.start)||c.ioProgress.slowAt>=(track.evidenceSince??track.window?.start)))
    return 'io-confirmation';
  const output=c.writerAdvancedAt??c.outputAdvancedAt;
  const cpuLimit=active ? (track.software ? .48 : .58) : (track.software ? .18 : .32);
  const watching=!active&&(track.write||!track.external&&!track.software&&recentCommit(c,at));
  const observedSync=watching&&!track.software&&recentCommit(c,at)&&within(c.writeLatencyMs,60)&&
    c.sourceSeconds>track.window?.last&&output>track.window?.output;
  if((c.writerAdvancedAt==null)!==track.external||c.writerSource!==track.source||c.generation!==track.generation)
    return 'recording-changed';
  if(c.sourceReady!==true||c.recordingState!=='healthy'||c.recordingWriteHealthy!==true||
     !Number.isFinite(c.sourceSeconds)||c.sourceSeconds<0||!within(at-c.writerCheckedAt,1000)||
     !within(at-output,track.external?2600:1000))return 'recording-observation';
  if(c.indexPending!==false||c.ingestLagMs!==0)return 'ingest-behind';
  if(!within(c.writeLatencyMs,watching?150:active?100:80))return 'recording-write-pressure';
  if(!within(c.indexWriteLatencyMs,observedSync||settledSync?400:watching?250:active?140:100))return 'index-pressure';
  if(!within(c.loopDelayMs,active||watching?100:75))return 'event-loop-pressure';
  if(!measuredLoad(r)||!within(at-r.sampledAt,12000))return 'cpu-observation';
  if(r.cpuUsage>cpuLimit)return 'cpu-busy';
  if(!(r.availableMemoryBytes>=Math.max(4*GiB,r.totalMemoryBytes*.25)))return 'memory-pressure';
  if(r.source==='macos-native'&&r.thermal!=='nominal'&&
     (track.external||track.software||r.thermal!=='fair'||active&&!track.write&&!track.requireCommit))
    return 'thermal-warm';
}

export function recoveryTrial(track,c,r,at,revision,software){
  if(track.resting&&(track.observedMs<600000||track.pending||software)){
    track.window=null;track.wait='rest-observation';
    return;
  }
  if(track.separate&&(software||!track.isolated||track.pending)){
    track.window=null;track.wait='io-confirmation';
    return;
  }
  track.software=software;
  const failure=sampleFailure(track,c,r,at,false);
  if(failure){track.window=null;track.wait=failure;return;}
  const output=c.writerAdvancedAt??c.outputAdvancedAt;
  let w=track.window;
  if(!w||w.revision!==revision-1||!within(at-w.checked,2500)||!within(at-w.indexAt,3200)||
    output<w.output||c.sourceSeconds<w.last||r.sampledAt<w.cpuAt||r.cores!==w.cores||
    w.software!==software||w.platform!==r.source){
    w=track.window={start:at,seconds:c.sourceSeconds,firstOutput:output,indexAt:at,
      platform:r.source,cores:r.cores,software};
  }
  track.wait='health-observation';
  if(c.sourceSeconds>w.last)w.indexAt=at;
  Object.assign(w,{last:c.sourceSeconds,output,checked:at,cpuAt:r.sampledAt,revision});
  const span=track.separate||track.strong?120000:60000;
  const committed=!track.external&&observeCommits(w,c,at,span);
  const requireCommit=track.resting||track.separate||!track.write&&(track.repeat||r.thermal==='fair');
  if(c.writeLatencyMs>80||c.indexWriteLatencyMs>100||c.loopDelayMs>75){
    w.quiet=null;
    if(!track.write)w.needCommit=true;
  }else w.quiet??=at;
  if((track.write||requireCommit||w.needCommit)&&(w.quiet==null||at-w.quiet<12000||r.sampledAt<=w.quiet))return;
  if(at-w.start<span||output-w.firstOutput<span-3000||(w.last-w.seconds)*1000<span-3000||r.sampledAt<=w.start)return;
  if((requireCommit||w.needCommit)&&!committed){track.wait='io-confirmation';return;}
  return {source:track.source,generation:c.generation,external:track.external,write:track.write,
    separate:track.separate,resting:track.resting,strong:track.strong,evidenceSince:w.start,independent:committed,requireCommit:requireCommit||!!w.needCommit,commit:w.commit,
    software,platform:r.source,cores:r.cores,checked:at,seconds:w.last,last:w.last,indexAt:w.indexAt,writerAt:output,cpuAt:r.sampledAt,
    expires:Math.min(output+(track.external?2600:1000),w.indexAt+3200,r.sampledAt+12000,
      (requireCommit||w.needCommit)?w.commit+1000:Infinity)};
}

// No two slow polls in a row, at most one second of combined slow syncs and
// no pending confirmation when publishing. The raw recorder must stay fast.
function completedSync(token,c,r,at) {
  const p=token.proof;
  return (token.writeTrial||p.independent)&&!p.software&&!p.awaitIndex&&c.indexWriteLatencyMs>140&&
    within(c.indexWriteLatencyMs,400)&&(p.slowSyncMs||0)+c.indexWriteLatencyMs<=1000&&
    recentCommit(c,at)&&c.ioSettledAt>p.checked&&c.sourceSeconds>p.last&&
    c.writerAdvancedAt>p.writerAt&&within(c.writeLatencyMs,60)&&within(c.loopDelayMs,75)&&r.cpuUsage<=.40;
}

export function observeRecoveryTrial(token,c,r,at){
  const p=token.proof;
  const stop=reason=>{token.trialReason??=reason;return false;};
  if(!p)return stop('recording-observation');
  token.lastCpu=r.cpuUsage;
  const sync=completedSync(token,c,r,at);
  const failure=sampleFailure(p,c,r,at,true,sync);
  if(failure)return stop(failure);
  const output=c.writerAdvancedAt??c.outputAdvancedAt;
  if(r.source!==p.platform||r.cores!==p.cores||!within(at-p.checked,2500)||!within(at-p.indexAt,3200)||
     output<p.writerAt||c.sourceSeconds<p.last||r.sampledAt<p.cpuAt)return stop('clock-changed');
  if(p.awaitIndex){
    if(c.indexWriteLatencyMs>100||!recentCommit(c,at)||c.ioSettledAt<=p.checked||
       c.sourceSeconds<=p.last||output<=p.writerAt)return stop('index-unconfirmed');
    p.awaitIndex=false;
  }
  if(p.requireCommit){
    if(recentCommit(c,at)&&c.ioSettledAt>=p.commit)p.commit=c.ioSettledAt;
    if(!within(at-p.commit,8000))return stop('io-confirmation');
  }
  if(sync){p.slowSyncMs=(p.slowSyncMs||0)+c.indexWriteLatencyMs;p.awaitIndex=true;}
  if(c.sourceSeconds>p.last)p.indexAt=at;
  p.checked=at;p.writerAt=output;p.last=c.sourceSeconds;p.cpuAt=r.sampledAt;
  if(r.sampledAt>=token.startedAt+2000&&output>token.startedAt&&c.sourceSeconds>=p.seconds+2){
    p.measured=true;token.measured=true;
  }
  return true;
}

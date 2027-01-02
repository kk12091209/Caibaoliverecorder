import { acknowledgedCursor, confirmedAfter, observeCommits, remoteReceipt } from './live-write-observation.js';
import { GiB, largeLiveDevice, measuredLoad, within } from './live-system-resources.js';

const responsive=(c,write,index,loop,lag)=>c.recordingState==='healthy'&&c.recordingWriteHealthy===true&&
  within(c.writeLatencyMs,write)&&within(c.indexWriteLatencyMs,index)&&within(c.loopDelayMs,loop)&&within(c.ingestLagMs,lag);

// Extra evidence can age a single bounded strike only before a hard
// stop. It never authorizes a start or changes any grant, pace or budget.
function observedRecovery(f,c,at,r){
  const d=f.charge,q=c.ioProgress;
  if(!d?.confirmed||f.transientFailures!==d.level)return;
  const prev=d.run;
  d.run=null;
  if(c.hardwareAvailable!==true||!remoteReceipt(q,at)||c.writerSource!==d.source||c.generation!==d.generation||
     q.long>=d.at||q.rawLong>=d.at||q.slowAt>=d.at&&q.slowMs>1500){f.charge=null;return;}
  if(!advancingWriter(c,at)||!responsive(c,250,250,100,0)||!measuredLoad(r)||
     !within(at-r.sampledAt,12000)||r.cpuUsage>.4||!within(at-q.at,2500)||
     r.availableMemoryBytes<Math.max(4*GiB,r.totalMemoryBytes*.25))return;
  const fresh=q.commitConfirmed&&responsive(c,100,150,75,0)&&within(at-c.ioSettledAt,1000)&&
    q.writing===null&&q.indexing===null&&acknowledgedCursor(q,prev?.q,d.at);
  if(prev&&within(at-prev.at,2500)&&q.slowAt===prev.q.slowAt&&q.at>=prev.q.at&&
     q.bytes>=prev.q.bytes&&q.media>=prev.q.media&&q.pos>=prev.q.pos&&within(at-prev.ack,4000)&&
     prev.platform===r.source&&prev.cores===r.cores&&r.sampledAt>=prev.cpu){
    d.run=prev;
  }else if(fresh){
    d.run={start:at,initial:q,output:f.productiveSeconds,platform:r.source,cores:r.cores};
  }
  if(d.run)Object.assign(d.run,{at,q,ack:fresh?at:d.run.ack,cpu:r.sampledAt});
}

function paidByVerifiedWork(f,at){
  const w=f.charge?.run;
  return w&&f.transientFailures===f.charge.level&&within(at-w.ack,2000)&&within(at-w.cpu,12000)&&
    w.at-w.start>=120000&&w.q.at-w.initial.at>=117000&&w.q.media-w.initial.media>=117000&&
    w.q.pos>w.initial.pos&&w.q.bytes>w.initial.bytes&&f.productiveSeconds-w.output>=180;
}

// A second clock, independent of the index, advances only after both
// bytes and media time have moved. A stale or missing sample never earns
// a shorter rest. Normal pacing is available without this evidence.
function advancingWriter(c,at) {
  return c.sourceReady===true&&c.writerSource!=null&&within(c.writerAdvancedAt,at)&&at-c.writerAdvancedAt<=1000&&
    Number.isFinite(c.sourceSeconds)&&c.sourceSeconds>=0;
}

function paceRoom(c,r,at,active,large,hardware=false) {
  if(hardware&&(!large||!largeLiveDevice(r)||c.indexPending!==false||!within(at-c.writerCheckedAt,1000)))return false;
  const limit=hardware?(active ? .58 : .28):large?(active ? .50 : .20):(active ? .40 : .15);
  return advancingWriter(c,at)&&measuredLoad(r)&&Number.isFinite(r.totalMemoryBytes)&&
    r.availableMemoryBytes>=Math.max(4*GiB,r.totalMemoryBytes*.25)&&
    within(at-r.sampledAt,12000)&&r.cpuUsage<=limit&&
    (active?responsive(c,80,140,90,0):responsive(c,60,100,65,0));
}

export function observePacedBlock(token,c,r,at) {
  const proof=token.proof;
  if(!proof)return;
  if(!paceRoom(c,r,at,true,proof.large,proof.hardware)||r.cores!==proof.cores||
     (proof.hardware&&(r.source!==proof.platform||r.sampledAt<proof.cpuAt||r.thermal!==token.thermal))||
     c.generation!==proof.generation||c.writerSource!==token.writerSource||
     c.sourceSeconds<(proof.latestSeconds??proof.seconds)||c.writerAdvancedAt<proof.writerAt||
     !within(at-proof.checked,2500)||!within(at-proof.indexAt,3000)){
    token.proof=null;return;
  }
  if(c.sourceSeconds>(proof.latestSeconds??proof.seconds))proof.indexAt=at;
  proof.checked=at;proof.latestSeconds=c.sourceSeconds;proof.writerAt=c.writerAdvancedAt;
  // Use the existing OS readings. The idle sample at grant time cannot
  // establish how the machine performs while FFmpeg is actually working.
  if(r.sampledAt-token.startedAt>=2000&&c.writerAdvancedAt>token.startedAt&&c.sourceSeconds>=proof.seconds+2)
    proof.measured=true;
}

// Before a single sealed block is eligible, original-file and index I/O
// can stall without any background encoder running. Only three such
// opening stalls may lead to ONE probationary block. A later incident,
// a previous grant, a real recorder error or a different input rules it out.
export function openingPressure(state,c,reason,at,tail) {
  if(state.attempted||!state.software||c.softwareAvailable!==true||c.hardwareAvailable||c.foreground||
     !['index-pressure','recording-write-pressure'].includes(reason)||c.recordingState!=='healthy'||
     c.writerSource==null||!within(c.writerAdvancedAt,at)||at-c.writerAdvancedAt>2500||
     !within(c.sourceSeconds,90)||c.sourceSeconds>=tail||!within(at-state.firstSeen,90000)||c.ingestLagMs!==0||
     Math.max(c.writeLatencyMs,c.indexWriteLatencyMs)<=500||
     !within(c.writeLatencyMs,2500)||!within(c.indexWriteLatencyMs,2500)||!within(c.loopDelayMs,250)||
     (state.failures>=3&&!state.fault))return null;
  if(state.failures&&(!state.opening||state.opening.source!==c.writerSource||state.opening.generation!==c.generation))return null;
  return {source:c.writerSource,generation:c.generation};
}

// Start measuring only after the original five-minute cooldown. A clock
// jump or a stalled source cannot substitute for another five minutes of
// independently observed writer AND sealed-index progress.
export function openingTrial(opening,c,r,at,revision) {
  if(!advancingWriter(c,at)||!responsive(c,150,150,100,0)){
    opening.window=null;return null;
  }
  let w=opening.window;
  if(!w||!within(at-w.checked,2500)||c.sourceSeconds<w.lastSeconds||c.writerAdvancedAt<w.lastWriter||
     !within(at-w.advancedAt,3000)){
    w=opening.window={start:at,writer:c.writerAdvancedAt,seconds:c.sourceSeconds,advancedAt:at};
  }
  // A skipped poll (including an unavailable power or CPU sample)
  // cannot count toward the final, uninterrupted quiet interval.
  if(w.revision!==revision-1)w.quiet=null;
  w.revision=revision;
  if(c.sourceSeconds>w.lastSeconds)w.advancedAt=at;
  w.checked=at;w.lastSeconds=c.sourceSeconds;w.lastWriter=c.writerAdvancedAt;
  const large=largeLiveDevice(r);
  if(!paceRoom(c,r,at,false,large)){w.quiet=null;return null;}
  w.quiet??=at;
  if(at-w.start<300000||c.writerAdvancedAt-w.writer<300000||c.sourceSeconds-w.seconds<300||
     at-w.quiet<30000||r.sampledAt<=w.quiet)return null;
  return {seconds:c.sourceSeconds,generation:c.generation,checked:at,large,cores:r.cores,
    indexAt:w.advancedAt,writerAt:c.writerAdvancedAt,cpuAt:r.sampledAt};
}

// A cache lookup, metadata wait or cancellation has no encoder evidence.
// The caller records only these bounded codes, never raw exception messages.
export function trialFailure(token,at,duration,completed,pending,outcome,reason) {
  if(outcome==='failure')return 'processing-failed';
  if(token.trialReason)return token.trialReason;
  if(outcome!=='success')return reason||'interrupted';
  if(completed!==token.blockSeconds||!Number.isFinite(pending)||pending<0)return 'no-block';
  if(duration>20000)return 'trial-timeout';
  if(token.pressure||!token.proof||at-token.startedAt<8000||!within(at-token.proof.checked,2000))return 'trial-observation';
  if(token.proof.awaitIndex)return 'index-unconfirmed';
  if(token.proof.requireCommit&&(!within(at-token.proof.commit,3200)||token.proof.commit<=token.startedAt))return 'io-confirmation';
  if(!token.proof.measured)return 'cpu-observation';
}

// Input speeds are paired around a normal read rate. No pair crosses the
// 12/30 second checkpoint boundary used by the software encoder.
const readRates={
  software:{1:{slower:.75,faster:1.25},1.5:{slower:1,faster:1.75},2.5:{slower:2,faster:3.25}},
  hardware:{2:{slower:1.5,faster:2.5},4:{slower:3,faster:6}}
};
function adjustPace(pace,direction){
  const rate=readRates[pace?.mode]?.[pace?.readRate]?.[direction];
  return rate?{...pace,readRate:rate}:pace;
}

// Count actual, closely sampled recording time and verified output separately.
// A clock jump, cache hit, stale selection or long idle cannot grant headroom.
export class LivePreparationFeedback {
  constructor(){
    this.transientFailures=0;
    this.fastStrikes=0;this.fastWins=0;this.fastAfter=0;
    this.shortRestStopped=false;
    this.baseStrikes=0;this.baseWins=0;this.baseAfter=0;
    this.reset();
  }
  reset(){
    this.observedMs=0;this.productiveSeconds=0;this.observedAt=null;this.indexAt=undefined;this.pacingAfter=0;
    if(this.afterLoop)this.afterLoop.receipts={};
    if(this.charge)this.charge.run=null;
    this.clearWork();
  }
  clearWork(){
    this.units=0;this.pending=0;this.lastCompleted=null;this.draining=false;this.sustained=0;this.indexRecheck=null;
    this.hardwareRun=null;
  }
  // During a brief idle index stall revoke acceleration immediately.
  // One verified block can survive; a second needs fresh evidence from
  // both clocks. A repeated stall or changed scope loses both.
  pauseIndex(c,at) {
    const isolated=at-(this.lastIndexPause??-Infinity)>=30000;
    this.lastIndexPause=at;
    if(!isolated||!this.units||!this.pending||!advancingWriter(c,at)||!responsive(c,80,250,75,0)||
       c.generation!==this.generation||c.writerSource!==this.writerSource||c.sourceSeconds<this.sourceSeconds||
       !within(at-this.lastCompleted,90000)||!within(at-this.observedAt,5000))return this.clearWork();
    this.indexRecheck=this.units>=2&&this.pending>=90&&!this.baseStrikes&&!this.fastStrikes
      ? {at,seconds:c.sourceSeconds,checked:at}:null;
    this.units=1;this.sustained=0;this.draining=false;
  }
  // Work faster only by shortening the rest between verified blocks.
  // Input pace, encoder threads and peak concurrency do not change.
  pacingProof(c,r,at,software) {
    const large=largeLiveDevice(r),hardware=!software;
    // A successful loop trial retires one strike. Each remaining strike
    // still costs ten healthy minutes AND 300 published seconds. Only the
    // same hardware source with a fresh minute of receipts can even begin
    // collecting the two normal acceleration samples again.
    const prior=this.afterLoop;
    if(prior&&(!hardware||this.transientFailures||prior.source!==c.writerSource||
        prior.generation!==c.generation||!prior.confirmed))return null;
    if(this.shortRestStopped||this.fastStrikes||this.baseStrikes||this.pending<90||!paceRoom(c,r,at,false,large,hardware)||
       r.sampledAt<=this.lastCompleted||!within(at-this.indexAt,3000))return null;
    // Modest machines get at most two extra seconds per minute, only
    // after two successful busy samples and at a lower CPU ceiling.
    const wins=this.provenCores===r.cores&&this.provenLarge===large?this.sustained:0;
    const bonus=hardware?this.hardwareBonus(r,at):
      large?(wins>=2&&this.pending>=180?8000:wins?4000:0):(wins>=2?2000:0);
    return {seconds:c.sourceSeconds,generation:c.generation,checked:at,bonus,large,cores:r.cores,hardware,platform:r.source,
      indexAt:this.indexAt,writerAt:c.writerAdvancedAt,cpuAt:r.sampledAt};
  }
  // Measure completion-to-completion time including rests. Two consecutive
  // full blocks and a CPU reading taken during encoding are required. The
  // grant changes duty only, never the read rate, concurrency or codec.
  hardwareBonus(r,at) {
    const run=this.hardwareRun;
    if(!run?.proven||run.cores!==r.cores||run.platform!==r.source||run.thermal!==r.thermal||
       !within(at-this.lastCompleted,45000)||this.pending<120)return 0;
    if(this.pending>=300)return 4000;
    return run.intervalMs>20000 ? 2000 : 0;
  }
  confirmCharge(c,at){
    const d=this.charge;
    if(!d||d.confirmed)return;
    const q=c.ioProgress;
    if(c.hardwareAvailable!==true||!within(at-d.at,5000)||!remoteReceipt(q,at)||q.long>=d.at||q.rawLong>=d.at||q.slowAt>=d.at&&q.slowMs>1500||
       c.writerSource!==d.source||c.generation!==d.generation||c.indexPending!==false||c.ingestLagMs!==0){
      this.charge=null;return;
    }
    if(q.commitConfirmed&&confirmedAfter(d,c,at)&&q.at>d.at&&q.pos>d.q.pos&&q.bytes>d.q.bytes&&q.media>d.q.media)
      d.confirmed=true;
  }
  fault(reason,c,at){
    if(this.afterLoop&&reason!=='event-loop-pressure')this.shortRestStopped=true;
    if(c!==undefined){
      this.charge=c&&remoteReceipt(c.ioProgress,at)&&c.hardwareAvailable===true&&
        ['event-loop-pressure','index-pressure','recording-write-pressure'].includes(reason)&&
        within(c.writeLatencyMs,1500)&&within(c.indexWriteLatencyMs,1500)&&within(c.loopDelayMs,500)&&
        c.recordingState==='healthy'&&!c.indexPending&&c.ingestLagMs===0&&c.generation!=null&&c.writerSource!=null
        ?{level:this.transientFailures+1,source:c.writerSource,generation:c.generation,at,seconds:c.sourceSeconds,q:c.ioProgress}:null;
    }
    this.reset();
    if(['recording-write-pressure','index-pressure','ingest-behind','event-loop-pressure'].includes(reason))this.transientFailures++;
  }
  // A preview cancels the grant, not evidence that the writer kept up.
  // Carry retirement credit only while both fresh clocks keep advancing.
  // No foreground time counts toward the subsequent acceleration window.
  observePriority(c,at){
    if(!this.transientFailures||this.observedAt===null||c.indexPending!==false||
       !within(at-c.writerCheckedAt,1000)||!advancingWriter(c,at)||!responsive(c,100,150,100,0)||
       c.generation!==this.generation||c.writerSource!==this.writerSource||
       !within(at-this.observedAt,2500)||!within(at-this.indexAt,3000)||c.sourceSeconds<this.sourceSeconds)
      return this.reset();
    this.clearWork();
    this.observe(c,at);
    this.pacingAfter=at+60000;
  }
  readyToAccelerate(at){
    return this.observedMs>=60000&&at>=this.pacingAfter;
  }
  observe(c,at,resource){
    if(!Number.isFinite(c.sourceSeconds)||c.sourceSeconds<0||!responsive(c,500,500,250,5000)){
      this.reset();return;
    }
    const gap=at-this.observedAt;
    if(this.observedAt!==null&&(gap<0||gap>5000||c.sourceSeconds<this.sourceSeconds||
      c.writerSource!==this.writerSource||c.generation!==this.generation))this.reset();
    observedRecovery(this,c,at,resource);
    if(this.afterLoop)this.afterLoop.confirmed=observeCommits(this.afterLoop.receipts,c,at);
    // A writer may still be advancing when the index has stopped. Never
    // promote a previously measured block across an unobserved index gap.
    if(!within(at-this.indexAt,3000))this.sustained=0;
    if(this.observedAt===null||c.sourceSeconds>this.sourceSeconds)this.indexAt=at;
    const check=this.indexRecheck;
    if(check){
      // Ten seconds of continuously monitored recovery may restore only
      // the previously verified second block, never a shorter rest.
      if(!within(at-check.checked,2500)||!advancingWriter(c,at)||!responsive(c,60,100,65,0)){
        this.indexRecheck=null;
      }else if(at-check.at>=10000){
        if(c.sourceSeconds>=check.seconds+8&&c.writerAdvancedAt>=check.at+8000&&
          measuredLoad(resource)&&resource.sampledAt>check.at&&resource.sampledAt<=at)this.units=2;
        this.indexRecheck=null;
      }else check.checked=at;
    }
    if(this.observedAt===null)this.firstSourceSeconds=c.sourceSeconds;
    else this.observedMs=Math.min(this.observedMs+gap,(c.sourceSeconds-this.firstSourceSeconds)*1000);
    this.observedAt=at;this.writerSource=c.writerSource;this.generation=c.generation;this.sourceSeconds=c.sourceSeconds;
    if(this.lastCompleted!==null&&at-this.lastCompleted>90000)this.clearWork();
  }
  // Only pressure that actually stopped a running job counts. Opening a
  // preview, changing the selection or stopping the recording is free.
  interrupted(at,{catchUp,shortened}){
    if(catchUp){
      // Completing less demanding jobs cannot prove that a tighter duty
      // cycle is safe. One pressure abort disables only that extra tier.
      if(shortened)this.shortRestStopped=true;
      this.fastWins=0;
      this.fastStrikes=Math.min(3,this.fastStrikes+1);
      this.fastAfter=at+[180000,600000,Infinity][this.fastStrikes-1];
    }else{
      this.baseWins=0;
      this.baseStrikes=Math.min(4,this.baseStrikes+1);
      this.baseAfter=at+[30000,90000,300000,900000][this.baseStrikes-1];
    }
  }
  recoverTrial(token){
    this.charge=null;
    this.reset();
    this.transientFailures=Math.max(0,this.transientFailures-1);
    if(token.loopTrial&&token.proof.independent&&!token.proof.software&&!this.shortRestStopped)
      this.afterLoop={source:token.writerSource,generation:token.generation,receipts:{}};
    else this.shortRestStopped=true;
    this.baseStrikes=Math.max(1,this.baseStrikes);this.baseWins=0;
  }
  pace(normal,catchUp,startupTrial=false){
    if(this.baseStrikes||startupTrial)return adjustPace(normal,'slower');
    return catchUp?adjustPace(normal,'faster'):normal;
  }
  finish(at,completed,pending,{blockSeconds,catchUp,proof,startedAt,thermal},duration){
    if(this.observedAt===null||!within(at-this.observedAt,5000)||completed!==blockSeconds||
      !Number.isFinite(pending)||pending<0||!(completed>0)){
      this.clearWork();return false;
    }
    // A slow encoder, skipped observations or a stale last poll must not
    // earn more work. Two consecutive successes are enough for the cap.
    this.indexRecheck=null;
    const previous=this.hardwareRun,intervalMs=at-this.lastCompleted;
    this.hardwareRun=catchUp&&proof?.hardware&&blockSeconds===30&&within(at-proof.checked,2000)&&
      at-startedAt>=3000&&duration<=12000&&proof.latestSeconds>=proof.seconds+2&&proof.writerAt>startedAt
      ? {platform:proof.platform,thermal,cores:proof.cores,measured:proof.measured,intervalMs,
          proven:previous?.cores===proof.cores&&previous.platform===proof.platform&&previous.thermal===thermal&&
            within(intervalMs,45000)&&!!(previous.measured||proof.measured)}
      : null;
    const same=proof&&proof.cores===this.provenCores&&proof.large===this.provenLarge;
    this.sustained=catchUp&&!proof?.hardware&&proof?.measured&&within(at-proof.checked,2000)&&
      at-startedAt>=(blockSeconds===12?6000:8000)&&duration<=12000?Math.min(2,(same?this.sustained:0)+1):0;
    this.provenCores=proof?.cores;this.provenLarge=proof?.large;
    this.productiveSeconds+=completed;
    if(catchUp&&this.fastStrikes&&++this.fastWins>=3)this.fastStrikes=0;
    if(!catchUp&&this.baseStrikes&&++this.baseWins>=3)this.baseStrikes=0;
    // Start at a minute of proven backlog. Once catching up, recheck
    // headroom per unit until the eligible queue is empty. At nearly 1x
    // speed dropping early can strand the same last unit indefinitely.
    this.draining=pending>0&&(catchUp||this.draining);
    this.pending=pending;this.lastCompleted=at;this.completedSource=this.sourceSeconds;this.units++;
    // A complete measured run can pay only its own most recent strike.
    // Older debt, trial recovery and unverified devices keep the full rule.
    if(this.transientFailures&&(this.observedMs>=600000&&this.productiveSeconds>=300||paidByVerifiedWork(this,at))){
      this.charge=null;
      this.transientFailures--;this.observedMs=0;this.productiveSeconds=0;this.firstSourceSeconds=this.sourceSeconds;
      return true;
    }
    return false;
  }
  canCatchUp(c,r,at,{software,small}){
    if(at<this.fastAfter||this.baseStrikes||this.units<2||(!this.draining&&this.pending<60)||!this.readyToAccelerate(at))return false;
    if(!responsive(c,80,120,75,0)||!measuredLoad(r)||!within(at-r.sampledAt,12000))return false;
    const memoryFraction=r.source==='windows-native' ? .22 : .18;
    const cpuLimit=software ? (small ? .17 : .23) : small ? .28 : r.thermal==='fair' ? .36 : .40;
    return r.availableMemoryBytes>=Math.max(3.5*GiB,r.totalMemoryBytes*memoryFraction)&&r.cpuUsage<=cpuLimit;
  }
}

export function catchUpPressure(c,r,at,token){
  if(!within(c.loopDelayMs,160))return 'event-loop-pressure';
  if(!within(c.indexWriteLatencyMs,250))return 'index-pressure';
  if(!within(c.ingestLagMs,1000))return 'ingest-behind';
  if(c.recordingState!=='healthy'||c.recordingWriteHealthy!==true||!within(c.writeLatencyMs,150))return 'recording-write-pressure';
  if(!measuredLoad(r)||!within(at-r.sampledAt,12000))return 'cpu-observation';
  if(r.availableMemoryBytes<Math.max(3*GiB,r.totalMemoryBytes*.16))return 'memory-pressure';
  if(r.cpuUsage>(token.small ? .60 : .68))return 'cpu-busy';
  if(token.thermal==='nominal'&&r.thermal==='fair')return 'thermal-warm';
  return null;
}

import { measuredLoad } from './live-system-resources.js';

const GiB=1024**3;
const within=(value,max)=>Number.isFinite(value)&&value>=0&&value<=max;
const responsive=(c,write,index,loop,lag)=>c.recordingState==='healthy'&&c.recordingWriteHealthy===true&&
  within(c.writeLatencyMs,write)&&within(c.indexWriteLatencyMs,index)&&within(c.loopDelayMs,loop)&&within(c.ingestLagMs,lag);

// A second clock, independent of the index, advances only after both
// bytes and media time have moved. A stale or missing sample never earns
// a shorter rest. Normal pacing is available without this evidence.
function advancingWriter(c,at) {
  return c.sourceReady===true&&c.writerSource!=null&&within(c.writerAdvancedAt,at)&&at-c.writerAdvancedAt<=1000&&
    Number.isFinite(c.sourceSeconds)&&c.sourceSeconds>=0;
}

function softwareRoom(c,r,at,active,large) {
  const limit=large?(active ? .50 : .20):(active ? .40 : .15);
  return advancingWriter(c,at)&&measuredLoad(r)&&Number.isFinite(r.totalMemoryBytes)&&
    r.availableMemoryBytes>=Math.max(4*GiB,r.totalMemoryBytes*.25)&&
    within(at-r.sampledAt,12000)&&r.cpuUsage<=limit&&
    (active?responsive(c,80,140,90,0):responsive(c,60,100,65,0));
}

export function observeSoftwareBlock(token,c,r,at) {
  const proof=token.proof;
  if(!proof)return;
  if(!softwareRoom(c,r,at,true,proof.large)||r.cores!==proof.cores||c.generation!==proof.generation||c.writerSource!==token.writerSource||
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
  const large=r.cores>=8&&r.totalMemoryBytes>=12*GiB;
  if(!softwareRoom(c,r,at,false,large)){w.quiet=null;return null;}
  w.quiet??=at;
  if(at-w.start<300000||c.writerAdvancedAt-w.writer<300000||c.sourceSeconds-w.seconds<300||
     at-w.quiet<30000||r.sampledAt<=w.quiet)return null;
  return {seconds:c.sourceSeconds,generation:c.generation,checked:at,large,cores:r.cores,
    indexAt:w.advancedAt,writerAt:c.writerAdvancedAt,cpuAt:r.sampledAt};
}

export function verifiedOpening(token,at,duration,completed,pending) {
  return !token.pressure&&token.proof?.measured&&within(at-token.proof.checked,2000)&&
    at-token.startedAt>=8000&&duration<=20000&&completed===token.blockSeconds&&
    Number.isFinite(pending)&&pending>=0;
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
    this.observedMs=0;this.productiveSeconds=0;this.observedAt=null;this.indexAt=undefined;
    this.clearWork();
  }
  clearWork(){
    this.units=0;this.pending=0;this.lastCompleted=null;this.draining=false;this.sustained=0;this.indexRecheck=null;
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
  softwareTrial(c,r,at) {
    const large=r.cores>=8&&r.totalMemoryBytes>=12*GiB;
    if(this.shortRestStopped||this.fastStrikes||this.baseStrikes||this.pending<90||!softwareRoom(c,r,at,false,large)||
       r.sampledAt<=this.lastCompleted||!within(at-this.indexAt,3000))return null;
    // Modest machines get at most two extra seconds per minute, only
    // after two successful busy samples and at a lower CPU ceiling.
    const wins=this.provenCores===r.cores&&this.provenLarge===large?this.sustained:0;
    const bonus=large?(wins>=2&&this.pending>=180?8000:wins?4000:0):(wins>=2?2000:0);
    return {seconds:c.sourceSeconds,generation:c.generation,checked:at,bonus,large,cores:r.cores,
      indexAt:this.indexAt,writerAt:c.writerAdvancedAt,cpuAt:r.sampledAt};
  }
  fault(reason){
    this.reset();
    if(['recording-write-pressure','index-pressure','ingest-behind','event-loop-pressure'].includes(reason))this.transientFailures++;
  }
  observe(c,at,resource){
    if(!Number.isFinite(c.sourceSeconds)||c.sourceSeconds<0||!responsive(c,500,500,250,5000)){
      this.reset();return;
    }
    const gap=at-this.observedAt;
    if(this.observedAt!==null&&(gap<0||gap>5000||c.sourceSeconds<this.sourceSeconds||
      c.writerSource!==this.writerSource||c.generation!==this.generation))this.reset();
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
  recoverOpening(){
    this.reset();
    this.transientFailures=Math.max(0,this.transientFailures-1);
    this.shortRestStopped=true;
    this.baseStrikes=1;this.baseWins=0;
  }
  pace(normal,catchUp,startupTrial=false){
    if(this.baseStrikes||startupTrial)return adjustPace(normal,'slower');
    return catchUp?adjustPace(normal,'faster'):normal;
  }
  finish(at,completed,pending,{blockSeconds,catchUp,proof,startedAt},duration){
    if(this.observedAt===null||!within(at-this.observedAt,5000)||completed!==blockSeconds||
      !Number.isFinite(pending)||pending<0||!(completed>0)){
      this.clearWork();return false;
    }
    // A slow encoder, skipped observations or a stale last poll must not
    // earn more work. Two consecutive successes are enough for the cap.
    this.indexRecheck=null;
    const same=proof&&proof.cores===this.provenCores&&proof.large===this.provenLarge;
    this.sustained=catchUp&&proof?.measured&&within(at-proof.checked,2000)&&
      at-startedAt>=(blockSeconds===12?6000:8000)&&duration<=12000?Math.min(2,(same?this.sustained:0)+1):0;
    this.provenCores=proof?.cores;this.provenLarge=proof?.large;
    this.productiveSeconds+=completed;
    if(catchUp&&this.fastStrikes&&++this.fastWins>=3)this.fastStrikes=0;
    if(!catchUp&&this.baseStrikes&&++this.baseWins>=3)this.baseStrikes=0;
    // Start at a minute of proven backlog. Once catching up, recheck
    // headroom per unit until the eligible queue is empty. At nearly 1x
    // speed dropping early can strand the same last unit indefinitely.
    this.draining=pending>0&&(catchUp||this.draining);
    this.pending=pending;this.lastCompleted=at;this.units++;
    // Retire only one old, transient incident per ten observed minutes.
    // Encoder, memory, heat and recorder errors are never forgiven here.
    if(this.transientFailures&&this.observedMs>=600000&&this.productiveSeconds>=300){
      this.transientFailures--;this.observedMs=0;this.productiveSeconds=0;this.firstSourceSeconds=this.sourceSeconds;
      return true;
    }
    return false;
  }
  canCatchUp(c,r,at,{software,small}){
    if(at<this.fastAfter||this.baseStrikes||this.units<2||(!this.draining&&this.pending<60)||this.observedMs<60000)return false;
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

import { GiB, largeLiveDevice, measuredLoad, within } from './live-system-resources.js';

const outputLimit=c=>Number.isFinite(c.writerAdvancedAt)?1000:2600; // native core polls every 2 s

// Additional hardware work on a mildly warm Mac requires two advancing
// clocks. Never use a low index latency alone to infer recorder progress.
function hold(c,r,at) {
  if(r.source!=='macos-native'||!measuredLoad(r)||!within(at-r.sampledAt,12000)||
     !Number.isFinite(r.cpuSince)||!within(r.sampledAt-r.cpuSince,15000)||r.sampledAt<=r.cpuSince)
    return 'cpu-observation';
  if(r.cpuUsage>.64)return 'cpu-busy';
  if(r.availableMemoryBytes<Math.max(3.5*GiB,r.totalMemoryBytes*.2))return 'memory-pressure';
  if(c.recordingState!=='healthy'||!c.sourceReady||c.writerSource==null||c.generation==null||
     !Number.isFinite(c.outputAdvancedAt)||!within(at-c.outputAdvancedAt,outputLimit(c)))return 'recording-observation';
  if(c.indexPending!==false||c.ingestLagMs!==0)return 'ingest-behind';
  if(!within(c.indexWriteLatencyMs,140))return 'index-pressure';
  if(c.recordingWriteHealthy!==true||!within(c.writeLatencyMs,140))return 'recording-write-pressure';
  if(!within(c.loopDelayMs,130))return 'event-loop-pressure';
  return null;
}

// This only controls starts that previously would have waited. The ordinary
// 4x path, all hard limits and the one-worker rule remain independent.
export class LiveHardwarePacing {
  constructor(){this.window=null;this.stopped=false;}

  observe(c,r,at,revision) {
    const reason=hold(c,r,at);
    if(reason||!Number.isFinite(c.sourceSeconds)||c.sourceSeconds<0){
      this.window=null;
      return reason||'recording-observation';
    }
    let w=this.window;
    if(!w||w.revision!==revision-1||!within(at-w.checked,2500)||w.generation!==c.generation||
       w.source!==c.writerSource||w.cores!==r.cores||w.total!==r.totalMemoryBytes||
       c.sourceSeconds<w.last||c.outputAdvancedAt<w.output||r.sampledAt<w.sample||
       !within(at-w.indexAt,3200)){
      w=this.window={start:at,seconds:c.sourceSeconds,firstOutput:c.outputAdvancedAt,
        generation:c.generation,source:c.writerSource,cores:r.cores,total:r.totalMemoryBytes,indexAt:at,wins:0};
    }
    if(c.sourceSeconds>w.last)w.indexAt=at;
    w.last=c.sourceSeconds;w.output=c.outputAdvancedAt;w.checked=at;w.revision=revision;
    w.sample=r.sampledAt;
    return null;
  }

  // CPU samples include other processes. An overlap is evidence for
  // accounting a mandatory rest once, never a license to subtract load.
  overlaps(feedback,last,r) {
    return !!this.window&&!!last&&last.end===feedback.lastCompleted&&
      Math.min(last.end,r.sampledAt)-Math.max(last.start,r.cpuSince)>=2000;
  }

  offer(c,r,at,feedback,small) {
    const w=this.window;
    if(!w||this.stopped||feedback.baseStrikes||feedback.fastStrikes||!feedback.units||
       feedback.lastCompleted===null||!within(at-feedback.lastCompleted,90000)||
       feedback.writerSource!==c.writerSource||feedback.generation!==c.generation||
       !feedback.readyToAccelerate(at)||r.sampledAt<=feedback.lastCompleted||
       at-w.start<12000||w.last-w.seconds<10||w.output-w.firstOutput<9000||
       !within(c.loopDelayMs,75)||!within(c.writeLatencyMs,80)||!within(c.indexWriteLatencyMs,100))return null;
    // A previously empty queue must be allowed to check the next block
    // after a full 30 s of new media. It earns no bonus. The renderer
    // still verifies selection, sealed input, codec and the full tail.
    if(feedback.pending<30&&!(w.last-feedback.completedSource>=30))return null;
    const roomy=!small&&largeLiveDevice(r);
    if(r.cpuUsage>(roomy ? .52 : .46))return null;
    const readRate=roomy&&r.cpuUsage<=.48?3:2;
    const wins=w.rate===readRate?w.wins:0;
    // A longer work interval must be earned at the reduced input rate.
    // Never spend extra time on a shallow queue or a weak machine.
    const bonus=roomy&&wins&&feedback.pending>=90?
      (readRate===3&&wins>=2&&feedback.pending>=180?6000:readRate===3?4000:2000):0;
    return {readRate,bonus,window:w,expires:Math.min(w.output+outputLimit(c),w.indexAt+3200,w.sample+12000)};
  }

  check(token,reason,at) {
    const w=this.window;
    if(reason||!w||token.tempered.window!==w)return reason||'recording-observation';
    if(at-token.startedAt>=22000)return 'slow-encoder';
    if(w.sample>=token.startedAt+2000&&w.output>token.startedAt&&w.last>=token.startSeconds+2)token.measured=true;
    return null;
  }

  finish(token,at,outcome,completed,pending,duration) {
    const w=this.window;
    if(token.tempered&&(token.safetyStop||token.pressure))this.stopped=true;
    if(!w)return;
    if(!token.tempered||w!==token.tempered.window||!token.measured||token.pressure||token.safetyStop||
       !within(at-w.checked,2000)||outcome!=='success'||completed!==30||!Number.isFinite(pending)||
       pending<0||at-token.startedAt<8000||duration>(token.tempered.readRate===3?13000:18000)){
      w.wins=0;
      return;
    }
    const rate=token.tempered.readRate;
    w.wins=w.rate===rate?Math.min(2,w.wins+1):1;
    w.rate=rate;
  }
}

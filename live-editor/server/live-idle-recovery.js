import {GiB,measuredLoad,within} from './live-system-resources.js';
import {recentCommit,confirmedAfter,remoteReceipt} from './live-write-observation.js';

// One last hardware-only opportunity for a long *idle* hold. The ordinary
// write, start-up and loop trials take precedence. Missing evidence or a
// hard fault vetoes this path permanently. There is no scheduler or timer
// here: progress can only be earned from the existing live polls.
function same(p,c){
  return p&&p.source===c.writerSource&&p.generation===c.generation;
}
function healthySource(c,at){
  return c?.hardwareAvailable===true&&c.recordingHealthy===true&&c.recordingState==='healthy'&&
    c.indexPending===false&&c.ingestLagMs===0&&c.writerSource!=null&&c.generation!=null&&
    Number.isFinite(c.sourceSeconds)&&c.sourceSeconds>0&&within(at-c.writerCheckedAt,1000)&&
    Number.isFinite(c.writerAdvancedAt)&&within(at-c.writerAdvancedAt,2500);
}
export function canObserveRest(state,c){
  const guard=state.restGuard,block=state.published;
  return state.disabled&&!state.recovery&&!state.opening&&state.failures===3&&
    same(guard,c)&&same(block,c)&&block.count>=3&&(!state.trialTried||guard.second)&&
    (block.at>guard.lastInterrupted||guard.editorOnly);
}
export function noteRestIncident(state,reason,c,at,active){
  const previous=state.restGuard;
  if(previous===false)return;
  if(!c){state.restGuard=false;return;}
  // Only a completed write trial and three *subsequent* verified blocks
  // can ever earn one last independent observation. A failed trial is final.
  const receipt=c.ioProgress,prior=state.writeResumed,block=state.published;
  // An old IPC packet can begin a *provisional* wait, never finish it.
  // Require a sticky marker for long disk writes when even the report
  // itself was delayed. The next independent commit must arrive in 5 s.
  const direct=remoteReceipt(receipt,at,2500)&&within(c.writeLatencyMs,1500)&&
    within(c.indexWriteLatencyMs,1500)&&within(at-receipt.at,3000)&&
    (within(at-receipt.stamp,1000)&&within(c.loopDelayMs,500)||
      !active&&within(c.loopDelayMs,1500)&&Number.isFinite(receipt.rawLong)&&receipt.rawLong<at-2500);
  const second=state.trialTried&&same(prior,c)&&!prior.second&&same(block,c)&&block.count>=prior.count+3;
  if(state.trialTried&&(!second||!direct||active?.writeTrial||active?.loopTrial)||
     previous?.strong&&!direct){state.restGuard=false;return;}
  const loop=reason==='event-loop-pressure';
  const write=reason==='index-pressure'||reason==='recording-write-pressure';
  const bounded=loop?c.recordingWriteHealthy===true&&within(c.loopDelayMs,2000)&&
    within(c.writeLatencyMs,250)&&within(c.indexWriteLatencyMs,400):
    write&&c.recordingWriteHealthy===false&&within(c.loopDelayMs,100)&&
    within(c.writeLatencyMs,2000)&&within(c.indexWriteLatencyMs,2000);
  // A short mixed delay is eligible only with independent clocks and
  // fresh commits. No elapsed idle time releases a real writer failure.
  const measured=!!direct&&(!previous||previous.measured===true);
  const mixed=measured&&(write&&c.recordingWriteHealthy===false||
    loop&&!active&&c.recordingWriteHealthy===true&&Number.isFinite(receipt.rawLong));
  if(!bounded&&!mixed||!healthySource(c,at)||previous&&!same(previous,c)||
      previous?.pending&&(!state.fault||!within(at-previous.pending.since,2500)||previous.pending.loop!==loop)){
    state.restGuard=false;return;
  }
  const guard=state.restGuard??={source:c.writerSource,generation:c.generation,
    lastInterrupted:-Infinity,observedMs:0,write:true,external:false,resting:true};
  guard.measured=measured;
  guard.second=!!second;
  if(active){
    // Never clear an interrupted disk write this way. For an editor-only
    // interruption both writers must already be fast and committed.
    guard.editorOnly=!!(measured&&loop&&same(block,c)&&block.count>=(guard.interruptedCount||0)+3&&
      recentCommit(c,at)&&within(c.writeLatencyMs,80)&&within(c.indexWriteLatencyMs,100));
    guard.lastInterrupted=at;
    guard.interruptedCount=block?.count||0;
  }
  guard.strong||=guard.second||guard.editorOnly||!bounded;
  const held=!active&&canObserveRest(state,c);
  guard.pending={at,receipt:measured?receipt:null,seconds:c.sourceSeconds,loop,since:guard.pending?.since??at,
    prior:guard.pending?.prior??(held?state.cooldownUntil:null)};
  guard.last=null;guard.window=null;
}

// A stalled sample may still have been in flight. Require a subsequent
// completed append AND a later sealed index. A slow write occurring while
// already idle can only retire the waiting time it added itself.
export function checkRestCommit(state,c,at){
  const guard=state.restGuard,p=guard?.pending;
  if(guard&&!same(guard,c)){state.restGuard=false;return;}
  if(!p)return;
  if(!healthySource(c,at)||!within(at-p.since,5000)||c.sourceSeconds<p.seconds){
    state.restGuard=false;return;
  }
  if(p.receipt){
    const q=c.ioProgress;
    if(!remoteReceipt(q,at)||q.long>=p.since-1500||q.rawLong>=p.since-1500||q.slowAt>=p.since-1500&&q.slowMs>1500||
       q.bytes<p.receipt.bytes||q.media<p.receipt.media||q.pos<p.receipt.pos){
      state.restGuard=false;return;
    }
    if(!q.commitConfirmed||q.at<=p.at||q.pos===p.receipt.pos||q.bytes===p.receipt.bytes||q.media===p.receipt.media)return;
  }
  if(!confirmedAfter(p,c,at))return;
  guard.pending=null;
  if(p.prior!=null&&canObserveRest(state,c))
    state.cooldownUntil=Math.max(p.prior,p.at+60000);
}

export function observeRest(state,c,r,at,revision){
  if(!canObserveRest(state,c))return;
  const g=state.restGuard;
  g.wait='rest-observation';
  const last=g.last;
  g.last=null;
  if(g.strong&&(!remoteReceipt(c.ioProgress,at)||!within(at-c.ioProgress.at,2500))){
    g.window=null;return g;
  }
  if(g.pending||!healthySource(c,at)||!recentCommit(c,at)||!within(at-c.writerAdvancedAt,1000)||
    !within(c.writeLatencyMs,100)||!within(c.indexWriteLatencyMs,150)||!within(c.loopDelayMs,100)||
    !measuredLoad(r)||!within(at-r.sampledAt,12000)||r.cpuUsage>.40||
    r.availableMemoryBytes<Math.max(4*GiB,r.totalMemoryBytes*.25))return g;
  // Integrate only adjacent, fresh observations with both clocks moving.
  // Time asleep, foreground ownership or a repeated sample earns nothing.
  const q=c.ioProgress;
  if(last&&revision===last.revision+1&&within(at-last.at,2500)&&last.platform===r.source&&last.cores===r.cores&&
    (!g.strong||q.bytes>last.q.bytes&&q.media>last.q.media&&q.pos>last.q.pos&&q.at>last.q.at&&
      q.slowAt===last.q.slowAt&&q.long===last.q.long&&q.rawLong===last.q.rawLong))
    g.observedMs+=Math.max(0,Math.min(at-last.at,c.ioSettledAt-last.ack,(c.sourceSeconds-last.seconds)*1000));
  g.last={at,revision,q,ack:c.ioSettledAt,seconds:c.sourceSeconds,platform:r.source,cores:r.cores};
  return g;
}

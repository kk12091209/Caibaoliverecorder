import {GiB,measuredLoad,within} from './live-system-resources.js';

export function recentCommit(c,at){
  return Number.isFinite(c.ioSettledAt)&&within(at-c.ioSettledAt,1000)&&within(at-c.writerCheckedAt,1000);
}

// The confirmation must belong to a subsequent poll, on *both* clocks.
export function confirmedAfter(p,c,at){
  return c.recordingWriteHealthy===true&&recentCommit(c,at)&&c.ioSettledAt>p.at&&
    c.writerAdvancedAt>p.at&&c.sourceSeconds>p.seconds&&within(c.loopDelayMs,100)&&
    within(c.writeLatencyMs,100)&&within(c.indexWriteLatencyMs,150);
}

// Require new independent acknowledgements across the whole observation.
// A single sample in the middle of an append is inconclusive. An eight-second
// gap, stale receipt or missing final receipt cannot earn another trial.
export function observeCommits(w,c,at,span=60000){
  if(!recentCommit(c,at))return false;
  const ack=c.ioSettledAt;
  if(!within(ack-w.commit,8000))w.firstCommit=ack;
  w.commit=ack;
  return ack-w.firstCommit>=span-3000;
}

export function remoteReceipt(q,at,maxAge=1000){
  return !!q&&within(at-q.stamp,maxAge)&&Number.isFinite(q.slowAt)&&within(q.slowAt,q.stamp)&&
    Number.isFinite(q.slowMs)&&q.slowMs>=0&&Number.isSafeInteger(q.pos)&&q.pos>=13&&
    Number.isSafeInteger(q.bytes)&&q.bytes>0&&Number.isFinite(q.media)&&q.media>=0;
}

// Worker reports arrive every 200 ms, independently of SQLite commits.
// When the newest cursor is ahead of that report, only count a PREVIOUS
// committed cursor already covered by a later append on the same source.
// Never extrapolate bytes from a clock or the current file size.
export function acknowledgedCursor(q,last,after){
  if(q.bytes>=q.pos)return true;
  return !!last&&last.commitConfirmed&&last.at>after&&q.stamp<q.at&&q.stamp>last.at&&
    q.bytes>=last.pos&&q.bytes>last.bytes&&q.media>last.media&&q.pos>last.pos&&
    within(q.at-q.stamp,500)&&within(q.pos-q.bytes,256*1024);
}

// Before the first encoder launch an I/O spike cannot be caused by an
// encoder. After a successful trial, recheck only a NEW idle charge. A
// failed trial and the earlier active interruptions remain irrevocable.
function commitCheck(state,c,at){
  const q=c.ioProgress,b=state.published;
  const direct=remoteReceipt(q,at);
  const startup=direct&&!state.attempted&&!b;
  const resumed=direct&&state.writeResumed?.source===c.writerSource&&state.writeResumed?.generation===c.generation;
  if(!q||!startup&&(!b||!(b.count>=3)||b.source!==c.writerSource||b.generation!==c.generation)||
     state.trialTried&&!resumed||!within(at-c.writerCheckedAt,1000)||!within(at-c.writerAdvancedAt,2500)||
     !within(at-q.at,3000)||!within(c.writeLatencyMs,1500)||!within(c.indexWriteLatencyMs,1500))return;
  // SQLite commit is synchronous in the editor. The same wait can also
  // appear in the loop monitor. Require a committed cursor and independent
  // fast primary writes before considering an index-only verification.
  const committed=direct&&q.commitConfirmed&&q.writing===null&&q.indexing===null&&c.indexWriteStage==='index'&&
    c.indexWriteLatencyMs>500&&c.indexStageMs>=c.indexWriteLatencyMs/2&&
    within(c.loopDelayMs,1000)&&c.loopDelayMs<=c.indexStageMs+75&&
    within(c.writeLatencyMs,80)&&within(at-q.at,1000)&&recentCommit(c,at)&&
    within(at-q.stamp,500)&&within(at-c.writerAdvancedAt,1000)&&q.bytes>=q.pos&&q.slowAt<at-c.indexWriteLatencyMs;
  const pending=[q.writing,q.indexing].some(start=>start!=null&&within(at-start,1500)&&at-start>500);
  // The next small append may already be in progress when the recorded
  // slow completion arrives. A current peak is evidence of the incident,
  // not proof of recovery; the latter must come from a later poll.
  const recent=direct&&within(at-q.slowAt,1000)&&q.slowMs>500&&q.slowMs<=1500&&
    (recentCommit(c,at)||q.measured>500&&q.measured<=1500);
  if(!pending&&!committed&&!recent)return;
  // If a worker itself measured a slow append, the message can be
  // delayed by a separate sub-threshold editor tick. Demand a fresh
  // commit from both sides; the ordinary hard stop already applies.
  const delayed=direct&&q.writing!=null&&q.stamp-q.writing>500&&at-q.stamp>=c.loopDelayMs&&
    within(at-q.stamp,500)&&within(c.loopDelayMs,250)&&within(c.indexWriteLatencyMs,100);
  return {initial:q,last:q,confirmed:null,committed,direct,delayed};
}

// A second sample of one incident, or one later spike during an already
// acknowledged idle hold, may restart observation ONCE. Never extend
// through missing polls, a stationary writer, a new job or a third spike.
function canRenew(p,next,c,at,revision){
  if(!p?.pending?.direct||p.renewed||!next?.direct||next.committed||p.pending.committed||
     p.source!==c.writerSource||p.generation!==c.generation||p.revision!==revision-1||
     !within(at-p.checked,2500)||c.sourceSeconds<p.last||c.writerAdvancedAt<p.writer)return false;
  const last=p.pending.last,q=next.initial;
  if(q.stamp<=last.stamp||q.slowAt<last.slowAt||q.pos<last.pos||q.bytes<last.bytes||
     q.media<last.media||q.long>=p.at||q.rawLong>=p.began||q.slowAt>=p.at&&q.slowMs>1500)return false;
  if(p.pending.confirmed)return within(at-p.pending.ack,4000)&&at-p.pending.confirmed>=5000;
  return within(at-p.began,2000)&&q.pos>last.pos&&q.bytes>last.bytes&&q.media>last.media;
}

function checkPending(p,c,at){
  const q=c.ioProgress,{initial,last,confirmed,direct}=p.pending;
  if(!q||p.pending.delayedCommit&&(q.slowAt!==initial.slowAt||q.rawLong!==initial.rawLong||q.long!==initial.long)||
     q.long>=p.at||q.rawLong>=p.began||q.slowAt>=p.at&&(p.pending.committed||q.slowMs>1500)||
     !within(at-q.at,3000)||q.at<last.at||q.pos<last.pos||q.bytes<last.bytes||q.media<last.media||
     q.pos>last.pos&&q.at<=last.at)return false;
  if(direct&&(!remoteReceipt(q,at)||q.stamp<last.stamp||q.slowAt<last.slowAt))return false;
  const quiet=within(c.writeLatencyMs,100)&&within(c.indexWriteLatencyMs,150)&&within(c.loopDelayMs,75);
  const settled=quiet&&(!direct||q.commitConfirmed)&&acknowledgedCursor(q,last,p.at)&&
    q.writing===null&&q.indexing===null&&confirmedAfter(p,c,at)&&
    q.at>initial.at&&q.at>p.at&&q.pos>initial.pos&&q.bytes>initial.bytes&&q.media>initial.media;
  if(!confirmed&&!within(at-p.at,5000))return false;
  if(confirmed&&!within(at-p.pending.ack,4000))return false;
  if(settled){
    p.pending.confirmed??=at;
    p.pending.ack=at;
    p.pending.quiet??={at,seconds:c.sourceSeconds,writer:c.writerAdvancedAt};
  }
  if(!quiet){
    if(!direct)return false;
    p.pending.quiet=null;
  }
  p.pending.last=q;
  return true;
}

// A synchronous commit in another table can delay even the capture
// messages. Require a matching successful commit, a report sampled just
// before the gap, then prove that no actual slow append was hidden in it.
function delayedCommit(state,c,at){
  const db=c.databaseWait,q=c.ioProgress,b=state.published;
  if(db?.step!=='commit'||!within(at-db.at,1000)||!within(db.ms,2000)||db.ms<250||
     !within(c.loopDelayMs,2000)||Math.abs(db.ms-c.loopDelayMs)>75||
     !remoteReceipt(q,at,2500)||!Number.isFinite(q.rawLong)||!q.commitConfirmed||
     !within(db.at-db.ms-q.stamp,250)||!within(at-q.at,3000)||!within(at-c.writerAdvancedAt,2500)||
     q.writing!==null||q.indexing!==null||!b||b.count<3||b.source!==c.writerSource||
     b.generation!==c.generation||state.trialTried)return;
  return {initial:q,last:q,confirmed:null,committed:true,direct:true,delayedCommit:true};
}

// Charge spikes immediately. At rest a completed write, or a brief editor
// stall with BOTH writers already caught up, may earn only its own charge back.
// Never forgive an active interruption, an unacknowledged write or a failed
// trial. Keep the full first cooldown and all previously owed rest.
export function watchIdleStall(state,c,at,revision,lastWork,reason){
  const loop=reason==='event-loop-pressure';
  const pending=loop?delayedCommit(state,c,at):commitCheck(state,c,at);
  if(loop){
    if(!pending&&!within(c.loopDelayMs,1000)||c.loopDelayMs<=250||c.recordingWriteHealthy!==true||
       !within(c.writeLatencyMs,80)||!within(c.indexWriteLatencyMs,100)||c.indexPending!==false)return;
  }else if(!['recording-write-pressure','index-pressure'].includes(reason)||c.recordingWriteHealthy!==false||
     !pending?.committed&&!pending?.delayed&&!within(c.loopDelayMs,75)||!pending&&(!within(c.writeLatencyMs,1000)||!within(c.indexWriteLatencyMs,1000))||
     Math.max(c.writeLatencyMs,c.indexWriteLatencyMs)<=500)return;
  const resumed=loop&&state.recovery?.repeat?state.recovery:state.writeResumed;
  const sameRecovery=resumed&&resumed.source===c.writerSource&&resumed.generation===c.generation;
  // Within five seconds of an encode, only an editor spike AFTER a
  // successfully published block and a newer dual receipt can be checked.
  // Observe twice as long. Neither a cancellation nor an I/O spike qualifies.
  const recent=at-lastWork<5000;
  if(recent&&(!loop||pending||state.published?.at!==lastWork||!(c.ioSettledAt>lastWork)))return;
  const prior=state.idleCheck;
  const renewed=canRenew(prior,pending,c,at,revision)&&state.failures===prior.failures+1;
  // A separately verified spike during an existing rest must restart
  // the minimum rest, never spend an additional encoder strike simply
  // because the previous successful check began less than a minute ago.
  const resting=pending?.direct&&state.lastIdleCheck!=null&&state.verifiedAt===state.lastIdleCheck&&
    state.cooldownUntil>at&&lastWork<state.lastIdleCheck;
  if(!renewed&&(state.disabled||state.fault||!resting&&at-(state.lastIdleCheck??-Infinity)<60000)||state.software!==false||c.hardwareAvailable!==true||c.foreground||c.recordingHealthy!==true||
     !pending&&((state.recovery===false||state.trialTried)&&!sameRecovery||
       !recentCommit(c,at)||!within(at-c.writerAdvancedAt,1000))||
     c.recordingState!=='healthy'||c.indexPending!==false||
     c.writerSource==null||c.generation==null||!Number.isFinite(c.sourceSeconds)||c.sourceSeconds<=0||c.ingestLagMs!==0)return;
  if(state.attempted&&(c.writerSource!==state.published?.source||c.generation!==state.published?.generation))return;
  state.lastIdleCheck=at;
  return {at,checked:at,revision,loop,pending,renewed,began:at-Math.max(c.writeLatencyMs,c.indexWriteLatencyMs),
    observeMs:recent||pending?30000:15000,source:c.writerSource,generation:c.generation,seconds:c.sourceSeconds,
    last:c.sourceSeconds,indexAt:at,writer:c.writerAdvancedAt,previous:renewed?prior.previous:state.recovery,
    guard:renewed?prior.guard:state.restGuard&&{...state.restGuard,last:null,window:null},
    failures:renewed?prior.failures:state.failures,rest:renewed?prior.rest:state.cooldownUntil};
}

// Keep the receipt clock independent of CPU/power admission. During
// startup a writer may have recovered several seconds before the first
// CPU sample arrives. No quiet time is earned from those missing samples.
function sampleWriter(state,c,at,revision){
  const p=state.idleCheck,remote=p.pending?.direct;
  if(state.failures!==p.failures+1||!state.feedback.transientFailures||state.software||
     p.source!==c.writerSource||p.generation!==c.generation||c.foreground||
     !within(at-c.writerCheckedAt,1000)||p.revision!==revision-1||!within(at-p.checked,2500)||!within(at-p.indexAt,3200)||
     c.recordingState!=='healthy'||c.recordingWriteHealthy!==true||c.indexPending!==false||c.ingestLagMs!==0||
     !within(at-c.writerAdvancedAt,1000)||c.writerAdvancedAt<p.writer||!Number.isFinite(c.sourceSeconds)||c.sourceSeconds<p.last||
     !within(c.loopDelayMs,remote?250:100)||!within(c.writeLatencyMs,remote?500:150)||!within(c.indexWriteLatencyMs,remote?500:250)||
     at-p.at>(remote?120000:p.observeMs+10000))return false;
  if(remote&&p.admitted!==revision-1)p.pending.quiet=null;
  if(p.pending&&!checkPending(p,c,at))return false;
  if(c.sourceSeconds>p.last)p.indexAt=at;
  Object.assign(p,{revision,checked:at,last:c.sourceSeconds,writer:c.writerAdvancedAt});
  return true;
}

export function pollIdleWriter(state,c,at,revision){
  if(!state.idleCheck?.pending?.direct)return;
  if(c.hardwareAvailable!==true||!sampleWriter(state,c,at,revision))state.idleCheck=null;
}

export function verifyIdleStall(state,c,r,at,revision){
  const p=state.idleCheck;
  if(!p)return;
  const sampled=p.pending?.direct?p.revision===revision:sampleWriter(state,c,at,revision);
  if(!sampled||!measuredLoad(r)||!within(at-r.sampledAt,12000)||r.cpuUsage>.4||
     r.availableMemoryBytes<Math.max(4*GiB,r.totalMemoryBytes*.25)){
    state.idleCheck=null;return;
  }
  p.admitted=revision;
  const quiet=p.pending?.quiet;
  if(p.pending&&(!quiet||at-quiet.at<p.observeMs||p.pending.ack!==p.checked||
     (p.last-quiet.seconds)*1000<p.observeMs-2000||p.writer-quiet.writer<p.observeMs-2000||r.sampledAt<=quiet.at))return;
  if(at-p.at<p.observeMs||(p.last-p.seconds)*1000<p.observeMs-2000||p.writer-p.at<p.observeMs-2000||
     r.sampledAt<p.at+p.observeMs-13000||
     !within(at-c.ioSettledAt,1000)||c.writeLatencyMs>80||c.indexWriteLatencyMs>100)return;
  state.idleCheck=null;
  // The count before this pause is immutable. Never turn an older hard
  // stop back on. The next normal healthy observation also still applies.
  // A disproved idle incident must not poison the type of an older debt
  // (e.g. a verified index flush followed by unrelated editor pressure).
  state.verifiedAt=p.at;
  state.recovery=p.previous;
  if(!p.guard?.pending)state.restGuard=p.guard;
  state.failures=p.failures;
  state.feedback.transientFailures--;
  state.disabled=false;state.disabledBy=null;
  state.cooldownUntil=Math.max(p.rest,p.at+60000);
  return p.loop?'loop':p.pending?'pending':'write';
}

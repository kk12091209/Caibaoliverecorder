import {within} from './live-system-resources.js';
import {recentCommit} from './live-write-observation.js';

// A remote writer samples every 200 ms. When the editor has been blocked
// it can still see "writing" long after that append returned. Stop work at
// the normal limit, then distinguish delivery lag from measured I/O.
// A missing, legacy or invalid sample can never enter this path.
export function checkWriterSample(state,c,at,active=false) {
  const p=state.awaitingWriter,q=c.ioProgress;
  const valid=q&&Number.isFinite(q.stamp)&&Number.isFinite(q.slowAt)&&
    Number.isFinite(q.slowMs)&&within(at-q.stamp,2500)&&
    q.stamp>=c.writerAdvancedAt&&q.stamp>=q.slowAt&&within(at-c.writerCheckedAt,1000);
  if(!p){
    // A short editor delay may itself account for the age of the
    // message. It still stops work and restarts the normal observation.
    const delayedTick=!active&&within(c.loopDelayMs,500)&&c.loopDelayMs>250&&q&&
      at-q.stamp>=c.loopDelayMs&&at-(state.lastStallAt??-Infinity)>=30000;
    if(!valid||c.recordingWriteHealthy!==false||!within(c.indexWriteLatencyMs,500)||
      !delayedTick&&!within(c.loopDelayMs,250)||c.ingestLagMs!==0||c.indexPending!==false||
      !Number.isFinite(q.writing)||!within(q.stamp-q.writing,500)||!within(q.measured,500)||
      at-q.stamp<=250||at-q.writing<=500||!within(at-q.writing,2500)||
      !within(at-q.at,3000)||c.writerSource==null||c.generation==null)return;
    if(delayedTick)state.lastStallAt=at;
    state.awaitingWriter={at,loop:c.loopDelayMs,start:q.writing,source:c.writerSource,generation:c.generation,details:q,seconds:c.sourceSeconds};
    return 'waiting';
  }
  state.awaitingWriter=null;
  if(!valid||p.source!==c.writerSource||p.generation!==c.generation||
     !within(at-p.at,2500)||q.stamp<p.details.stamp||q.slowAt<p.details.slowAt||
     q.bytes<p.details.bytes||q.media<p.details.media||q.pos<p.details.pos||
     c.sourceSeconds<p.seconds||c.indexPending!==false||c.ingestLagMs!==0)return 'unconfirmed';
  // Progress can jump over several packets while the main thread is busy.
  // A real slow completion remains visible even after newer fast appends.
  if(q.long>=p.at||q.rawLong>=p.start)return 'unconfirmed';
  if(q.slowAt>=p.start&&q.slowMs>500)return p.loop>250?'unconfirmed':'slow';
  if(c.recordingWriteHealthy===false&&(q.measured>500||c.indexWriteLatencyMs>500||
     q.writing!=null&&q.stamp-q.writing>500))return; // The ordinary hard gate has direct evidence.
  const confirmed=c.recordingWriteHealthy===true&&q.commitConfirmed&&q.stamp>p.details.stamp&&q.writing===null&&q.indexing===null&&
     q.at>Math.max(p.at,p.details.at)&&q.pos>p.details.pos&&c.sourceSeconds>p.seconds&&c.writerAdvancedAt>Math.max(p.at,p.details.stamp)&&
     q.bytes>p.details.bytes&&q.media>p.details.media&&recentCommit(c,at)&&c.ioSettledAt>p.at;
  if(confirmed&&within(c.loopDelayMs,p.followup?100:250))return 'resolved';
  // The first IPC delivery after a blocked tick can include the same
  // editor peak. Wait for ONE more independent, quiet receipt, still
  // within the original deadline. No recovery grant can start here.
  if(confirmed&&p.loop<=250&&!p.followup&&within(c.loopDelayMs,500)&&within(c.writeLatencyMs,80)&&
     within(c.indexWriteLatencyMs,100)&&within(at-q.stamp,500)){
    state.awaitingWriter={...p,followup:true,details:q,seconds:c.sourceSeconds};
    return 'waiting';
  }
  if(p.followup||!within(c.loopDelayMs,250)||!within(c.indexWriteLatencyMs,500)||
     !within(q.measured,500)||q.writing!=null&&(!within(q.stamp-q.writing,500)||
       q.writing!==p.details.writing&&c.writeLatencyMs>500))return 'unconfirmed';
  state.awaitingWriter=p;
  return 'waiting';
}

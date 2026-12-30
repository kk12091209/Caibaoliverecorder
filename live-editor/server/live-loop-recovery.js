import { GiB, measuredLoad, within } from './live-system-resources.js';

// Only event-loop incidents with a healthy independent writer are eligible.
// A write, encoder, thermal or other hard fault vetoes this path for the session.
export function noteLoopIncident(state,reason,c) {
  const old=state.loopRecovery,external=c?.writerAdvancedAt==null;
  if(old===false)return;
  if(reason!=='event-loop-pressure'||c?.writerSource==null||c.generation==null||
     c.recordingState!=='healthy'||c.recordingWriteHealthy!==true||c.ingestLagMs!==0||
     !within(c.writeLatencyMs,150)||!within(c.indexWriteLatencyMs,400)||
     !within(c.loopDelayMs,2000)||state.loopTried||
     !within(c.writerCheckedAt-(c.writerAdvancedAt??c.outputAdvancedAt),(external?2600:1000)+c.loopDelayMs)||
     old&&(old.source!==c.writerSource||old.generation!==c.generation||old.external!==external)){
    state.loopRecovery=false;
    return;
  }
  state.loopRecovery={source:c.writerSource,generation:c.generation,external};
}

// Bilibili's independent core reports output every two seconds. The in-process
// writers report it more frequently. Both clocks require fresh, advancing data.
function sample(track,c,r,at,active) {
  const output=c.writerAdvancedAt??c.outputAdvancedAt;
  const cpuLimit=active ? (track.software ? .48 : .58) : (track.software ? .18 : .32);
  if((c.writerAdvancedAt==null)!==track.external||c.writerSource!==track.source||c.generation!==track.generation||
     c.sourceReady!==true||c.recordingState!=='healthy'||c.recordingWriteHealthy!==true||
     !Number.isFinite(c.sourceSeconds)||c.sourceSeconds<0||!within(at-c.writerCheckedAt,1000)||
     !within(at-output,c.writerAdvancedAt==null?2600:1000)||
     c.indexPending!==false||c.ingestLagMs!==0||!within(c.loopDelayMs,active?100:75)||
     !within(c.writeLatencyMs,active?100:80)||!within(c.indexWriteLatencyMs,active?140:100)||
     !measuredLoad(r)||!within(at-r.sampledAt,12000)||r.cpuUsage>cpuLimit||
     r.availableMemoryBytes<Math.max(4*GiB,r.totalMemoryBytes*.25)||
     (r.source==='macos-native'&&r.thermal!=='nominal'))return;
  return output;
}

// Observe a full minute *after* cooldown. Time jumps, missed polls, stale
// resource readings or a stalled index cannot substitute for that minute.
export function loopTrial(track,c,r,at,revision,software){
  track.software=software;
  const output=sample(track,c,r,at,false);
  if(output===undefined){track.window=null;return;}
  let w=track.window;
  if(!w||w.revision!==revision-1||!within(at-w.checked,2500)||!within(at-w.indexAt,3200)||
    output<w.output||c.sourceSeconds<w.last||r.sampledAt<w.cpuAt||r.cores!==w.cores||
    w.software!==software||w.platform!==r.source){
    w=track.window={start:at,seconds:c.sourceSeconds,firstOutput:output,indexAt:at,
      platform:r.source,cores:r.cores,software};
  }
  if(c.sourceSeconds>w.last)w.indexAt=at;
  Object.assign(w,{last:c.sourceSeconds,output,checked:at,cpuAt:r.sampledAt,revision});
  if(at-w.start<60000||output-w.firstOutput<57000||w.last-w.seconds<57||r.sampledAt<=w.start)return;
  return {source:track.source,generation:c.generation,external:track.external,software,platform:r.source,cores:r.cores,
    checked:at,seconds:w.last,last:w.last,indexAt:w.indexAt,writerAt:output,cpuAt:r.sampledAt,
    expires:Math.min(output+(c.writerAdvancedAt==null?2600:1000),w.indexAt+3200,r.sampledAt+12000)};
}

export function observeLoopTrial(token,c,r,at){
  const p=token.proof;
  if(!p)return false;
  const output=sample(p,c,r,at,true);
  if(output===undefined||r.source!==p.platform||r.cores!==p.cores||
     !within(at-p.checked,2500)||!within(at-p.indexAt,3200)||
     output<p.writerAt||c.sourceSeconds<p.last||r.sampledAt<p.cpuAt)return false;
  if(c.sourceSeconds>p.last)p.indexAt=at;
  p.checked=at;p.writerAt=output;p.last=c.sourceSeconds;p.cpuAt=r.sampledAt;
  if(r.sampledAt>=token.startedAt+2000&&output>token.startedAt&&c.sourceSeconds>=p.seconds+2)p.measured=true;
  return true;
}

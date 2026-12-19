import {JITTER, usable, sameStreamClock, quickPair, middle} from './bili-clock-samples.js';

// Estimate the AAC frame grid from actual packets, not a container fps
// hint. This is only corroboration for a lost input clock. Never infer an
// audio format from non-AAC packets, preroll or a discontinuous sequence.
export function audioGrid(ingest,source,state,tag,ms) {
  if (!Number.isFinite(ms) || ms<0 || tag[11]>>4!==10 || tag[12]!==1) {state.audioGrid=null;return;}
  if (!state.audioGrid) {
    const head=Buffer.from(state.header.audio??'','base64');
    const config=head.length>=19 && head[11]>>4===10 && head[12]===0 ? head.readUInt16BE(13) : 0;
    const rate=[96000,88200,64000,48000,44100][(config>>7)&15];
    if (config>>11!==2 || !rate || (config&4) || ms>100) {state.audioGrid=null;return;}
    state.audioGrid={first:ms,period:1024000/rate,count:0};
  }
  const grid=state.audioGrid;
  if (Math.abs(ms-grid.first-grid.count*grid.period)>1.05) {state.audioGrid=null;return;}
  if (++grid.count===10) {
    ingest.xmlState(source.id).audio={first:grid.first,period:grid.period};
    state.audioGrid=null;
  }
}

// Use only normal-speed observations from the same written PTS epoch.
// Collapse both sides of an AVC reorder pair into one vote. The window
// is fixed in media time, so splitting the XML cannot change its result.
const SETTLE=16;
function measure(points) {
  const first=points[0], offsets=[];
  if (first.at>0 || first.output>.25 || first.input<first.output-.01) return;
  let pairs=0,through=0,lastAt=-Infinity;
  for (let i=0;i<points.length;i++) {
    const p=points[i],q=points[i+1],prev=points[i-1];
    if (!sameStreamClock(first,p)) return;
    if (prev && (p.output-prev.output>1.75 || p.output-prev.output<-.4)) return;
    through=Math.max(through,p.output);
    if (p.at>=SETTLE) break;
    if (p.at<2 || !usable(p)) continue;
    const paired=q?.at<SETTLE && quickPair(p,q);
    const beat=paired?middle(p,q,++i):p;
    if (beat.at-lastAt<.2) continue;
    if (beat.at-lastAt>2.5 && offsets.length) return;
    if (paired) pairs++;
    offsets.push(beat.output-beat.at);
    lastAt=beat.at;
  }
  if (offsets.length<10 || lastAt<SETTLE-2) return;
  offsets.sort((a,b)=>a-b);
  const mid=offsets.length>>1,quartile=offsets.length>>2;
  const spread=offsets.at(-quartile-1)-offsets[quartile];
  if (spread>JITTER+.05) return;
  const offset=(offsets[mid]+offsets[(offsets.length-1)>>1])/2;
  if (offset<.5 || offset>90) return;
  // A few pairs can corroborate a boundary. Moving already visible chat
  // needs a dominant cadence (two independent pairs per ordinary sample)
  // and a middle half narrower than the minimum shift we would act on.
  const tight=spread<=JITTER/2;
  return {origin:first.input-first.output,offset,first:first.output,through,
    paired:pairs>=3,stableBase:tight,canSmooth:tight && pairs*3>=offsets.length*2};
}

function keyGrid(store,source,tail) {
  const keys=store.all('SELECT time FROM keyframes WHERE source=? ORDER BY time '+(tail?'DESC':'ASC')+' LIMIT 5',source.id);
  if (keys.length!==5) return;
  const period=Math.abs(keys[4].time-keys[0].time)/4;
  if (period<1.5 || period>5 || keys.some((p,i)=>Math.abs(Math.abs(p.time-keys[0].time)-period*i)>.003)) return;
  return {period,time:keys[0].time-source.start};
}

// A CDN can zero its PTS. In that case neither a regular keyframe period
// nor an audio clock alone establishes continuity. Require both, a unique
// whole number of GOPs and agreement with the two independent arrival fits.
function resetAdvance(store,old,next,prior,now,guess) {
  if (!prior || !now || prior.period!==now.period) return;
  const a=keyGrid(store,old,true),b=keyGrid(store,next,false);
  if (!a || !b || b.time<0 || b.time>.25 || a.time>old.duration || old.duration-a.time>a.period+.25 ||
      Math.abs(a.period-b.period)>.002) return;
  const cycles=Math.round((guess-a.time+b.time)/a.period);
  const jump=a.time+cycles*a.period-b.time;
  if (cycles<1 || Math.abs(jump-guess)>Math.min(.65,a.period*.35)) return;
  const audio=jump*1000+now.first-prior.first;
  if (Math.abs(audio-Math.round(audio/prior.period)*prior.period)>1.75) return;
  return jump;
}

export function observeTimeline(store,source,window,points,audio) {
  if (audio && !window.audio) window.audio=audio;
  if (window.timing!==undefined || points.at(-1)?.at<SETTLE || !points.length) return;
  const fit=measure(points);
  window.timing=fit??null;
  if (!fit || !(source.start>0) || window.xmlChanged || window.outOfOrder) return;
  const old=store.get(`SELECT s.id,s.start,s.wall,s.duration,c.window FROM sources s
    LEFT JOIN bili_chat_clock c ON c.source=s.id WHERE s.session=? AND s.start<?
    AND s.closed=2 AND s.error='' ORDER BY s.start DESC LIMIT 1`,source.session,source.start);
  if (!old?.window || !(old.duration>0)) return;
  const delta=(Date.parse(source.wall)-Date.parse(old.wall))/1000;
  if (!Number.isFinite(delta) || delta<old.duration || delta-old.duration>90 || Math.abs(source.start-old.start-delta)>.025) return;
  const prior=JSON.parse(old.window),prev=prior.timing;
  if (!prior.sealed || !prev || prior.outOfOrder || prior.xmlChanged) return;
  const last=prior.anchors.at(-1);
  if (!usable(last) || Math.abs(last.input-last.output-prev.origin)>.01 ||
      delta<last.at || delta-last.at>90) return;
  if (store.get('SELECT COUNT(*) AS n FROM sources WHERE session=? AND start BETWEEN ? AND ?',
      source.session,old.start,source.start).n!==2) return;
  const guess=delta+prev.offset-fit.offset;
  const original=fit.origin>0 && prev.origin>0;
  if (!fit.paired && (!original || prev.reference===undefined)) return;
  const advance=original ? fit.origin-prev.origin :
    resetAdvance(store,old,source,prior.audio,window.audio,guess);
  if (!Number.isFinite(advance) || advance+fit.first<=old.duration ||
      Math.abs(advance-guess)>2*JITTER) return;
  // EndFile can emit the same presentation timestamp as the new first
  // frame, just beyond the final DTS. Do not make the ensuing prefetch
  // the time base of every later segment. A genuine overlap still fails.
  const repeated=original && points[0].input===last.input &&
    last.output>old.duration && last.output-old.duration<=.125;
  if (advance+fit.first<=last.output && !repeated) return;
  const reference=(prev.carry??prev.reference??prev.offset)+delta-advance;
  if (Math.abs(reference-fit.offset)>2*JITTER) return;
  // The reference inherits the uncertainty of its original measurement,
  // even when we can trace its PTS through several precise segments.
  fit.stableBase=prev.stableBase===true;
  // A repeated boundary or a clock without enough independent pairs can
  // preserve the reference for the next fit, never retime or restore rows.
  if (repeated || !fit.paired) {
    fit.carry=reference;
    return;
  }
  Object.assign(fit,{reference,previous:old.id,advance});
}

// Limit the effect of a change in transport latency. Only adjust messages
// already placed on locally supported pictures. Never promote a gap here.
export function smoothTime(timing,points,low,elapsed,time,closed,duration) {
  if (!timing?.canSmooth || !timing.stableBase || !Number.isFinite(timing.reference) || elapsed<=SETTLE ||
      Math.abs(timing.reference-timing.offset)<JITTER/2) return time;
  const a=points[low-1],b=points[low];
  if (!usable(a) || !usable(b) || !sameStreamClock(a,b) || b.at-a.at>2.5 ||
      b.output-a.output>2 || Math.abs(b.input-b.output-timing.origin)>.01) return time;
  const residual=elapsed+timing.offset-time;
  if (Math.abs(residual)>2*JITTER) return time;
  // Prefer a session offset to packet jitter, but retain local motion.
  // Fade the adjustment in rather than jumping at the end of the fit.
  const shift=.75*(timing.reference-timing.offset)+.25*Math.max(-JITTER,Math.min(JITTER,residual));
  const result=time+Math.min(1,(elapsed-SETTLE)/5)*Math.max(-JITTER,Math.min(JITTER,shift));
  if (result<0 || (closed && result>=duration)) return time;
  return result;
}

// XML receipts have millisecond resolution. A final reordered AVC frame can
// be written just past the indexed DTS duration. Use the preceding recorded
// frame only for a receipt in that final tick, never after it.
export function lastVisibleFrame(store,source,timing,points,elapsed,duration) {
  const last=points.at(-1),prev=points.at(-2);
  if (timing?.reference===undefined || !usable(last) || elapsed>last.at || last.at-elapsed>.001 ||
      last.output<=duration || last.output-duration>.125 || !quickPair(points.at(-3),prev) ||
      !sameStreamClock(prev,last) || Math.abs(last.input-last.output-timing.origin)>.01 ||
      prev.output>=duration || duration-prev.output>.125 || last.at-prev.at>1.25 ||
      Math.abs(elapsed+timing.reference-prev.output)>JITTER) return;
  const at=source.start+prev.output;
  if (store.get('SELECT 1 FROM chunks WHERE source=? AND start<=? AND end>=? LIMIT 1',source.id,at,at))
    return {state:'aligned',time:prev.output};
}

// The new opening may be a rapid prefetch whose packet arrival times
// are unusable. Require both independent media grids for this fallback,
// even when the two sources report the same original PTS epoch.
export function verifiedHandoff(store,old,next,prior,current,delta) {
  const a=prior.timing,b=current.timing;
  if (!a || b?.previous!==old.id || !b.paired || b.reference===undefined ||
      current.outOfOrder || !Number.isFinite(b.advance)) return;
  const guess=delta+a.offset-b.offset;
  const jump=resetAdvance(store,old,next,prior.audio,current.audio,guess);
  if (jump===undefined || Math.abs(jump-b.advance)>.005) return;
  const last=prior.anchors.at(-1);
  if (!usable(last) || Math.abs(last.input-last.output-a.origin)>.01 ||
      Math.abs(last.output-last.at-a.offset)>2*JITTER || b.through>next.duration) return;
  const values=[a.offset-jump,b.offset-delta,b.reference-delta];
  const low=Math.min(...values),high=Math.max(...values);
  if (high-low>2*JITTER) return;
  return {low:Math.min(low,high-JITTER),high:Math.max(high,low+JITTER),
    offset:(low+high)/2,past:Math.min(a.offset,a.reference??a.offset)-JITTER,
    first:b.first,through:b.through};
}

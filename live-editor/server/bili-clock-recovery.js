import {
  JITTER, SEARCH, MAX_SPAN, PAIR_DISTANCE, PAIR_SEARCH, usable,
  sameStreamClock, steady, interpolate, pairedTime, monotone, continuous,
  quickPair, middle, insidePair
} from './bili-clock-samples.js';

// A fit applies to one interval of an immutable XML read window. Do not
// retain it across reads: a new anchor can settle a pending measurement.
export const waitForClock=Symbol('pending clock');
function interpolateFit(a,b) {
  return elapsed=>interpolate(a,b,elapsed);
}

// A normal media second can contain both single samples and rapid AVC
// pairs. Treat each pair as one observation. Three independent observations
// must all be compatible with the same offset to within the jitter bound.
export function* clockGroups(beats,point,step) {
  for (let j=beats.length-1;j>0;j--) {
    const b=beats[j],right=step*(point.at-b.at);
    if (right>MAX_SPAN) break;
    const advance=step*(point.output-b.output);
    // A trailing B frame inside a preceding pair may move slightly
    // backwards. It can corroborate an offset, never a negative rate.
    if (right<.25 || (advance<=0 && (step<0 || b.single || !point.single || advance<-.125))) continue;
    for (let i=j-1;i>=0;i--) {
      const a=beats[i],span=step*(point.at-a.at);
      if (span>MAX_SPAN) break;
      if (span<.75 || step*(b.at-a.at)<.25 || step*(b.output-a.output)<=0) continue;
      const lo=Math.min(a.offset,b.offset,point.offset),hi=Math.max(a.offset,b.offset,point.offset);
      if (hi-lo>2*JITTER) continue;
      const median=a.offset+b.offset+point.offset-lo-hi;
      yield {lo,hi,median,at:a.at,edge:beats[0],first:a};
    }
  }
}

function corroborate(left,right,beats,wall) {
  for (const group of left) {
    const drift=wall>MAX_SPAN?Math.min(JITTER,(right.at-group.at)*.04):0;
    if (Math.max(group.hi,right.hi)-Math.min(group.lo,right.lo)>3*JITTER+drift ||
        Math.abs(group.median-right.median)>2*JITTER+drift) continue;
    // Use the two local medians for drift. Nearby packets refine the
    // result, but a late burst cannot pull it by more than one jitter band.
    const first=group.edge,last=beats.find(p=>p.offset>=group.median-2*JITTER)??right.first;
    const slope=(right.median-group.median)/(right.at-group.at);
    const edgeSlope=(last.offset-first.offset)/(last.at-first.at);
    return elapsed=>{
      const fit=group.median+slope*(elapsed-group.at);
      const measured=first.offset+edgeSlope*(elapsed-first.at);
      return elapsed+fit+Math.max(-JITTER,Math.min(JITTER,(measured-fit)/2));
    };
  }
}

// Two independently timed pairs at the original cadence can settle a
// short recovery earlier. Both centers must agree with the preceding group.
function resumedPairs(left,previous,point) {
  if (!previous || previous.single || point.single) return;
  const span=point.at-previous.at;
  if (span<.5 || span>2 || Math.abs(point.offset-previous.offset)>.1) return;
  const group=left.find(g=>Math.abs(g.median-point.offset)<=JITTER &&
    Math.abs(g.median-previous.offset)<=JITTER &&
    Math.max(g.hi,point.offset,previous.offset)-Math.min(g.lo,point.offset,previous.offset)<=2*JITTER);
  if (group) return interpolateFit({at:group.at,output:group.at+group.median},previous);
}

// The recorder emits both adjacent written frames when reads stop for
// more than a second. Video may catch up in one packet or across several
// packets. A changed PTS origin, or a broken sequence, ends the search.
export function trustedOrBurst(points,i,p) {
  if (usable(p)) return true;
  const prev=points[i-1];
  return prev && sameStreamClock(prev,p) && p.output-prev.output>=.75 && p.at-prev.at<.25;
}
function burstClock(points,low,closed) {
  const a=points[low-1],b=points[low],wall=b.at-a.at,media=b.output-a.output;
  if (wall>2*MAX_SPAN || Math.abs(media)>.75 || wall-media<=JITTER ||
      !trustedOrBurst(points,low-1,a) || !trustedOrBurst(points,low,b) || !sameStreamClock(a,b)) return;
  const left=[];
  for (const step of [-1,1]) {
    const before=step<0,from=before?low-1:low,edge=points[from],beats=[];
    for (let i=from;Math.abs(i-from)<SEARCH;i+=step) {
      const p=points[i],next=points[i+step];
      if (!p) {
        if (!before && !closed) return waitForClock;
        break;
      }
      if (Math.abs(p.at-edge.at)>2*MAX_SPAN || !sameStreamClock(a,p)) break;
      if (i!==from) {
        const prior=points[i-step];
        const move=step*(p.output-prior.output),dt=step*(p.at-prior.at);
        if (dt<0 || dt>8 || move<-.75 || move>1.5) break;
        // A sampler-marked burst still proves the PTS origin. Never use
        // its arrival time to fit the clock, or skip other untrusted rows.
        if (!usable(p)) {
          const previous=points[i-1];
          if (!previous || p.output-previous.output<.75 || p.at-previous.at>=.25) break;
          continue;
        }
        if (!before && dt<.25 && move>=.75) break;
      }
      if (!usable(p) || (!before && p.at-b.at<.25)) continue;
      if (!before && beats.length===1 && beats[0].single && steady(points[low-2],a) &&
          steady(beats[0].single,p) && Math.abs(beats[0].offset-(a.output-a.at))<=JITTER)
        return interpolateFit(a,beats[0].single);
      if (!before && !next && !closed) return waitForClock;
      const paired=before?quickPair(next,p):quickPair(p,next);
      if (paired && !sameStreamClock(a,next)) break;
      const point=paired?middle(p,next,i):{at:p.at,output:p.output,single:p};
      if (paired) i+=step;
      point.offset=point.output-point.at;
      if (!before && beats.length===1 && point.at-beats[0].at<.25) beats.length=0;
      if (!before) {
        const fast=resumedPairs(left,beats.at(-1),point);
        if (fast) return fast;
      }
      for (const group of clockGroups(beats,point,step)) {
        if (before) left.push(group);
        else {
          const fit=corroborate(left,group,beats,wall);
          if (fit) return fit;
        }
      }
      beats.push(point);
      if (beats.length>=PAIR_SEARCH || (before && left.length>PAIR_SEARCH)) break;
    }
    if (!left.length) return;
  }
}

// Some AVC streams have no ordinary one-second beats. A stall can split
// their alternating PTS pairs, followed by several GOPs in one read. Only
// bridge a short stall when three independent pairs on EACH side agree.
// Timestamps inside the drain are evidence of saved frames, never a rate.
function pairedCatchUp(points,low,elapsed,closed,duration) {
  if (!low || !points[low]) return;
  // Allow a full catch-up window plus the three confirming pairs.
  const limit=PAIR_SEARCH+3*PAIR_DISTANCE;
  let split=low;
  // The pause starts at the center of the final pair, not its second packet.
  if (points[low+1] && quickPair(points[low-1],points[low]) &&
      elapsed>=middle(points[low-1],points[low]).at) split++;
  // A delayed B frame can finish the last complete pair just before the
  // stall. It is part of that pair, not an independent wall-clock beat.
  if (insidePair(points,split,1.25)) {
    if (!points[split+1]) return closed ? undefined : waitForClock;
    if (points[split+1].at-points[split].at>=1.5) split++;
  }
  for (;split>0 && low-split<limit;split--) {
    const a=points[split-1],b=points[split];
    if (elapsed-b.at>1.25) return;
    if (b.at-a.at>=1.5 && b.output-a.output<=0.5) break;
  }
  if (!split || low-split===limit) return;
  const a=points[split-1],b=points[split];
  if (!usable(a) || b.at-a.at>MAX_SPAN || !sameStreamClock(a,b)) return;
  const valid=i=>{
    const p=points[i-1],q=points[i],step=q.output-p.output;
    return usable(p) && usable(q) && sameStreamClock(a,p) && sameStreamClock(a,q) &&
      q.at>=p.at && (i===split || q.at-p.at<=2) && step<=1.25 &&
      (step>=-0.125 || (i===split-1 && insidePair(points,i,1.25)));
  };
  if (!valid(split)) return;
  const triple=(x,y,z)=>y.index-x.index<=PAIR_DISTANCE && z.index-y.index<=PAIR_DISTANCE &&
    z.at-x.at>=0.75 && z.at-x.at<=MAX_SPAN && y.at-x.at>=0.25 && z.at-y.at>=0.25 &&
    y.output>x.output && z.output>y.output;
  const left=[];
  for (let i=split-1;i>0 && split-i<=2+2*PAIR_DISTANCE && left.length<3;i--) {
    if (!valid(i)) return;
    if (quickPair(points[i-1],points[i])) left.unshift(middle(points[i-1],points[i],i));
  }
  if (left.length!==3 || !triple(...left) || split-left[2].index>2) return;
  const edge=left[2];
  const start=edge.index===split-1 || (insidePair(points,split-1,1.25) && a.output<edge.output) ? edge : a;
  const offsets=[...left,start].map(p=>p.output-p.at);
  if (start.output<left[2].output || start.at-left[2].at>1.25 ||
      Math.max(...offsets)-Math.min(...offsets)>JITTER) return;
  if (elapsed<start.at)
    return elapsed>=edge.at && insidePair(points,split-1,1.25) ? interpolateFit(edge,start) : undefined;
  const right=[];
  for (let i=split+1;i<split+limit;i++) {
    const p=points[i-1],q=points[i];
    if (!q) return closed ? undefined : waitForClock;
    if (q.at-b.at>MAX_SPAN || !valid(i)) return;
    if (!quickPair(p,q)) continue;
    right.push(middle(p,q,i));
    if (right.length<3) continue;
    const [x,y,z]=right;
    if (x.at-b.at>1.25) return;
    if (triple(x,y,z)) {
      const times=offsets.concat(right.map(point=>point.output-point.at));
      if (Math.max(...times)-Math.min(...times)<=JITTER && x.output-b.output>=1.25) {
        if (elapsed>x.at || (closed && z.output>=duration)) return;
        return interpolateFit(start,x);
      }
    }
    right.shift();
  }
}

// Recover the short interval on either side of a pause only when the same
// verified input clock covers it. During the first burst, packet arrivals
// do not give a playback rate. Join the fitted clock to a steady frame
// before allowing individual packet timestamps to take over again.
const EDGE_SECONDS=2;
function resumedClock(points,index,fit,closed) {
  const q=points[index],start={at:q.at,output:fit(q.at)};
  for (let j=index+1;j<points.length && j-index<SEARCH;j++) {
    const s=points[j];
    if (s.at-q.at>EDGE_SECONDS || !sameStreamClock(q,s)) break;
    if (!usable(s) || s.at-q.at<.25) continue;
    if (!points[j+1] && !closed) return waitForClock;
    const end=quickPair(s,points[j+1])?middle(s,points[j+1],j+1):s;
    if (end!==s) j++;
    const dt=end.at-start.at;
    if (Math.abs(end.output-start.output-dt)<=Math.min(JITTER,dt*.4))
      return t=>t>end.at ? undefined : interpolate(start,end,t);
  }
  return !closed && points.at(-1).at-q.at<EDGE_SECONDS ? waitForClock : fit;
}

// A dense XML batch can hold many receipts for the same stalled interval.
// Memoize the evidence only for this read, never across a new clock sample.
function nearbyFit(points,index,closed,duration,memo) {
  if (memo?.edge?.index===index) return memo.edge;
  const at=(points[index-1].at+points[index].at)/2;
  const paired=pairedCatchUp(points,index,at,closed,duration);
  const fit=paired??burstClock(points,index,closed);
  const join=fit===waitForClock ? waitForClock :
    !paired && fit ? resumedClock(points,index,fit,closed) : undefined;
  const result={index,fit,join};
  if (memo) memo.edge=result;
  return result;
}

// A sparse GOP can put more than a second between two adjacent packet
// pairs. If their shared clock is already known, keep it on both edges.
function supportedPairInterval(points,i) {
  const a=points[i-1],b=points[i];
  return b.at-a.at<1.5 && quickPair(points[i-2],a) && quickPair(b,points[i+1]) &&
    pairedTime(points,i,(a.at+b.at)/2,false,0)?.state==='aligned';
}

export function adjacentClock(points,low,t,closed,duration,memo,joining) {
  const a=points[low-1],b=points[low];
  if (!a || !b || !sameStreamClock(a,b)) return;
  for (const dir of [-1,1]) {
    if (joining && dir>0) return;
    for (let i=low+dir;i>0 && i<points.length && Math.abs(i-low)<=SEARCH;i+=dir) {
      const p=points[i-1],q=points[i];
      if ((dir<0?t-q.at:p.at-t)>EDGE_SECONDS) break;
      if (!sameStreamClock(p,a) || !sameStreamClock(q,b) ||
          !trustedOrBurst(points,i-1,p) || !trustedOrBurst(points,i,q)) break;
      const wall=q.at-p.at,media=q.output-p.output;
      if (wall<=1 || wall-media<=JITTER || Math.abs(media)>.75) continue;
      if (joining && supportedPairInterval(points,i)) return;
      const recovery=nearbyFit(points,i,closed,duration,memo);
      const fit=joining ? recovery.join : recovery.fit;
      if (!fit) break;
      if (fit===waitForClock) return {state:'pending',time:t};
      const time=fit(t);
      if (time>=0 && (!closed || time<duration)) return {state:'aligned',time};
      break;
    }
  }
}

// Drift around one beat need not erase an established buffer offset. Look
// only at a contiguous run of trusted samples with the same PTS origin.
// Stop at the first proof so appending to the XML will not change the fit.
// A missing right endpoint can still arrive while the XML is open.
function supportedRun(points,low,closed,paired) {
  const a=points[low-1],b=points[low];
  // AVC pairs consume two samples per beat. Count enough packets to
  // cover the same time horizon on both sides of a stall.
  const limit=paired?16:8;
  let first=low-1;
  while (first>0 && low-first<limit && a.at-points[first-1].at<=4 &&
      continuous(points[first-1],points[first]) && sameStreamClock(points[first-1],b)) first--;
  for (let j=low;j<low+limit;j++) {
    const end=points[j];
    if (!end) return closed ? false : undefined;
    if (j>low && (end.at-b.at>4 || !continuous(points[j-1],end) || !sameStreamClock(a,end))) break;
    for (let i=first;i<low && j-i>=4;i++) {
      const wall=end.at-points[i].at,media=end.output-points[i].output;
      if (wall<2) break;
      if (media>=1.5 && Math.abs(wall-media)<=Math.min(wall*0.4,1.25)) return true;
    }
  }
  return false;
}

// One late 1 Hz read can be followed by a short interval as the writer
// catches up. Use the surrounding clocks only for an isolated spike. A new
// buffer offset, an AVC pair, or a PTS cut must keep its own projection.
function singleLateBeat(points,low,elapsed,closed,duration) {
  const a=points[low-1],b=points[low];
  const i=b.at-a.at>b.output-a.output ? low : low-1;
  const left=points[i-1],beat=points[i],right=points[i+1];
  if (!continuous(left,beat) || !continuous(beat,right) || !steady(points[i-2],left)) return;
  const before=beat.output-left.output,after=right.output-beat.output;
  if (Math.abs(before-1)>.1 || Math.abs(after-1)>.1 ||
      beat.at-left.at-before<=JITTER || after-(right.at-beat.at)<=JITTER ||
      Math.abs(right.at-left.at-(right.output-left.output))>.1) return;
  if (!closed && !points[i+2]) return {state:'pending',time:elapsed};
  if (!steady(right,points[i+2]) || elapsed<left.at || elapsed>right.at) return;
  const time=interpolate(left,right,elapsed);
  if (!closed || time<duration) return {state:'aligned',time};
}

// A sequence of pairs can be interrupted by single timestamps. End both
// adjacent intervals at the same center; do not use opposite ends of a
// rapid pair as individual clock samples. Never infer an absence of video.
export function localTime(points,low,elapsed,closed,duration,paired) {
  if (!continuous(points[low-1],points[low])) return;
  if (paired && quickPair(points[low-1],points[low])) {
    low+=(points[low-1].at+points[low].at)/2<=elapsed ? 1 : -1;
    if (!continuous(points[low-1],points[low])) return;
  }
  const a=points[low-1],b=points[low],p=points[low-2],q=points[low+1];
  const left=paired && quickPair(p,a),right=paired && quickPair(b,q);
  if (!left && right && b.output-a.output>=1 && steady(a,b)) return;
  if (!left && !right && (steady(a,b) || (!q && b.at-a.at<0.2))) return;
  if (!closed && !q) return {state:'pending',time:elapsed};
  // The delayed last packet of a stall is often followed immediately by
  // a burst. Earlier trustworthy samples cannot certify that edge. Let
  // the ordinary before/after check establish whether video caught up.
  if (q && (!usable(q) || !sameStreamClock(b,q))) return;
  if (!left && !right) {
    const compensated=singleLateBeat(points,low,elapsed,closed,duration);
    if (compensated) return compensated;
  }
  const support=supportedRun(points,low,closed,paired);
  if (support===undefined) return {state:'pending',time:elapsed};
  if (!support) return;
  let time;
  if (left || right) {
    let from=left ? middle(p,a) : a,to=right ? middle(b,q) : b;
    if (quickPair(a,b)) {
      const center=middle(a,b);
      if (center.at<=elapsed) from=center;
      else to=center;
    }
    if (from.at>elapsed || to.at<elapsed || from.at>=to.at || from.output>=to.output) return;
    time=interpolate(from,to,elapsed);
  } else {
    if (b.at<=a.at || a.at>elapsed || b.at<elapsed) return;
    time=monotone(points,low-1,b,elapsed);
  }
  if (!closed || time<duration) return {state:'aligned',time};
}

export function recoveryTime(anchors,low,elapsed,closed,sealed,duration,paired,memo) {
  const a=anchors[low-1],b=anchors[low];
  let fit;
  // Only the actual pause has one fit for its entire interval. A
  // neighboring fast pair can be split at its midpoint, so always
  // evaluate those edge receipts individually.
  const wall=a && b ? b.at-a.at : 0;
  if (memo && wall>=1.5 && memo.low===low) fit=memo.fit;
  else {
    if (paired && a && b) fit=pairedCatchUp(anchors,low,elapsed,closed,duration);
    if (!fit && wall>1) {
      if (paired && supportedPairInterval(anchors,low)) {
        const direct=pairedTime(anchors,low,elapsed,sealed,duration);
        if (direct?.state==='aligned') return direct;
      }
      fit=burstClock(anchors,low,closed);
    }
    if (memo && wall>=1.5) { memo.low=low; memo.fit=fit; }
  }
  if (fit===waitForClock) return {state:'pending',time:elapsed};
  if (fit) {
    const time=fit(elapsed);
    if (time>=0 && (!closed || time<duration)) return {state:'aligned',time};
  }
  const joined=adjacentClock(anchors,low,elapsed,closed,duration,memo,true);
  if (joined) return joined;
  if (paired) return pairedTime(anchors,low,elapsed,sealed,duration);
}

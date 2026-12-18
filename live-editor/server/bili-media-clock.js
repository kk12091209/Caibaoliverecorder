// All times are seconds within ONE FLV, except input (original PTS with an
// arbitrary origin). at is the frame's monotonic arrival time relative to
// XML opening, possibly negative for the opening GOP. output is saved PTS.
// Only written frames are sampled. Group flush time is never a clock anchor.
const JITTER = 0.35;
const SEARCH = 72; // ~1 Hz, including a minute of buffered video and its edges
const MAX_SPAN = 6;
const PAIR_DISTANCE = 3; // one ordinary sample at most between consecutive pairs
const PAIR_SEARCH = 24;

function usable(point) {
  return point?.reliable === true && Number.isFinite(point.at) &&
    Number.isFinite(point.input) && Number.isFinite(point.output) && point.output >= 0;
}

function sameStreamClock(a, b) {
  return Math.abs((b.input - a.input) - (b.output - a.output)) <= 0.01;
}

// A single timestamp after reconnect may describe a prebuffered packet.
// Require two observations moving at video speed to establish a local offset.
function steady(a, b) {
  if (!usable(a) || !usable(b)) return false;
  const wall = b.at - a.at, media = b.output - a.output;
  return wall >= 0.2 && wall <= MAX_SPAN && media > 0 &&
    Math.abs(wall - media) <= Math.min(JITTER, wall * 0.4) && sameStreamClock(a, b);
}

function interpolate(a, b, time) {
  return a.output + (time - a.at) * (b.output - a.output) / (b.at - a.at);
}

// EndFile samples the last written frame even if less than 200 ms have
// passed. This pair may extend an existing steady clock, never start one.
// Require its own cadence as well as input/output continuity on both sides.
function shortTail(points, duration) {
  const i=points.length-1;
  if (i<2) return false;
  const prev=points[i-2], a=points[i-1], b=points[i];
  if (!usable(b) || b.output>duration || !steady(prev,a)) return false;
  const wall=b.at-a.at, media=b.output-a.output;
  return wall>0 && wall<0.2 && media>0 && b.input>a.input &&
    Math.abs(wall-media)<=Math.min(0.025,wall*0.2) &&
    sameStreamClock(a,b) && sameStreamClock(prev,b);
}

// RecordingClockSampler emits both sides of a >500 ms PTS step. An
// advance of 750 ms in under 250 ms is marked as an unreliable burst.
function pairedStep(wall,media) {
  return wall>=0 && wall<0.25 && media>0.5 && media<0.75;
}

// Probe once per read, not once per message on ordinary one-Hz video.
export function hasPairedSteps(points,first=1) {
  for (let i=first;i<points.length;i++) {
    const a=points[i-1],b=points[i];
    if (pairedStep(b.at-a.at,b.output-a.output)) return true;
  }
  return false;
}

// Nearby video PTS values can alternate by >500 ms at almost the same
// receive tick. Require at least three independent pairs in one timeline.
function pairedTime(points, low, elapsed, sealed, duration) {
  if (!low || !usable(points[low-1])) return;
  const center=points[low-1], pairs=[];
  // For a sealed tail, measure the last cadence at the last written frame.
  // Otherwise a later chat receipt can push its supporting pairs out of
  // view. The separate limit from the receipt to the last pair still applies.
  const reference=sealed && low===points.length ? center.at : elapsed;
  // Inspect at most three pairs per side. Never connect across a missing
  // timestamp, a PTS rewrite, or a pause followed by a buffered catch-up.
  for (const direction of [-1,1]) {
    let found=0;
    for (let i=direction<0?low-1:low;i>0 && i<points.length && Math.abs(i-low)<PAIR_SEARCH;i+=direction) {
      const a=points[i-1],b=points[i];
      if (!usable(a) || !usable(b) || reference-a.at>MAX_SPAN || b.at-elapsed>MAX_SPAN ||
          !sameStreamClock(center,a) || !sameStreamClock(center,b)) {
        if (i===low) return;
        break;
      }
      const wall=b.at-a.at, media=b.output-a.output;
      // EndFile may flush a final B frame inside the immediately preceding
      // pair. It cannot start a new cadence, but it need not hide that pair.
      const finalB=sealed && low===points.length && i===low-1 && endsInsidePair(points);
      if (wall<0 || wall>2 || (media< -0.125 && !finalB) || media>2 || Math.abs(media-wall)>1) {
        if (i===low) return;
        break;
      }
      if (!pairedStep(wall,media)) continue;
      const mark=middle(a,b,i);
      if (direction<0) pairs.unshift(mark);
      else pairs.push(mark);
      if (++found===3) break;
    }
  }
  for (let i=2;i<pairs.length;i++) {
    const a=pairs[i-2],b=pairs[i-1],c=pairs[i];
    if (b.index-a.index>PAIR_DISTANCE || c.index-b.index>PAIR_DISTANCE) continue;
    if (c.at-a.at<0.75 || b.at-a.at<0.25 || c.at-b.at<0.25 || c.at-a.at>MAX_SPAN) continue;
    const x=a.output-a.at,y=b.output-b.at,z=c.output-c.at;
    const min=Math.min(x,y,z),max=Math.max(x,y,z);
    if (max-min>JITTER || b.output<=a.output || c.output<=b.output) continue;
    if (a.at<=elapsed && elapsed<=c.at) {
      const time=elapsed<=b.at ? interpolate(a,b,elapsed) : interpolate(b,c,elapsed);
      if (time>=0 && (!sealed || time<duration)) return {state:'aligned',time};
    }
    // The very last frame need not end a pair. Authorize a missing tail
    // only if even the smallest supported offset and the actual final
    // sample both put it beyond the file by the full jitter margin.
    if (sealed && low>=points.length-1 && i===pairs.length-1 && elapsed>c.at && elapsed-c.at<MAX_SPAN) {
      const last=points.at(-1);
      if (last.at-c.at<=1.25 && usable(last) && sameStreamClock(center,last) &&
          last.output-last.at>=min-JITTER && last.output-last.at<=max+JITTER) {
        if (elapsed<=last.at && last.output>c.output) {
          const time=last.at-c.at<0.2 ? elapsed+z : interpolate(c,last,elapsed);
          if (time<duration) return {state:'aligned',time};
        }
        if (elapsed>last.at+JITTER && elapsed+min>duration+JITTER &&
            last.output+(elapsed-last.at)>duration+JITTER) return {state:'gap',time:elapsed};
      }
    }
  }
  // A subsequent sample may complete a third pair. Do not publish a raw
  // time now that a full-file read would immediately correct.
  if (!sealed && pairs.length && points.at(-1).at<elapsed+MAX_SPAN) {
    const last=pairs.at(-1),previous=pairs.at(-2);
    // Two centers already to the right, or too many intervening ordinary
    // samples, rule out any new triple bracketing this receipt.
    if (points.length-last.index<=PAIR_DISTANCE && (last.at<=elapsed ||
        (previous && previous.at<=elapsed && last.index-previous.index<=PAIR_DISTANCE)))
      return {state:'pending',time:elapsed};
  }
}

// Adjacent PTS samples may step back by a few frames when composition
// order changes. Never interpolate a negative slope across this step.
function monotone(points, left, b, elapsed) {
  const a=points[left],prev=points[left-1];
  let from=a.output;
  if (prev?.output>from && prev.output-from<=0.125 && usable(prev) &&
      a.at-prev.at<=1 && sameStreamClock(prev,a)) from=prev.output;
  return from+Math.max(0,b.output-from)*(elapsed-a.at)/(b.at-a.at);
}

function continuous(a,b) {
  if (!usable(a) || !usable(b) || !sameStreamClock(a,b)) return false;
  const wall=b.at-a.at,media=b.output-a.output;
  return wall>=0 && wall<=2.25 && media>=-0.125 && media<=2 && Math.abs(wall-media)<=1.5;
}

function quickPair(a,b) {
  return a && b && pairedStep(b.at-a.at,b.output-a.output) && usable(a) && usable(b) && sameStreamClock(a,b);
}

function middle(a,b,index) {
  return {at:(a.at+b.at)/2,output:(a.output+b.output)/2,index};
}

function endsInsidePair(points) {
  const a=points.at(-3),b=points.at(-2),last=points.at(-1);
  return quickPair(a,b) && usable(last) && sameStreamClock(b,last) &&
    last.at>=b.at && last.at-b.at<.25 && last.output>=a.output && last.output<=b.output;
}

function cadenceRange(beats) {
  if (beats.length!==4 || beats[3].at-beats[0].at<1.5 || beats[3].at-beats[0].at>MAX_SPAN) return;
  for (let i=1;i<beats.length;i++) {
    const a=beats[i-1],b=beats[i];
    if (b.at-a.at<.25 || b.at-a.at>2 || b.output<=a.output) return;
  }
  const offsets=beats.map(p=>p.output-p.at);
  const low=Math.min(...offsets),high=Math.max(...offsets);
  if (high-low<=JITTER) return {low,high};
}

// Save only a bounded summary before the rolling window loses the opening.
// A prefetched packet proves its original and saved PTS, never its arrival
// offset. That requires four independent, reliable beats after opening.
export function openingInputClock(points) {
  const first=points[0];
  if (!first) return;
  if (first.at>=0 || first.output>.25 || first.input<=first.output) return null;
  const beats=[];
  for (let i=0;i<SEARCH;i++) {
    const p=points[i],q=points[i+1];
    if (!p) return;
    if (p.at>MAX_SPAN || !sameStreamClock(first,p)) return null;
    if (i && (p.output-points[i-1].output>1.75 || p.output-points[i-1].output<-.25)) return null;
    if (p.at<0 || !usable(p)) { beats.length=0; continue; }
    if (!q) return;
    if (quickPair(p,q)) {
      if (!sameStreamClock(first,q)) return null;
      beats.push(middle(p,q,++i));
    } else beats.push(p);
    if (beats.length>4) beats.shift();
    if (beats[0].at>1.25) return null;
    const range=cadenceRange(beats);
    if (range && range.low>=1.5) return {...range,first:first.output,origin:first.input-first.output,
      through:beats[3].output};
  }
  return null;
}

// A stall may begin before the recorder declares a handoff. A late receipt
// is transferable only if the two files independently establish the same
// original PTS clock. A new CDN timestamp origin must fail this check.
export function sharedInputClock(points,opening,delta) {
  const last=points.at(-1);
  if (!opening || !usable(last) || opening.origin+opening.first<=last.input) return;
  const beats=[];
  let end=points.length-1;
  if (endsInsidePair(points)) end--;
  for (let i=end;i>=end-6;i-=2) {
    const a=points[i-1],b=points[i];
    if (!quickPair(a,b) || !sameStreamClock(last,a) || !sameStreamClock(last,b)) return;
    beats.unshift(middle(a,b,i));
  }
  const tail=cadenceRange(beats);
  if (!tail || last.output-last.at<tail.low-JITTER || last.output-last.at>tail.high+JITTER) return;
  const shift=last.input-last.output-opening.origin;
  const low=Math.min(tail.low+shift,opening.low-delta);
  const high=Math.max(tail.high+shift,opening.high-delta);
  // Include every observed offset and the common jitter interval.
  if (high-low>2*JITTER) return;
  return {low:Math.min(low,high-JITTER),high:Math.max(high,low+JITTER),
    offset:(low+high)/2,past:tail.low-JITTER};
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
      q.at>=p.at && (i===split || q.at-p.at<=2) && step>=-0.125 && step<=1.25;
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
  const start=left[2].index===split-1 ? left[2] : a;
  const offsets=[...left,start].map(p=>p.output-p.at);
  if (start.output<left[2].output || start.at-left[2].at>1.25 ||
      Math.max(...offsets)-Math.min(...offsets)>JITTER) return;
  const right=[];
  for (let i=split+1;i<split+limit;i++) {
    const p=points[i-1],q=points[i];
    if (!q) return closed ? undefined : {state:'pending',time:elapsed};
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
        return {state:'aligned',time:interpolate(start,x,elapsed)};
      }
    }
    right.shift();
  }
}

// Drift around one beat need not erase an established buffer offset. Look
// only at a contiguous run of trusted samples with the same PTS origin.
// Stop at the first proof so appending to the XML will not change the fit.
// A missing right endpoint can still arrive while the XML is open.
function supportedRun(points,low,closed) {
  const a=points[low-1],b=points[low];
  let first=low-1;
  while (first>0 && low-first<8 && a.at-points[first-1].at<=4 &&
      continuous(points[first-1],points[first]) && sameStreamClock(points[first-1],b)) first--;
  for (let j=low;j<low+8;j++) {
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

// A sequence of pairs can be interrupted by single timestamps. End both
// adjacent intervals at the same center; do not use opposite ends of a
// rapid pair as individual clock samples. Never infer an absence of video.
function localTime(points,low,elapsed,closed,duration,paired) {
  if (!continuous(points[low-1],points[low])) return;
  if (paired && quickPair(points[low-1],points[low])) {
    low+=(points[low-1].at+points[low].at)/2<=elapsed ? 1 : -1;
    if (!continuous(points[low-1],points[low])) return;
  }
  const a=points[low-1],b=points[low],p=points[low-2],q=points[low+1];
  const left=paired && quickPair(p,a),right=paired && quickPair(b,q);
  if (!left && !right && (steady(a,b) || (!q && b.at-a.at<0.2))) return;
  if (!closed && !q) return {state:'pending',time:elapsed};
  // The delayed last packet of a stall is often followed immediately by
  // a burst. Earlier trustworthy samples cannot certify that edge. Let
  // the ordinary before/after check establish whether video caught up.
  if (q && (!usable(q) || !sameStreamClock(b,q))) return;
  const support=supportedRun(points,low,closed);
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

// An at discontinuity alone may be a stall followed by a complete backlog.
// The core emits both sides of a PTS rewrite. Only confirm the interior of
// a hole if input AND wall advanced while the saved clock skipped the gap.
function missing(a, b, time) {
  if (!usable(a) || !usable(b)) return false;
  const wall = b.at - a.at, media = b.output - a.output, raw = b.input - a.input;
  const margin = Math.max(0.05, Math.abs(media));
  return Math.abs(media) <= 0.5 && raw - media > 0.5 && Math.abs(raw - wall) <= JITTER &&
    time > a.at + margin && time < b.at - margin;
}

// Shared by every receipt. Keep the original time for rejected projections
// without allocating a new pair of closures for each comment in a burst.
function alignedTime(elapsed,sealed,duration,time) {
  if (!Number.isFinite(time)||time<0) return {state:'uncertain',time:elapsed};
  if (sealed && time>=duration) return {state:'gap',time:elapsed};
  return {state:'aligned',time};
}

// Binary search also permits replaying saved anchors without scanning a
// whole recording for every message. Unresolved events keep their original
// time so a later sample or a final seal can be evaluated without rounding.
export function projectBiliTime(anchors, elapsed, {closed = false, duration = 0, completeTail = true, paired = true} = {}) {
  if (!Number.isFinite(elapsed)) return {state:'uncertain', time:0};
  const sealed = closed && Number.isFinite(duration) && duration > 0;
  let low = 0, high = anchors.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (anchors[mid]?.at < elapsed) low = mid + 1;
    else high = mid;
  }
  const a = anchors[low - 1], b = anchors[low];
  if (completeTail && paired && (!closed || sealed) && (b || sealed)) {
    const grouped=pairedTime(anchors,low,elapsed,sealed,duration);
    if (grouped) return grouped;
    const caughtUp=pairedCatchUp(anchors,low,elapsed,closed,duration);
    if (caughtUp) return caughtUp;
  }
  const regular=steady(a,b);
  // The sampler's regular interval is one media second. A shorter last
  // step can be the first side of a boundary split across two XML reads.
  // Only wait for a slow step or recent grouping. An ordinary last frame
  // must still be published immediately, even if the XML footer is late.
  if (!closed && completeTail && regular && low===anchors.length-1 && low>1 && b.output-a.output<1 &&
      ((b.at-a.at)-(b.output-a.output)>0.2 || (paired && hasPairedSteps(anchors,Math.max(1,low-PAIR_SEARCH)))))
    return {state:'pending',time:elapsed};
  if (completeTail && b && (sealed || !closed) && (paired || !regular)) {
    const local=localTime(anchors,low,elapsed,closed,duration,paired);
    if (local) return local;
  }
  if (regular) {
    if (completeTail && low>1 && anchors[low-2]?.output>a.output)
      return alignedTime(elapsed,sealed,duration,monotone(anchors,low-1,b,elapsed));
    return alignedTime(elapsed,sealed,duration,interpolate(a,b,elapsed));
  }
  if (missing(a, b, elapsed)) return {state:'gap',time:elapsed};
  if (usable(b) && elapsed === b.at && steady(b, anchors[low + 1])) {
    if (completeTail && a?.output>b.output)
      return alignedTime(elapsed,sealed,duration,monotone(anchors,low,anchors[low+1],elapsed));
    return alignedTime(elapsed,sealed,duration,b.output);
  }
  if (sealed && completeTail && low===anchors.length-1 && shortTail(anchors,duration)) {
    const time=interpolate(a,b,elapsed);
    // Do not promote an uncertain receipt to a gap for cleanup.
    if (time<duration) return alignedTime(elapsed,sealed,duration,time);
  }

  // Find the last stable pair before a burst and the first stable pair
  // after it. The same input/output offset and arrival cadence on both
  // sides mean the buffered pictures caught up. Ignore burst receipt times.
  let left = low - 1, right = low;
  const min = Math.max(0, low - SEARCH), max = Math.min(anchors.length - 1, low + SEARCH);
  while (left > min && !steady(anchors[left - 1], anchors[left])) left--;
  while (right < max && !steady(anchors[right], anchors[right + 1])) right++;
  const before = left > min ? anchors[left] : null;
  const after = right < max ? anchors[right] : null;
  if (before && after && after.at > before.at &&
      Math.abs((after.at - before.at) - (after.output - before.output)) <= JITTER) {
    for (let i = left + 1; i <= right; i++) {
      const p = anchors[i];
      if (!p || !sameStreamClock(before, p)) return {state:'uncertain',time:elapsed};
    }
    if (completeTail && after.output>=before.output-0.125) return alignedTime(elapsed,sealed,duration,monotone(anchors,left,after,elapsed));
    return alignedTime(elapsed,sealed,duration,interpolate(before, after, elapsed));
  }

  // Do not stamp a live queue with the last visible frame. A sealed file
  // can have a partial final sampling interval or a true, unrecorded tail.
  if (!closed && !after) return {state:'pending',time:elapsed};
  if (sealed && before && !b) {
    // EndFile may append a last sample only a few frames after the last
    // steady pair. Don't lose that pair, but don't cross a reset or burst.
    const time = before.output + (elapsed - before.at);
    for (let i = left + 1; i < anchors.length; i++) {
      const p = anchors[i];
      if (!usable(p) || !sameStreamClock(before, p) ||
          Math.abs((p.at - before.at) - (p.output - before.output)) > JITTER) {
        return {state:'uncertain',time:elapsed};
      }
    }
    if (time >= duration || elapsed - before.at <= 1) {
      // A slightly faster last pair must not move the next comment backward.
      if (completeTail && time<a.output && a.output<duration && shortTail(anchors,duration))
        return alignedTime(elapsed,sealed,duration,a.output);
      return alignedTime(elapsed,sealed,duration,time);
    }
  }
  if (sealed && elapsed >= duration && !b && !before) return {state:'gap',time:elapsed};
  return {state:'uncertain',time:elapsed};
}

// A prewarmed GOP can be written before the XML opens. The last point
// in the burst is not itself a clock. Only use its saved boundary when
// the first receipt and three subsequent real-time points agree.
function prefetched(points) {
  const [first,burst,start,b,c]=points;
  const wall=burst.at-first.at,media=burst.output-first.output;
  if (burst.reliable || wall<0 || wall>=.25 ||
      media<.75 || media>1.75 || !sameStreamClock(first,burst)) return null;
  const span=start.at-burst.at,advance=start.output-burst.output;
  if (!usable(start) || start.at<=0 || span>2.5 ||
      advance<.5*span || advance>1.75 || !sameStreamClock(first,start)) return null;
  if (!b || !c) return;
  if (!steady(start,b) || !steady(b,c) || c.at-start.at<1 || c.at>6 ||
      !sameStreamClock(first,b) || !sameStreamClock(first,c)) return null;
  const offsets=[first,start,b,c].map(p=>p.output-p.at);
  const low=Math.min(...offsets),high=Math.max(...offsets);
  if (low<.5 || high-low>JITTER) return null;
  return {first:first.output,low,high:Math.max(high,burst.output-burst.at),
    offset:interpolate(burst,start,0),until:start.at,end:start.output,prefetch:burst.at,rate:advance/span};
}

// On reconnect a CDN may deliver several seconds of old video at once, with
// a new PTS origin. Fit ONLY the continuous opening burst, in the new file's
// own clock. The arrival times inside the burst cannot be interpolated.
// undefined = need more samples, null = permanently unsafe for this file.
export function openingBuffer(points) {
  const first=points[0];
  if (!first) return undefined;
  if (first.output>0.25 || first.at < -2 || first.at>0.25 || !usable(first)) return null;
  if (points.length>=3 && points[1].at<=-0.5 && points[2].at-points[1].at>1.75)
    return prefetched(points);
  for (let i=1;i<points.length;i++) {
    const a=points[i-1], b=points[i];
    const wall=b.at-a.at, media=b.output-a.output;
    if (i>40 || b.at>10 || wall<0 || wall>1.75 || media<=0 || media>1.75 ||
        wall-media>JITTER || !sameStreamClock(first,b)) return null;
    // A later burst after normal playback must never retroactively move
    // the opening. Incremental and whole-file reads must choose the same fit.
    if (i===1 && (b.reliable || media-wall<=JITTER)) return null;
    if (i<5) continue;
    const stable=points.slice(i-4,i+1);
    if (!stable.every((p,j)=>j===0 || steady(stable[j-1],p))) continue;
    const offsets=stable.map(p=>p.output-p.at).sort((x,y)=>x-y);
    const [low,,offset,,high]=offsets;
    if (low<0.5 || high-low>JITTER || stable[0].at<0 || b.at-stable[0].at<3) return null;
    // Join the fitted intercept at t=0 to the exact first steady point.
    // A step change here can reverse comments on either side of that point.
    const {at:until,output:end}=stable[0];
    return {first:first.output,low,offset:until===0?end:Math.min(end,offset),high,until,end};
  }
}

// Earliest possible picture relative to file opening. A rejected burst fit
// could mean a normal opening OR an untrustworthy clock. Only a steady prefix
// can rule out prebuffering in the former case. Keep the full jitter margin.
export function openingLowerBound(points, fit) {
  // A prewarmed prefix only proves the inner interval, never an absence
  // of earlier pictures. Do not authorize cleanup before that interval.
  if (fit?.prefetch!==undefined) return null;
  if (fit) return fit.first-fit.high-JITTER;
  const [a,b,c]=points;
  if (!steady(a,b) || !steady(b,c) || a.output>0.25 || a.at>0.25) return null;
  return Math.min(...[a,b,c].map(p=>p.at-p.output))-JITTER;
}

// A replacement video can already be running before its XML opens. A
// rejected burst estimate gives no license to extrapolate. Keep only
// intervals actually bracketed by two written frames at normal speed.
// This evidence cannot authorize deletion or change the new XML clock.
export function preOpeningFrames(points) {
  const first=points[0];
  if (!usable(first) || first.at>=0 || first.output>0.25) return null;
  const spans=[];
  for (let i=1;i<points.length;i++) {
    const a=points[i-1],b=points[i];
    if (i>40 || b.at-first.at>MAX_SPAN || !continuous(a,b) || !sameStreamClock(first,b)) return null;
    if (b.at>=0) {
      return i>=4 && b.at-first.at>=2 && spans.length && steady(a,b) ? spans : null;
    }
    if (!steady(a,b)) continue;
    // A B frame can move the start back by a few ticks.
    const start=Math.max(a.output,points[i-2]?.output??0);
    if (spans.length && start<spans.at(-1)[3]) return null;
    if (b.output>start) spans.push([a.at,b.at,start,b.output]);
  }
}

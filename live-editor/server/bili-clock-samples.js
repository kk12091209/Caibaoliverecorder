// All times are seconds within ONE FLV, except input (original PTS with an
// arbitrary origin). at is the frame's monotonic arrival time relative to
// XML opening, possibly negative for the opening GOP. output is saved PTS.
// Only written frames are sampled. Group flush time is never a clock anchor.
export const JITTER = 0.35;
export const SEARCH = 72; // ~1 Hz, including a minute of buffered video and its edges
export const MAX_SPAN = 6;
export const PAIR_DISTANCE = 3; // one ordinary sample at most between consecutive pairs
export const PAIR_SEARCH = 24;

export function usable(point) {
  return point?.reliable === true && Number.isFinite(point.at) &&
    Number.isFinite(point.input) && Number.isFinite(point.output) && point.output >= 0;
}

export function sameStreamClock(a, b) {
  return Math.abs((b.input - a.input) - (b.output - a.output)) <= 0.01;
}

// A single timestamp after reconnect may describe a prebuffered packet.
// Require two observations moving at video speed to establish a local offset.
export function steady(a, b) {
  if (!usable(a) || !usable(b)) return false;
  const wall = b.at - a.at, media = b.output - a.output;
  return wall >= 0.2 && wall <= MAX_SPAN && media > 0 &&
    Math.abs(wall - media) <= Math.min(JITTER, wall * 0.4) && sameStreamClock(a, b);
}

export function interpolate(a, b, time) {
  return a.output + (time - a.at) * (b.output - a.output) / (b.at - a.at);
}

// EndFile samples the last written frame even if less than 200 ms have
// passed. This pair may extend an existing steady clock, never start one.
// Require its own cadence as well as input/output continuity on both sides.
export function shortTail(points, duration) {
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
export function pairedStep(wall,media) {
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
export function pairedTime(points, low, elapsed, sealed, duration) {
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
      const finalB=sealed && low===points.length && i===low-1 && insidePair(points);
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
export function monotone(points, left, b, elapsed) {
  const a=points[left],prev=points[left-1];
  let from=a.output;
  if (prev?.output>from && prev.output-from<=0.125 && usable(prev) &&
      a.at-prev.at<=1 && sameStreamClock(prev,a)) from=prev.output;
  return from+Math.max(0,b.output-from)*(elapsed-a.at)/(b.at-a.at);
}

export function continuous(a,b) {
  if (!usable(a) || !usable(b) || !sameStreamClock(a,b)) return false;
  const wall=b.at-a.at,media=b.output-a.output;
  return wall>=0 && wall<=2.25 && media>=-0.125 && media<=2 && Math.abs(wall-media)<=1.5;
}

export function quickPair(a,b) {
  return a && b && pairedStep(b.at-a.at,b.output-a.output) && usable(a) && usable(b) && sameStreamClock(a,b);
}

export function middle(a,b,index) {
  return {at:(a.at+b.at)/2,output:(a.output+b.output)/2,index};
}

export function insidePair(points,index=points.length-1,maxDelay=.25) {
  const a=points[index-2],b=points[index-1],last=points[index];
  return quickPair(a,b) && usable(last) && sameStreamClock(b,last) &&
    last.at>=b.at && last.at-b.at<maxDelay && last.output>=a.output && last.output<=b.output;
}

export function cadenceRange(beats,count=4) {
  if (beats.length!==count || beats.at(-1).at-beats[0].at<1.5 || beats.at(-1).at-beats[0].at>MAX_SPAN) return;
  for (let i=1;i<beats.length;i++) {
    const a=beats[i-1],b=beats[i];
    if (b.at-a.at<.25 || b.at-a.at>2 || b.output<=a.output) return;
  }
  const offsets=beats.map(p=>p.output-p.at);
  const low=Math.min(...offsets),high=Math.max(...offsets);
  if (high-low<=JITTER) return {low,high};
}

// An at discontinuity alone may be a stall followed by a complete backlog.
// The core emits both sides of a PTS rewrite. Only confirm the interior of
// a hole if input AND wall advanced while the saved clock skipped the gap.
export function missing(a, b, time) {
  if (!usable(a) || !usable(b)) return false;
  const wall = b.at - a.at, media = b.output - a.output, raw = b.input - a.input;
  const margin = Math.max(0.05, Math.abs(media));
  // Only the dual-track writer can corroborate a delayed pre-cut batch.
  // Keep both measured receipt edges: never extend a gap into that batch.
  const late = b.priorDelay;
  const agrees = Math.abs(raw-wall)<=JITTER ||
    late>JITTER && late<=2 && raw>1 && wall>1 && Math.abs(raw-wall-late)<=JITTER;
  return Math.abs(media) <= 0.5 && raw - media > 0.5 && agrees &&
    time > a.at + margin && time < b.at - margin;
}

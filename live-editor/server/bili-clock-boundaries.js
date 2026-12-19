import {
  JITTER, SEARCH, MAX_SPAN, PAIR_SEARCH, usable, sameStreamClock,
  steady, interpolate, pairedStep, continuous, quickPair, middle,
  insidePair, cadenceRange
} from './bili-clock-samples.js';
import { trustedOrBurst } from './bili-clock-recovery.js';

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
    if (i && p.output-points[i-1].output>1.75) return null;
    if (i && p.output-points[i-1].output<-.25) {
      // The prefetch queue can end with a reordered frame inside its
      // previous pair. Only check original PTS here. These negative
      // receipts never contribute to the four measured arrival times.
      const a=points[i-2],b=points[i-1];
      if (!a || p.at>=0 || a.reliable || b.reliable || p.reliable ||
          !pairedStep(b.at-a.at,b.output-a.output) || p.at<b.at || p.at-b.at>=.25 ||
          p.output<=a.output || !sameStreamClock(a,p) || !sameStreamClock(b,p)) return null;
    }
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

function pairedTailRange(points) {
  const last=points.at(-1);
  const beats=[];
  let end=points.length-1;
  const a=points[end-2],b=points[end-1];
  let extra=false;
  if (insidePair(points)) end--;
  else if (quickPair(a,b) && continuous(b,last) && last.at-b.at>=.25 && last.at-b.at<=1.25) {
    // EndFile writes the last frame even when a new pair has not begun.
    // It must advance the previous center at video speed and corroborate
    // all four complete pairs. It never counts as one of those pairs.
    const center=middle(a,b);
    if (last.output<=center.output ||
        Math.abs((last.output-center.output)-(last.at-center.at))>JITTER) return;
    extra=true;
    end--;
  }
  for (let i=end;i>=end-6;i-=2) {
    const a=points[i-1],b=points[i];
    if (!quickPair(a,b) || !sameStreamClock(last,a) || !sameStreamClock(last,b)) return;
    beats.unshift(middle(a,b,i));
  }
  const tail=cadenceRange(beats);
  if (!tail || last.output-last.at<tail.low-JITTER || last.output-last.at>tail.high+JITTER) return;
  if (extra) {
    tail.low=Math.min(tail.low,last.output-last.at);
    tail.high=Math.max(tail.high,last.output-last.at);
    if (tail.high-tail.low>JITTER) return;
  }
  return tail;
}

// A long GOP can alternate between pairs and individual timestamps.
// A forced EndFile frame is not an independent beat. Use five complete
// observations from the same clock, including at least three pairs, and
// require the final frame to agree even when its composition time regresses.
function mixedTailRange(points) {
  const last=points.at(-1),previous=points.at(-2);
  if (!continuous(previous,last) || last.at-previous.at>1.25 ||
      (last.output<previous.output && last.at-previous.at>.5)) return;
  let i=points.length-(quickPair(previous,last)?1:2),pairs=0;
  const beats=[];
  while (i>=0 && beats.length<5) {
    const a=points[i-1],b=points[i];
    if (!usable(b) || !sameStreamClock(last,b) || last.at-b.at>MAX_SPAN ||
        (i<points.length-1 && !continuous(b,points[i+1]))) return;
    if (quickPair(a,b)) {
      if (!sameStreamClock(last,a)) return;
      beats.unshift(middle(a,b,i));
      pairs++;i-=2;
    } else {
      beats.unshift(b);i--;
    }
  }
  if (pairs<3 || beats.length!==5 || beats[4].at-beats[0].at<2) return;
  const tail=cadenceRange(beats,5);
  const offset=last.output-last.at;
  if (tail && offset>=tail.low-JITTER && offset<=tail.high+JITTER) return tail;
}

// Some streams emit just one timestamp per second. Require five steady,
// independent observations before EndFile. Its final sample can corroborate
// that clock, but must not manufacture the fifth observation.
function regularTailRange(points) {
  if (points.length<6) return;
  const beats=points.slice(-6),last=beats.at(-1);
  for (let i=1;i<beats.length;i++) {
    const a=beats[i-1],b=beats[i],span=b.at-a.at;
    if (span<(i===5 ? .25 : .75) || span>1.25 || !steady(a,b) ||
        !sameStreamClock(last,a)) return;
  }
  return cadenceRange(beats,6);
}

function closingRange(points) {
  if (usable(points.at(-1))) return pairedTailRange(points)??mixedTailRange(points)??regularTailRange(points);
}

// The file duration includes cached pictures. A late wall-clock time may
// still be smaller than this duration even though the footage has ended.
// This only prevents placing the message on an older picture. It cannot
// authorize removing the original message or its workbench row.
function establishedBuffer(points,end) {
  const last=points[end],offsets=[];
  if (!last || !trustedOrBurst(points,end,last)) return;
  let oldest=Infinity;
  for (let i=end;i>=0 && end-i<PAIR_SEARCH;i--) {
    const p=points[i],q=points[i+1],a=points[i-1];
    if (last.at-p.at>MAX_SPAN || !sameStreamClock(last,p) || !trustedOrBurst(points,i,p)) break;
    if (i<end && (q.at<p.at || q.at-p.at>2.5 || q.output-p.output>2 ||
        (q.output-p.output<-.125 && !insidePair(points,i+1,.5)))) break;
    if (!usable(p)) continue;
    const pair=quickPair(a,p) && sameStreamClock(last,a);
    const beat=pair?middle(a,p,i--):p;
    if (oldest-beat.at<.25) continue;
    offsets.push(beat.output-beat.at);
    oldest=beat.at;
    if (offsets.length===5) break;
  }
  if (offsets.length<4 || last.at-oldest<1.5) return;
  offsets.sort((a,b)=>a-b);
  if (offsets[0]<.5 || offsets.at(-1)-offsets[0]>4*JITTER) return;
  const median=offsets[offsets.length>>1];
  if (median<1 || Math.abs(last.output-last.at-median)>3*JITTER) return;
  return median;
}

export function bufferedReceipt(points,t,closed,duration,memo,lo) {
  const a=points[lo-1],b=points[lo];
  if (!a || (!b && (!closed || !usable(a))) || (b && (!sameStreamClock(a,b) ||
      b.at-a.at>2.5 || !trustedOrBurst(points,lo-1,a)))) return;
  const end=b?lo:lo-1;
  let offset;
  if (memo?.bufferEnd===end) offset=memo.bufferOffset;
  else {
    offset=establishedBuffer(points,end);
    if (memo) {memo.bufferEnd=end;memo.bufferOffset=offset;}
  }
  if (offset===undefined) return;
  let time=t+offset;
  if (b && usable(a) && usable(b)) {
    if (quickPair(a,b)) time=middle(a,b).output;
    else if (b.at-a.at<.2 && b.output-a.output>.25) {
      // The last forced frame can land just beyond the probed duration.
      // Interpolate only a bounded terminal step, never a rapid catch-up.
      if (!closed || lo!==points.length-1 || Math.abs(b.output-duration)>.125 ||
          b.output-a.output>.5 || b.at<=a.at) return;
      time=interpolate(a,b,t);
    } else if (b.at>a.at && b.output>=a.output) time=interpolate(a,b,t);
    else time=Math.max(a.output,b.output);
  }
  if (closed && (time>=duration || (!b && a.output>=duration)))
    return {state:'uncertain',time:t,unplaced:true};
  if (!b) return;
  return {state:'aligned',time};
}

// A stall may begin before the recorder declares a handoff. A late receipt
// is transferable only if the two files independently establish the same
// original PTS clock. A new CDN timestamp origin must fail this check.
export function sharedInputClock(points,opening,delta) {
  const last=points.at(-1);
  if (!opening || !usable(last) || opening.origin+opening.first<=Math.max(last.input,points.at(-2)?.input??last.input)) return;
  const tail=closingRange(points);
  if (!tail) return;
  const shift=last.input-last.output-opening.origin;
  const low=Math.min(tail.low+shift,opening.low-delta);
  const high=Math.max(tail.high+shift,opening.high-delta);
  // Include every observed offset and the common jitter interval.
  if (high-low>2*JITTER) return;
  return {low:Math.min(low,high-JITTER),high:Math.max(high,low+JITTER),
    offset:(low+high)/2,past:tail.low-JITTER};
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

// With a short opening there may be only one or two samples before
// t=0. Wait for five steady written frames on the same input clock.
// Only the inner part of a measured interval is transferable. Keep
// both arrival jitter margins and never extend into the missing video.
function shortOpeningFrames(points) {
  const first=points[0];
  if (first.output-first.at>=1.5) return null;
  for (let i=1;i<5;i++) {
    const a=points[i-1],b=points[i];
    if (!b) return;
    if (!steady(a,b) || !sameStreamClock(first,b) || b.at-a.at>1.25) return null;
  }
  const range=cadenceRange(points.slice(0,5),5);
  if (!range || range.high>=1.5 || points[4].at-first.at<2) return null;
  const spans=[];
  for (let i=1;i<5 && points[i-1].at<0;i++) {
    const a=points[i-1],b=points[i];
    const left=a.at+JITTER,right=b.at-JITTER;
    if (left<0 && right>left)
      spans.push([left,right,interpolate(a,b,left),interpolate(a,b,right)]);
  }
  return spans.length ? spans : null;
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
      if (i<4) return shortOpeningFrames(points);
      return b.at-first.at>=2 && spans.length && steady(a,b) ? spans : null;
    }
    if (!steady(a,b)) continue;
    // A B frame can move the start back by a few ticks.
    const start=Math.max(a.output,points[i-2]?.output??0);
    if (spans.length && start<spans.at(-1)[3]) return null;
    if (b.output>start) spans.push([a.at,b.at,start,b.output]);
  }
}

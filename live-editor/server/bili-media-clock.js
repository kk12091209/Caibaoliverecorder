import {
  JITTER, SEARCH, MAX_SPAN, PAIR_SEARCH, usable, sameStreamClock,
  steady, interpolate, shortTail, hasPairedSteps, monotone, quickPair,
  middle, missing
} from './bili-clock-samples.js';
import { waitForClock, clockGroups, adjacentClock, localTime, recoveryTime } from './bili-clock-recovery.js';
import { bufferedReceipt, openingBuffer } from './bili-clock-boundaries.js';
import { smoothTime } from './bili-clock-continuity.js';

// The start of a cached GOP can contain apparently regular pairs even
// while multiple seconds of pictures arrive in milliseconds. Only fit
// receipts inside this file. Never lend this evidence to a bridge or
// cleanup. Join the ordinary projection after the burst without a step.
const OPENING_LIMIT=2;
function openingReceiptClock(points,closed,duration,paired) {
  const first=points[0];
  if (!first || first.at>.25 || first.output>.25) return;
  const beats=[];
  let burst=false,buffered=false;
  for (let i=0;i<SEARCH;i++) {
    const p=points[i],q=points[i+1],prev=points[i-1];
    if (!p) return closed ? undefined : waitForClock;
    if (p.at>MAX_SPAN || !sameStreamClock(first,p)) return;
    if (prev) {
      const media=p.output-prev.output,wall=p.at-prev.at;
      if (wall<0 || media>1.75 || media<-.25) return;
      if (p.at<=.25 && wall<.25 && media-wall>JITTER) burst=true;
    }
    if (p.at<=.25 && p.output>=1.5) buffered=true;
    if (p.at>.25 && (!burst || !buffered || !usable(p))) return;
    if (p.at<0 || !usable(p)) { beats.length=0; continue; }
    if (!q) return closed ? undefined : waitForClock;
    const pair=quickPair(p,q);
    if (pair && !sameStreamClock(first,q)) return;
    if (pair && q.at<=.25) {
      burst=true;
      if (q.output>=1.5) buffered=true;
    }
    const mark=pair ? middle(p,q,++i) : p;
    if (closed && mark.output>duration) return;
    const value={...mark,offset:mark.output-mark.at};
    if (mark.at>=OPENING_LIMIT) {
      for (const group of clockGroups(beats,value,1)) {
        if (group.first.at>OPENING_LIMIT || group.median<1.5) continue;
        if (openingBuffer(points)!==null) return;
        const target=projectFrameTime(points,OPENING_LIMIT,closed,duration,true,paired,undefined,firstAtOrAfter(points,OPENING_LIMIT));
        if (target.state==='pending') return waitForClock;
        const delta=target.time-OPENING_LIMIT;
        if (target.state!=='aligned' || Math.abs(delta-group.median)>2*JITTER) return;
        const start=Math.max(delta-JITTER,Math.min(delta+JITTER,group.median));
        return t=>start+(target.time-start)*t/OPENING_LIMIT;
      }
    }
    if (beats.length===PAIR_SEARCH) beats.shift();
    beats.push(value);
  }
}

// Shared by every receipt. Keep the original time for rejected projections
// without allocating a new pair of closures for each comment in a burst.
function alignedTime(elapsed,sealed,duration,time) {
  if (!Number.isFinite(time)||time<0) return {state:'uncertain',time:elapsed};
  if (sealed && time>=duration) return {state:'gap',time:elapsed};
  return {state:'aligned',time};
}

// Keep unresolved receipts unrounded until the next sample or file seal.
export function projectBiliTime(anchors, elapsed, {closed = false, duration = 0, completeTail = true, paired = true, outOfOrder = false, memo,timing} = {}) {
  if (!Number.isFinite(elapsed)) return {state:'uncertain', time:0};
  if (completeTail && elapsed>=0 && elapsed<OPENING_LIMIT && anchors[0]?.output<=.25 &&
      (closed ? duration>0 && Number.isFinite(duration) : anchors.at(-1).at>=elapsed)) {
    const head=memo && 'head' in memo ? memo.head : openingReceiptClock(anchors,closed,duration,paired);
    if (memo) memo.head=head;
    if (head===waitForClock) return {state:'pending',time:elapsed};
    if (head) return {state:'aligned',time:head(elapsed)};
  }
  const low=firstAtOrAfter(anchors,elapsed,memo);
  const frame=projectFrameTime(anchors,elapsed,closed,duration,completeTail,paired,memo,low);
  if (timing?.reference!==undefined && completeTail && !outOfOrder && frame.state==='aligned')
    frame.time=smoothTime(timing,anchors,low,elapsed,frame.time,closed,duration);
  if (completeTail && !outOfOrder && frame.state==='uncertain' && (!closed || (Number.isFinite(duration) && duration>0)))
    return bufferedReceipt(anchors,elapsed,closed,duration,memo,low)??frame;
  return frame;
}

// A batch frequently contains dozens of receipts between the same frames.
// Always check both ends: corrected message times can move backwards.
function firstAtOrAfter(anchors,elapsed,memo) {
  const index=memo?.index;
  if (index>0 && index<anchors.length &&
      anchors[index-1].at<elapsed && elapsed<=anchors[index].at) return index;
  let low=0,high=anchors.length;
  while (low<high) {
    const mid=(low+high)>>>1;
    if (anchors[mid]?.at<elapsed) low=mid+1;
    else high=mid;
  }
  if (memo) memo.index=low;
  return low;
}

function projectFrameTime(anchors,elapsed,closed,duration,completeTail,paired,memo,low) {
  const sealed=closed && Number.isFinite(duration) && duration>0;
  const a=anchors[low-1],b=anchors[low];
  if (completeTail && (!closed || sealed) && (b || sealed)) {
    const recovered=recoveryTime(anchors,low,elapsed,closed,sealed,duration,paired,memo);
    if (recovered) return recovered;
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

  if (completeTail && (sealed || !closed) && a && b) {
    const fallback=adjacentClock(anchors,low,elapsed,closed,duration,memo,false);
    if (fallback) return !closed && !anchors[low+1]?{state:'pending',time:elapsed}:fallback;
  }
  return projectBoundary(anchors,low,elapsed,closed,sealed,duration,completeTail);
}

function projectBoundary(anchors,low,elapsed,closed,sealed,duration,completeTail) {
  const a=anchors[low-1],b=anchors[low];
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
  if (sealed && before && !b) return projectTail(anchors,left,before,a,elapsed,duration,completeTail);
  if (sealed && elapsed >= duration && !b && !before) return {state:'gap',time:elapsed};
  return {state:'uncertain',time:elapsed};
}

function projectTail(anchors,left,before,a,elapsed,duration,completeTail) {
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
      return alignedTime(elapsed,true,duration,a.output);
    return alignedTime(elapsed,true,duration,time);
  }
  return {state:'uncertain',time:elapsed};
}

export { hasPairedSteps, openingBuffer };
export { openingInputClock, openingLowerBound, preOpeningFrames, sharedInputClock } from './bili-clock-boundaries.js';

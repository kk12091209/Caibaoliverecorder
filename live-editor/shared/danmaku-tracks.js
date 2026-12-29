import { horizontalConflict } from './danmaku-collision.js';
import {highlightPresentation} from './highlight-style.js';

export const DANMAKU_SECONDS = 6;
export const danmakuText = text => String(text).replace(/[{}\\\r\n]/g, ' ').slice(0, 200);
export const danmakuGap = size => Math.max(12, Math.ceil(size * 0.6));

// Reserve more than a glyph's advance, including outline and font overhang.
// Imported fonts supply their maximum horizontal advance in em units.
export function danmakuTextWidth(text, size, font) {
  return textAdvance(danmakuText(text), size, font);
}

// Count the same Unicode code points as string iteration, without creating
// an array of glyphs or sanitizing already normalized layout text twice.
function textAdvance(text, size, font) {
  const ratio = Math.max(1.25, Number(font?.advanceRatio) || 0);
  let length = text.length;
  for (let i = 0; i < text.length - 1; i++) {
    if (text.codePointAt(i) > 0xffff) { length--; i++; }
  }
  return Math.ceil(length * size * ratio + 8);
}

// Breadth-first gap splitting uses both halves before filling adjacent rows.
function trackOrder(count) {
  const order = [0], pending = [];
  if (count > 1) { order.push(count - 1); pending.push([1, count - 2]); }
  for (let index = 0; index < pending.length; index++) {
    const [from, to] = pending[index];
    if (from > to) continue;
    const middle = Math.floor((from + to) / 2);
    order.push(middle); pending.push([from, middle - 1], [middle + 1, to]);
  }
  return order;
}

// Only newly indexed recordings opt in. Old projects keep their original
// layout, even when a later source is appended to the same session.
function receiptOrder(m) {
  return typeof m.source==='string' && m.source.length===36 && m.source.startsWith('-8cb8-',13) && Number.isSafeInteger(m.rowid);
}

export function compareTimeAndReceipt(a,b) {
  const elapsed=a.time-b.time;
  if (elapsed) return elapsed;
  const x=receiptOrder(a),y=receiptOrder(b);
  if (x!==y) return x ? 1 : -1;
  return x ? a.rowid-b.rowid : 0;
}

function byTime(a,b) {
  return compareTimeAndReceipt(a,b) || (String(a.id)<String(b.id) ? -1 : String(a.id)>String(b.id) ? 1 : 0);
}

// Workbench pages are usually in presentation order. Preserve the original
// array positions for generated IDs and never sort the caller's array.
function orderedMessages(messages) {
  for(let i=0;i<messages.length;i++){
    if(messages[i].id==null || !Number.isFinite(messages[i].time) || (i && byTime(messages[i-1],messages[i])>0))
      return messages.map((message,index)=>({...message,id:message.id??String(index)})).sort(byTime);
  }
  return messages;
}

// A prefix can be discarded only if even its slowest, widest, latest
// possible member has cleared the entrance and cannot be caught. Bounds
// deliberately use the same subtraction order as horizontalConflict.
function collisionStart(active, entry, speed, width, gap, slowest, widest, delay) {
  if(active.length<24 || !(slowest>0))return 0;
  const closing=Math.max(0,speed-slowest);
  let lo=0,hi=active.length;
  while(lo<hi){
    const mid=(lo+hi)>>>1, last=active[mid];
    const age=entry-last.time-delay;
    const distance=width-(width-age*slowest);
    if(age>=0 && distance-closing*Math.max(0,last.end-entry)>=widest+gap)lo=mid+1;
    else hi=mid;
  }
  return lo;
}

// A local correction is a replacement at a reserved time. A manual line is
// an extra participant, never an input to the captured track's row counters.
// Keep the raw track immutable so edits cannot reshuffle the rest of a replay.
function originalMessage(m) {
  if(!m.edited)return m;
  const {originalText,originalUser,edited,...rest}=m;
  return {...rest,text:originalText??m.text,user:originalUser??m.user};
}

export function* scrollingTrackEvents(messages,options) {
  const localMessage=m=>m.custom===true||m.edited===true||(options.localHighlights&&m.highlighted===true);
  if(options.legacyPlacement||!messages.some(localMessage)){
    yield* placeTracks(messages,options);
    return;
  }
  const feed=options.ordered?messages:orderedMessages(messages);
  const raw=feed.filter(m=>!m.custom).map(m=>{
    const captured=originalMessage(m);
    return options.localHighlights&&captured.highlighted?{...captured,highlighted:false}:captured;
  });
  const previous=options.previous;
  const positions=previous?.size?new Map([...previous].filter(([,m])=>!localMessage(m))):previous;
  const base=[...placeTracks(raw,{...options,previous:positions,ordered:true})];
  yield* localTrackEvents(base,feed.filter(localMessage),options);
}

// Both the workbench and export use the same placement. Reserve the future
// trajectories too, so a long correction cannot hide a short following line.
export function* localTrackEvents(base,changes,options) {
  const ordered=orderedMessages(changes);
  const replaced=new Set(ordered.filter(m=>!m.custom).map(m=>m.id));
  const originals=new Map();
  if(replaced.size)for(const m of base)if(replaced.has(m.id))originals.set(m.id,m);
  const fixed={base,originals};
  let at=0;
  for(const next of placeTracks(ordered,{...options,ordered:true,state:{},previous:new Map(),fixed})){
    while(at<base.length&&byTime(base[at],next)<0){
      const m=base[at++];if(!originals.has(m.id))yield m;
    }
    yield next;
  }
  while(at<base.length){const m=base[at++];if(!originals.has(m.id))yield m;}
}

// Base events are sorted and have a common duration. Advance two cursors
// once per local pass, never scan a multi-hour recording for each edit.
function nearby(fixed,active,time,end){
  const {base,originals}=fixed;
  let first=fixed.first??0;
  while(first<base.length&&base[first].end<=time)first++;
  fixed.first=first;
  const rows=active.slice();
  for(let i=first;i<base.length&&base[i].time<end;i++)if(!originals.has(base[i].id))rows.push(base[i]);
  return rows;
}

function* placeTracks(messages, { fixed, width, height, clipTop = 0, clipBottom = height, lanes, top, lineHeight, size, font, measure, highlightStyle, duration = DANMAKU_SECONDS, previous = new Map(), ordered = false, state = {} }) {
  const active = state.active ??= [], gap = danmakuGap(size), rowOrder = trackOrder(lanes);
  const rowUses = state.rowUses ??= Array(lanes).fill(0), glyphHeight = size * 1.4 + 4;
  // Dense traffic can use intermediate positions instead of stacking every
  // overflow comment on exactly the same few baselines. Bound the search.
  const subdivisions = lanes > 1 ? Math.max(1, Math.floor(128 / (lanes - 1))) : 1;
  // Very small source videos may have only one nominal row at a large font.
  // Use the remaining vertical space there too, while keeping glyphs in-frame.
  const firstY = lanes === 1 && Number.isFinite(clipBottom) ? Math.min(clipTop + 20, top) : top;
  const lastY = lanes === 1 && Number.isFinite(clipBottom) ? Math.max(firstY, clipBottom - (firstY - clipTop) - glyphHeight) : top + (lanes - 1) * lineHeight;
  const slots = lanes > 1 ? (lanes - 1) * subdivisions + 1 : lastY > firstY ? 129 : 1;
  const slotOrder = trackOrder(slots), rowSlot = lane => lanes > 1 ? lane * subdivisions : Math.round((slots - 1) / 2);
  const scores = new Float64Array(slots), peaks = new Float64Array(slots);
  const collisionScratch = new Float64Array(8);
  // Many dense rows share one rounded baseline. Cache their vertical factors
  // only within this layout and only for the unmodified, standard-size grid.
  // Keep the original accumulation order and double precision for ties.
  const normalStep = slots > 1 ? (lastY - firstY) / (slots - 1) : lineHeight;
  const overlaps = slots <= 129 && normalStep > 0 && normalStep * 6 <= glyphHeight ? new Map() : null;
  // The server already orders its admitted messages. Browser callers retain
  // the public unsorted-input behavior; a checkpoint is private to one layout.
  const feed = ordered ? messages : orderedMessages(messages);
  // Conservative bounds can outlive a single message. Reset at empty
  // windows and rebuild from the small active set on incremental calls.
  let slowest=Infinity,widest=0,longestDelay=0,chronological=true;
  function include(c,last){
    slowest=Math.min(slowest,c.speed);widest=Math.max(widest,c.textWidth);
    longestDelay=Math.max(longestDelay,c.entryDelay||0);
    if(last && !(last.time<=c.time && last.end<=c.end)) chronological=false;
  }
  for(let i=0;i<active.length;i++)include(active[i],active[i-1]);
  function remember(comment) {
    include(comment,active.at(-1));
    active.push(comment);
  }
  let previousEntry = state.previousEntry ?? -Infinity;
  const maxDelay = .5 * duration / DANMAKU_SECONDS, entryStep = .01 * duration / DANMAKU_SECONDS;
  let index=0;
  for (const raw of feed) {
    const original=raw.id==null?{...raw,id:String(index)}:raw;index++;
    let message = original, fontSize = size, text;
    if (original.highlighted === true) {
      const presentation = highlightPresentation(original, size, highlightStyle);
      fontSize = presentation.fontSize;
      text = danmakuText(presentation.text);
      message = { ...original, fontSize, renderColor: presentation.renderColor };
    } else text = danmakuText(original.text);
    const currentHeight = fontSize * 1.4 + 4;
    const allowedBottom=Math.max(clipTop,clipBottom-20-currentHeight),currentFirst=message.highlighted?Math.min(firstY,allowedBottom):firstY;
    const currentLast=message.highlighted?Math.max(currentFirst,Math.min(lastY,allowedBottom)):lastY;
    const step=slots>1?(currentLast-currentFirst)/(slots-1):lineHeight,slotY=slot=>currentFirst+slot*step;
    const painted = measure?.(text,fontSize);
    // Browser measurement only sizes a sprite; layout and velocity are shared.
    const textWidth = textAdvance(text, fontSize, font), old = fixed?.originals.get(message.id)??previous.get(message.id);
    // Integer timestamps can put an entire second's messages on one instant.
    // Spread that burst by 10 ms per comment, capped at half a second. Keep
    // the original timestamp and end, so no delay backlog or extra video tail.
    const entry = Math.min(message.time + maxDelay, Math.max(message.time, previousEntry + entryStep));
    const anchor=fixed?.originals.get(message.id);
    const entryDelay = anchor ? anchor.entryDelay : old && old.time === message.time && old.textWidth === textWidth &&
      Math.abs(old.end - old.time - duration) < 1e-8 && Number.isFinite(old.entryDelay) && old.entryDelay >= 0 && old.entryDelay <= maxDelay ? old.entryDelay : entry === message.time ? 0 : Number((entry - message.time).toFixed(6));
    state.previousEntry = previousEntry = message.time + entryDelay;
    const speed = (width + textWidth) / (duration - entryDelay);
    // Reuse already displayed positions before doing any collision scoring.
    // A sliding workbench window must not repeatedly rerasterize or reflow it.
    const fixedY = old && old.time === message.time && old.textWidth === textWidth && old.speed === speed &&
      (old.fontSize??size)===fontSize&&(old.entryDelay || 0) === entryDelay && Number.isFinite(old.y) && old.y >= currentFirst - .001 && old.y <= currentLast + .001 ? old.y : null;
    if (fixedY !== null) {
      const comment = { ...message, text, textWidth, paintWidth: painted ?? textWidth,
        ...(message.highlighted?{glyphHeight:currentHeight}:{}),lane: anchor?.lane??Math.max(0, Math.min(lanes - 1, Math.round((fixedY - top) / lineHeight))), y: fixedY, entryDelay, speed, end: message.time + duration };
      rowUses[comment.lane]++; remember(comment); yield comment; continue;
    }
    if(chronological) {
      let expired=0;
      while(expired<active.length && active[expired].end<=message.time)expired++;
      if(expired===1)active.shift();
      else if(expired)active.splice(0,expired);
    } else {
      let remaining=0;
      for(const c of active)if(!(c.end<=message.time))active[remaining++]=c;
      active.length=remaining;
    }
    if(!active.length){slowest=Infinity;widest=0;longestDelay=0;chronological=true;}
    const neighbors=fixed?nearby(fixed,active,message.time,message.time+duration):active;
    const start=!fixed&&chronological ? collisionStart(active,previousEntry,speed,width,gap,slowest,widest,longestDelay) : 0;
    // Local placement must forget unrelated earlier changes. Retain an
    // unchanged anchor if it still fits, otherwise score the same safe lanes.
    if(fixed)rowUses.fill(0);
    const current=fixed?{time:message.time,entryDelay,textWidth,speed,end:message.time+duration}:null;
    scores.fill(0); peaks.fill(0);
    const regular = overlaps && currentHeight === glyphHeight && currentFirst === firstY && step === normalStep;
    for(let i=start;i<neighbors.length;i++){
      const before=neighbors[i];
      if(fixed)rowUses[before.lane]++;
      const otherEntry=before.time+(before.entryDelay||0);
      const weight = fixed&&otherEntry>previousEntry
        ? horizontalConflict(current,otherEntry,before.textWidth,before.speed,width,gap,before.end,collisionScratch)
        : horizontalConflict(before, previousEntry, textWidth, speed, width, gap, message.time + duration, collisionScratch);
      if (!weight) continue;
      const y = before.y;
      const beforeHeight=before.glyphHeight??glyphHeight;
      if (regular && beforeHeight === glyphHeight) {
        let factors = overlaps.get(y);
        if (!factors && overlaps.size < slots) {
          const first = Math.max(0, Math.ceil((y-glyphHeight-firstY)/step));
          const last = Math.min(slots-1, Math.floor((y+glyphHeight-firstY)/step));
          const values = new Float64Array(Math.max(0, last - first + 1));
          for (let slot = first; slot <= last; slot++) values[slot-first] = Math.max(0, 1-Math.abs(slotY(slot)-y)/glyphHeight);
          factors = { first, values };
          overlaps.set(y, factors);
        }
        if (factors) {
          const { first, values } = factors;
          for (let i = 0; i < values.length; i++) {
            const slot = first + i, cost = weight * values[i];
            scores[slot] += cost; peaks[slot] = Math.max(peaks[slot], cost);
          }
          continue;
        }
      }
      const first = step>0?Math.max(0, Math.ceil((y-currentHeight-currentFirst)/step)):0;
      const last = step>0?Math.min(slots-1,Math.floor((y+beforeHeight-currentFirst)/step)):slots-1;
      for (let slot = first; slot <= last; slot++) {
        const newY=slotY(slot),overlap=currentHeight===glyphHeight&&beforeHeight===glyphHeight?Math.max(0,1-Math.abs(newY-y)/glyphHeight):Math.max(0,Math.min(newY+currentHeight,y+beforeHeight)-Math.max(newY,y))/Math.min(currentHeight,beforeHeight);
        const cost = weight * overlap;
        scores[slot] += cost; peaks[slot] = Math.max(peaks[slot], cost);
      }
    }
    let lane = -1, slot = -1;
    for (const candidate of rowOrder) {
      if (scores[rowSlot(candidate)] < 1e-9 && (lane < 0 || rowUses[candidate] < rowUses[lane])) lane = candidate;
    }
    if(anchor&&scores[rowSlot(anchor.lane)]<1e-9)lane=anchor.lane;
    if (lane >= 0) slot = rowSlot(lane);
    else {
      // Balance total obscured area/time against the worst pair. A single brief
      // crossing must not force several other messages to overlap for seconds.
      for (const candidate of slotOrder) {
        if (slot < 0 || scores[candidate] + peaks[candidate] < scores[slot] + peaks[slot] - 1e-9 ||
          (Math.abs(scores[candidate] + peaks[candidate] - scores[slot] - peaks[slot]) < 1e-9 && peaks[candidate] < peaks[slot] - 1e-9)) slot = candidate;
      }
      lane = Math.min(lanes - 1, Math.round(slot / subdivisions));
    }
    const comment = { ...message, text, textWidth, paintWidth: painted ?? textWidth, ...(message.highlighted?{glyphHeight:currentHeight}:{}),lane,
      y: Number(slotY(slot).toFixed(3)), entryDelay, speed, end: message.time + duration };
    rowUses[comment.lane]++; remember(comment); yield comment;
  }
}

export function scrollingTracks(messages, options) {
  return [...scrollingTrackEvents(messages, options)];
}

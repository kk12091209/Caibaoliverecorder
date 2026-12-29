import { createHash } from 'node:crypto';
import { isStickerPlaceholder } from './chat-filter.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { danmakuGeometry, danmakuDuration } from '../shared/danmaku-style.js';
import { compareTimeAndReceipt, scrollingTracks, scrollingTrackEvents, localTrackEvents } from '../shared/danmaku-tracks.js';
import { applyMessageEdit } from '../shared/message-edits.js';
import { customRow } from '../shared/custom-messages.js';

export const hashRender = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function comparePlacement(a,b) {
  return compareTimeAndReceipt(a,b) || (a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
}

// Full and incremental layout must agree on what can change a lane.
export function layoutCandidate(m) {
  return m.type==='d' && Number.isFinite(m.time) && !m.policyFiltered && (m.custom || !isStickerPlaceholder(m.text));
}

// The per-second limit is part of placement, so always restart on a whole
// second and read all candidates there (including previously suppressed ones).
export function affectedSecond(rows,last){
  let first=Infinity;
  if(last)for(const m of rows)if(layoutCandidate(m) && comparePlacement(m,last)<=0) first=Math.min(first,m.time);
  return Math.floor(first);
}

// A change to the text or highlighting of one message can affect all later
// lanes. Never apply this shortcut to a style, filter or database revision.
export function editSecond(store,id,oldKey,newKey){
  const [oldMarks,oldText]=JSON.parse(oldKey),[marks,text]=JSON.parse(newKey);
  const changed=new Set(oldMarks);
  for(const key of new Set(marks))if(!changed.delete(key))changed.add(key);
  for(const key of new Set([...Object.keys(oldText),...Object.keys(text)])){
    const a=oldText[key],b=text[key];
    if(a?.text!==b?.text || a?.user!==b?.user)changed.add(key);
  }
  if(!changed.size)return Infinity;
  const row=store.get('SELECT MIN(d.time) AS at FROM json_each(?) i CROSS JOIN danmaku d ON d.id=i.value WHERE d.session=?',JSON.stringify([...changed]),id);
  return row.at==null ? Infinity : Math.floor(row.at);
}

// Recover the exact preceding state from the immutable published layout.
// Removing the old tail from the final lane counters avoids keeping per-row
// checkpoints or walking the entire prefix on a late packet.
export function resumeBefore(store,id,cached,second,until){
  const {messages,state}=cached;
  let from=0,to=messages.length;
  while(from<to){
    const mid=(from+to)>>>1;
    if(messages[mid].time<second)from=mid+1;
    else to=mid;
  }
  if(from<2048 || from*2<messages.length)return null;
  const {first}=store.get('SELECT MIN(rowid) AS first FROM danmaku INDEXED BY dm_time WHERE session=? AND time>=? AND rowid<=?',id,second,until);
  if(!(first>0))return null;
  const last=messages[from-1],rowUses=state.rowUses.slice();
  for(let i=from;i<messages.length;i++)rowUses[messages[i].lane]--;
  let active=from;
  while(active && messages[active-1].end>second)active--;
  return {from,first,second,state:{active:messages.slice(active,from),rowUses,previousEntry:last.time+last.entryDelay}};
}


function eligibleComments(messages, rate, highlighted, edits, state) {
  let second = state?.second ?? -Infinity, count = state?.count ?? 0;
  const marked = highlighted ? new Set(highlighted) : null;
  const feed = messages.filter(layoutCandidate).sort(comparePlacement);
  // The resume cursor also covers messages beyond the per-second limit.
  // Save it once. Only admitted messages need a copy for highlighting/edits.
  const last = feed.at(-1);
  let admitted = 0;
  for (let message of feed) {
    const current = Math.floor(message.time);
    if (current !== second) { second = current; count = 0; }
    // Manual additions are already selected by the editor. They must not
    // disappear in a busy second, or displace captured chat from that second.
    if (!message.custom && count++ >= rate) continue;
    if (marked) message = { ...message, highlighted: marked.has(message.id) };
    feed[admitted++] = edits ? applyMessageEdit(message, edits) : message;
  }
  if (state && last) {
    state.second = second;
    state.count = count;
    state.lastInput = { time: last.time, id: String(last.id),source:last.source,rowid:last.rowid };
  }
  feed.length = admitted;
  return feed;
}

function trackOptions(eligible,width,height,style,font,highlightStyle,state) {
  return {
    width,height,...danmakuGeometry(height,style),duration:danmakuDuration(style),
    font,highlightStyle,ordered:eligible.every(m=>typeof m.id==='string'),state
  };
}

export function layoutComments(messages, { rate = 50, width = 1280, height = 720, style, font,highlightStyle,highlighted,messageEdits } = {}) {
  const eligible = eligibleComments(messages, rate, highlighted, messageEdits);
  return scrollingTracks(eligible, {...trackOptions(eligible,width,height,style,font,highlightStyle),localHighlights:!!highlighted});
}

// Long recordings may contain hundreds of thousands of comments. Yield between
// bounded batches so dense layout cannot block recording, cleanup or cancellation.
export async function layoutCommentsAsync(messages, { rate = 50, width = 1280, height = 720, style, font,highlightStyle,highlighted,messageEdits, legacyPlacement, signal, state = {} } = {}) {
  assertRenderActive(signal);
  const eligible = eligibleComments(messages, rate, highlighted, messageEdits, state);
  const result = [], events = scrollingTrackEvents(eligible, {...trackOptions(eligible,width,height,style,font,highlightStyle,state),legacyPlacement,localHighlights:!!highlighted});
  for (const event of events) {
    result.push(event);
    if (result.length % 512 === 0) { await yieldTurn(); assertRenderActive(signal); }
  }
  assertRenderActive(signal);
  return result;
}

// A durable queue created before local placement was introduced must still
// produce the layout it captured, including when it resumes a checkpoint.
export function legacyCommentPlacement(snapshot) {
  return !!snapshot.mode&&!snapshot.localCommentPlacement&&
    (!!snapshot.highlighted?.length||!!snapshot.customMessages?.length||Object.keys(snapshot.messageEdits||{}).length>0);
}

export async function placeLocalComments(base,{width=1280,height=720,style,font,highlightStyle,
  messageEdits={},highlighted,customMessages=[]},originals,signal) {
  const changes=[],marked=highlighted?new Set(highlighted):null;
  if(originals.size){
    for(let i=0;i<base.length;i++){
      const m=base[i];
      // Work only on admitted messages. A suppressed message cannot reappear
      // via a correction, and a manual message never consumes the rate cap.
      if(originals.has(m.id)){
        const raw={...m,text:originals.get(m.id)};
        if(marked)raw.highlighted=marked.has(m.id);
        changes.push(applyMessageEdit(raw,messageEdits));
      }
      if(i%8192===8191){await yieldTurn();assertRenderActive(signal);}
    }
  }
  for(const row of customMessages){
    const message=customRow(row);
    if(marked)message.highlighted=marked.has(row.id);
    changes.push(message);
  }
  if(!changes.length)return base;
  const next=[],options=trackOptions(changes,width,height,style,font,highlightStyle);
  for(const event of localTrackEvents(base,changes,options)){
    next.push(event);
    if(next.length%512===0){await yieldTurn();assertRenderActive(signal);}
  }
  assertRenderActive(signal);
  orderedLayout(next);
  return next;
}

const intervalIndexes = new WeakMap();
const monotone = {sorted:true,ends:null};
// Published tracks share a duration and are in time order. Both end and
// start times can be searched directly, including after a tail rebuild.
export function orderedLayout(layout) { intervalIndexes.set(layout,monotone); }
function commentIndex(layout) {
  let index = intervalIndexes.get(layout);
  if (!index) {
    // Layouts are immutable. Prefix maxima cover variable comment lifetimes.
    const ends = new Float64Array(layout.length); let end = -Infinity, sorted = true;
    for (let i = 0; i < layout.length; i++) {
      if (i && layout[i].time < layout[i-1].time) sorted = false;
      ends[i] = end = Math.max(end, layout[i].end ?? layout[i].time + 6);
    }
    index = { ends, sorted }; intervalIndexes.set(layout, index);
  }
  return index;
}
export function visibleComments(layout, snapshot, from, to) {
  const excluded = snapshot.excluded instanceof Set ? snapshot.excluded : new Set(snapshot.excluded || []);
  const index = commentIndex(layout); let low = 0, high = layout.length;
  if (index.sorted) while (low < high) { const mid = (low + high) >>> 1; if ((index.ends ? index.ends[mid] : layout[mid].end) <= from) low = mid + 1; else high = mid; }
  const result = [];
  for (let i = index.sorted ? low : 0; i < layout.length; i++) {
    const m = layout[i]; if (index.sorted && m.time >= to) break;
    if (m.time < to && (m.end ?? m.time + 6) > from && !excluded.has(m.id) && (snapshot.filterLottery === false || !m.lottery)) result.push(m);
  }
  return result;
}

export function commentSignature(events) {
  return hashRender(events.map(m => [m.id, m.time, m.text, m.lane, m.y, m.textWidth, m.speed, m.entryDelay, m.color,m.fontSize,m.renderColor,m.highlighted]));
}

export function assertRenderActive(signal) {
  if(signal?.aborted)throw Object.assign(new Error('后台预处理已暂停。'),{name:'AbortError',code:'PREP_CANCELLED'});
}

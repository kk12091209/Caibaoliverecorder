// Per-source receipt clocks. Keep the XML byte offset as the stable message ID.
// The XML cursor, pending messages and usable clock window commit together.
import {reconcileBiliBridge} from './bili-chat-bridge.js';
import {observeTimeline,lastVisibleFrame} from './bili-clock-continuity.js';
import {hasPairedSteps,openingBuffer,openingInputClock,openingLowerBound,preOpeningFrames,projectBiliTime} from './bili-media-clock.js';
import {prepareSenderInsert} from './senders.js';
import {createHash} from 'node:crypto';
import {clockedTime,chatEventPattern,chatEventsWithOffsets,chatEventTime,xmlAttributes} from './chat-xml.js';

const MAX_WAIT = 4096;
const MAX_AGE = 90;
const HORIZON = 120;
const MAX_ELAPSED = 366 * 86400;

export function installBiliChatSync(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS bili_chat_clock(
      source TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
      window TEXT NOT NULL, indexed INTEGER NOT NULL, adjusted INTEGER NOT NULL,
      gaps INTEGER NOT NULL, uncertain INTEGER NOT NULL, dropped INTEGER NOT NULL, reported INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS bili_chat_wait(
      source TEXT REFERENCES sources(id) ON DELETE CASCADE, message TEXT,
      elapsed REAL NOT NULL, data TEXT NOT NULL, PRIMARY KEY(source,message));
    CREATE TABLE IF NOT EXISTS bili_chat_bridge(
      message TEXT PRIMARY KEY REFERENCES danmaku(id) ON DELETE CASCADE,
      source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, elapsed REAL NOT NULL, corrected REAL NOT NULL,
      target TEXT REFERENCES sources(id) ON DELETE SET NULL);
    CREATE TABLE IF NOT EXISTS bili_chat_cleanup(
      message TEXT PRIMARY KEY REFERENCES danmaku(id) ON DELETE CASCADE,
      session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, corrected REAL);
    CREATE INDEX IF NOT EXISTS bili_cleanup_session ON bili_chat_cleanup(session);
    CREATE INDEX IF NOT EXISTS bili_bridge_pending ON bili_chat_bridge(source) WHERE target IS NULL;
  `);
}

export function clockPoint(attributes) {
  const at = Number(attributes.at), input = Number(attributes.input), output = Number(attributes.output);
  if (![at,input,output].every(Number.isFinite) || at < -120 || at > MAX_ELAPSED ||
      Math.abs(input) > MAX_ELAPSED || output < 0 || output > MAX_ELAPSED) return null;
  const point = {at,input,output,reliable:attributes.reliable === '1'};
  const delay = Number(attributes.priorDelay);
  if (delay>0 && delay<=2) point.priorDelay=delay;
  return point;
}

function appendAnchor(window, point) {
  if (point.at >= (window.anchors.at(-1)?.at ?? -Infinity)) window.anchors.push(point);
  else {
    window.outOfOrder=true;
    window.inputClock=null;
    if (window.anchors.at(-1).at<0) window.beforeOpen=null;
    if (window.opening===undefined) window.opening=openingBuffer(window.anchors) ?? null;
  }
}

export function isClockedChat(attributes,time,start) {
  return Number.isFinite(time) && (attributes.cb==='1' || attributes.cb==='gap') &&
    time>=start && time-start<=MAX_ELAPSED && !attributes.platform;
}

// A delayed burst can precede the clock samples that explain it. Preserve the
// projection horizon of one original XML read, even when its transactions or
// room turns are shorter. Never persist a future sample, seal, or cursor here.
export function biliProjectionWindow(store,source,text,closed,raw,quantum,nextQuantum=quantum) {
  const previous=store.get('SELECT window FROM bili_chat_clock WHERE source=?',source.id);
  const window=previous ? JSON.parse(previous.window) : {anchors:[]};
  let last=0, latest=window.latest??0, start=0;
  const ranges=raw && !closed ? new Map() : null;
  // A running writer can keep appending before the next room turn. A few
  // hashes let each complete interval retain its original projection without
  // holding a large XML buffer or repeatedly reading the rest of the file.
  // Hash exactly the ranges used by the follow-up reads. The first chunk
  // was already read using the original byte budget.
  const remember=end=>{
    const hash=createHash('sha256').update(raw.subarray(start,end)).digest('hex');
    ranges.set(start,{bytes:end-start,hash});
    start=end;
  };
  const observe=match=>{
    if (match[1]==='cbclock') {
      const point=clockPoint(xmlAttributes(match[2]));
      if (point) {
        appendAnchor(window,point);
        latest=Math.max(latest,point.at);
      }
    } else if (!closed && match[1]==='d') {
      // Use the same 90s cutoff for the entire original read. Otherwise a
      // later batch can release old receipts after newer ones took their slots.
      const t=clockedTime(match[2],source.start);
      if (t!==undefined) {
        const age=t-source.start;
        if (age>=0 && age<=MAX_ELAPSED) latest=Math.max(latest,age);
        return;
      }
      const attrs=xmlAttributes(match[2]), time=chatEventTime(attrs,source.start);
      if (isClockedChat(attrs,time,source.start)) latest=Math.max(latest,time-source.start);
    }
  };
  // The preview only needs an end offset per range. The full parser still
  // measures individual events when indexing their permanent byte IDs, or
  // when a partial outer tag makes a slice ambiguous.
  const measureEach=(value,from)=>{
    for (const {match,end} of chatEventsWithOffsets(value,from)) {
      if (ranges && end-start>(start?nextQuantum:quantum) && last>start) remember(last);
      last=end;
      observe(match);
    }
  };
  if (text!==undefined && ranges) measureEach(text,0);
  else if (text!==undefined) {
    const pattern=chatEventPattern();
    let match,next=0;
    while ((match=pattern.exec(text))) {
      observe(match);
      next=pattern.lastIndex;
    }
    if (!closed) last=Buffer.byteLength(text.slice(0,next));
  } else {
    // The caller checked UTF-8 for the entire live read. Restart at the last
    // complete event so a split character or tag is decoded again in full.
    while (start<raw.length) {
      const end=Math.min(start+(start?nextQuantum:quantum),raw.length);
      const part=raw.toString('utf8',start,end);
      const pattern=chatEventPattern();
      let match,next=0,nested=false;
      while ((match=pattern.exec(part))) {
        if (match.index!==next && /<(?:d|sc|sc_retract|gift|guard|density|cbclock)\s/.test(part.slice(next,match.index))) {
          nested=true;
          break;
        }
        observe(match);
        next=pattern.lastIndex;
      }
      last=start+Buffer.byteLength(part.slice(0,next));
      if (nested || (!next && end<raw.length)) {
        measureEach(raw.toString('utf8',last),last);
        break;
      }
      if (end===raw.length) break;
      remember(last);
    }
  }
  if (ranges && last>start) remember(last);
  if (window.opening===undefined) window.opening=openingBuffer(window.anchors);
  return {anchors:window.anchors,opening:window.opening,outOfOrder:window.outOfOrder,latest,closed,ranges,
    bytes:closed?Buffer.byteLength(text):last};
}

// Only use the platform stamp to recover a delayed burst after observing a
// stable local baseline in this file. Unknown units, clock resets or implausible
// delays must never create a negative time or move a message to another room.
function receiptTime(calibration, elapsed, stamp) {
  if (!Number.isSafeInteger(stamp) || stamp < 1e12 || stamp >= 1e13) return elapsed;
  const offset = elapsed - stamp / 1000;
  const last = calibration.at(-1);
  if (last && (elapsed<last.at || elapsed-last.at>HORIZON || offset<last.offset-0.75)) calibration.length=0;
  if (calibration.length>=3) {
    // Sub-second differences are common even on two simultaneous connections.
    // A single unusually fast receipt must not move all subsequent comments.
    const offsets=calibration.map(p=>p.offset).sort((a,b)=>a-b);
    const late=offset-offsets[Math.floor(offsets.length/2)];
    if (offsets.at(-1)-offsets[0]<=0.35 && late>1.5)
      return late<=60 && elapsed>=late ? elapsed-late : elapsed;
  }
  if (!calibration.length || elapsed-last.at>=0.5) {
    calibration.push({at:elapsed,offset});
    while (calibration.length>8 || calibration.some(p=>Math.abs(offset-p.offset)>0.35)) calibration.shift();
  }
  return elapsed;
}

export function indexBiliChat(store, source, events, {closed,duration,interrupted=false,xmlAnchor,xmlFingerprint,lookahead,pending,audio}) {
  const previous=store.get('SELECT * FROM bili_chat_clock WHERE source=?',source.id);
  if (!previous && !events.length) return;
  const window=previous ? JSON.parse(previous.window) : {anchors:[],calibration:[],latest:0};
  // File length and modification time can grow, but the writer's identity
  // must survive from the first indexed event through the XML footer.
  window.xmlAnchor??=xmlAnchor;
  if (xmlAnchor && window.xmlAnchor!==xmlAnchor) window.xmlChanged=true;
  const {anchors,calibration}=window;
  let {indexed=0,adjusted=0,gaps=0,uncertain=0,dropped=0,reported=0}=previous||{};
  // A projection window has fixed samples, cutoff and seal status. Once
  // examined, its pending rows cannot change category until the next window.
  // For live appends, pending corrections depend only on the same clock
  // samples and the age limit. Keep the rows in SQLite until one changes.
  const prior=pending?.prior;
  const reuse=prior && previous && !window.xmlChanged && window.latest-prior.oldest<MAX_AGE &&
    events.every(event=>!event.anchor && (event.loss || event.elapsed-prior.oldest<MAX_AGE));
  const queued=lookahead?.waiting!==undefined || reuse ? [] : store.all('SELECT data FROM bili_chat_wait WHERE source=? ORDER BY rowid',source.id)
    .map(row=>({...JSON.parse(row.data),persisted:true}));
  for (const event of events) {
    if (event.anchor) {
      appendAnchor(window,event.anchor);
      window.latest=Math.max(window.latest,event.anchor.at);
    } else if (event.loss) dropped+=event.loss;
    else {
      window.latest=Math.max(window.latest,event.elapsed);
      event.corrected=receiptTime(calibration,event.elapsed,event.stamp);
      queued.push(event);
    }
  }
  if (window.opening===undefined) window.opening=openingBuffer(anchors);
  // The rolling live window will discard its first frames. A late XML
  // footer on the previous file may still need those exact bounds.
  if (window.opening===null && window.beforeOpen===undefined && source.start>0 && anchors[0]?.at<0)
    window.beforeOpen=preOpeningFrames(anchors);
  if (window.beforeOpen===null && window.inputClock===undefined && source.start>0)
    window.inputClock=openingInputClock(anchors);
  if ((window.firstPicture===undefined && (anchors.length>=3 || closed)) ||
      (window.opening && window.firstPicture===null))
    window.firstPicture=openingLowerBound(anchors,window.opening);
  const {anchors:points,opening}=lookahead ?? window;
  if (!interrupted && !window.xmlChanged && !window.outOfOrder && !lookahead?.outOfOrder)
    observeTimeline(store,source,window,points,audio);
  const finalTime=closed || lookahead?.closed===true;
  const paired=queued.length>0 && (lookahead ? (lookahead.paired??=hasPairedSteps(points)) : hasPairedSteps(points));
  const projectionOptions={closed:finalTime,duration,completeTail:!interrupted && !window.xmlChanged,paired,timing:window.timing,
    outOfOrder:lookahead?.outOfOrder || window.outOfOrder,memo:queued.length>1 ? {} : undefined};
  const fitting=!finalTime && (!points.length || (opening===undefined && points.some(p=>!p.reliable)));
  const latest=lookahead?.latest??window.latest;
  let waiting=lookahead?.waiting??(reuse?prior.waiting:0);
  let oldest=reuse?prior.oldest:Infinity;
  // Keep the two index writes together in this transaction, but visit one
  // table at a time. Keep references only for inserts that actually won.
  let saveMessage,savePending,unqueue;
  let senderCount=0;
  for (const entry of queued) {
    const {id,elapsed,corrected,user,text,color,sender,lottery,bridge,persisted}=entry;
    // A comment can arrive in the new XML while the first GOPs are still
    // draining. Use the same fit on both sides of the XML handoff.
    let projection;
    if (bridge) projection={state:'gap'};
    else if (opening && corrected>=0 && corrected<opening.until)
      projection={state:'aligned',time:opening.offset+(opening.end-opening.offset)*corrected/opening.until};
    else if (fitting) projection={state:'pending'};
    else projection=projectBiliTime(points,corrected,projectionOptions);
    // Repeat and rate rules consume insertion order. Do not let a later
    // visible comment overtake an earlier receipt waiting on this source.
    // Sealing, age and capacity still force the same bounded release.
    // A handoff with a measured clock may later become visible. Inserting
    // it ahead of pending receipts changes the repeat filter on XML splits.
    const hold=projection.state==='pending' ||
      (!finalTime && waiting>0 && (projection.state!=='gap' || (bridge && window.timing)));
    if (hold && latest-elapsed<MAX_AGE && waiting<MAX_WAIT) {
      if (!persisted) {
        savePending??=store.db.prepare('INSERT OR IGNORE INTO bili_chat_wait VALUES(?,?,?,?)');
        savePending.run(source.id,id,elapsed,JSON.stringify(entry));
      }
      if (pending && elapsed<oldest) oldest=elapsed;
      waiting++;
      continue;
    }
    if (finalTime && !bridge && elapsed===corrected && projectionOptions.completeTail && !projectionOptions.outOfOrder &&
        window.timing?.reference!==undefined && (projection.state==='gap' || projection.unplaced))
      projection=lastVisibleFrame(store,source,window.timing,points,corrected,duration)??projection;
    const aligned=projection.state==='aligned';
    const time=aligned ? projection.time : elapsed;
    const gap=projection.state==='gap' || (finalTime && duration>0 && (time>=duration || projection.unplaced===true));
    if (persisted) {
      unqueue??=store.db.prepare('DELETE FROM bili_chat_wait WHERE source=? AND message=?');
      unqueue.run(source.id,id);
    }
    saveMessage??=store.db.prepare('INSERT OR IGNORE INTO danmaku VALUES(?,?,?,?,?,?,?,?)');
    if (!saveMessage.run(id,source.session,source.id,source.start+time,user,text,gap?'cb-gap':'d',color).changes) continue;
    if (bridge) {
      store.run('INSERT INTO bili_chat_bridge(message,source,elapsed,corrected) VALUES(?,?,?,?)',id,source.id,elapsed,corrected);
      window.bridged=true;
    }
    // Some cb-gap rows are merely uncertain or come from an interrupted XML.
    // Only track new clock-confirmed gaps, never sweep old hidden messages.
    // NULL identifies a hole bracketed inside this file. A tail or handoff
    // must still be tested against the first picture of the following file.
    if (projection.state==='gap' && !interrupted) {
      const last=points.at(-1);
      // Without a duration cutoff only a measured PTS jump can be a gap.
      const inside=!bridge && last && corrected<last.at && projectBiliTime(points,corrected).state==='gap';
      if (inside || bridge || (last?.reliable && corrected>last.at)) {
        store.run('INSERT INTO bili_chat_cleanup VALUES(?,?,?)',id,source.session,inside?null:corrected);
        if (!inside && !bridge) window.clockTail=true;
      }
    } else if (gap && projection.state==='uncertain' && !interrupted && !window.xmlChanged &&
        !window.outOfOrder && corrected===elapsed) {
      // After a long outage the final video beat cannot by itself locate a
      // receipt. Keep a bounded list of newly hidden IDs for a later proof
      // from BOTH files. No cleanup entry, and no search of old hidden rows.
      const last=points.at(-1);
      if (last?.reliable && last.input>last.output && elapsed>last.at &&
          elapsed-last.at<=MAX_AGE && (window.deferredTail?.length??0)<MAX_WAIT) {
        (window.deferredTail??=[]).push([id,elapsed]);
        window.clockTail=true;
      }
    }
    // This queue belongs to this call. Only reuse slots already consumed
    // by the iterator, in insertion order, without touching the input array.
    if (sender) queued[senderCount++]=entry;
    if (lottery) store.run("INSERT OR IGNORE INTO danmaku_filters VALUES(?,'lottery')",id);
    indexed++;
    if (gap) gaps++;
    else if (!aligned) uncertain++;
    else if (Math.abs(time-elapsed)>0.35) adjusted++;
  }
  if (senderCount) {
    const saveSender=prepareSenderInsert(store);
    for (let i=0;i<senderCount;i++) {
      const {id,sender}=queued[i];
      saveSender.run(id,sender.platform,sender.uid);
    }
  }
  if (closed && !interrupted) {
    window.sealed=true;
    window.xmlFingerprint??=xmlFingerprint;
  }
  const ready=!window.checked && (window.opening && duration>=window.opening.high ||
    window.sealed && window.beforeOpen && duration>=window.beforeOpen.at(-1)[3] ||
    window.sealed && (window.inputClock && duration>=window.inputClock.through || window.timing?.previous && duration>=window.timing.through));
  if (ready) window.checked=true;
  // Do not keep an entire broadcast in RAM. XML retains the original samples.
  window.anchors=anchors.slice(-300).filter(a=>a.at>=window.latest-HORIZON);
  if (pending && waiting && !window.xmlChanged && anchors.length===window.anchors.length)
    pending.next={cursor:pending.cursor,waiting,oldest};
  if (closed && !reported) {
    store.diagnostics?.record('B站弹幕校时',`段内已保存 ${indexed} 条，校正超过 350 毫秒 ${adjusted} 条，缺口留档 ${gaps} 条，未确认 ${uncertain} 条，采样未保留 ${dropped} 条`);
    reported=1;
  }
  store.run(`INSERT INTO bili_chat_clock VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET
    window=excluded.window,indexed=excluded.indexed,adjusted=excluded.adjusted,gaps=excluded.gaps,
    uncertain=excluded.uncertain,dropped=excluded.dropped,reported=excluded.reported`,
    source.id,JSON.stringify(window),indexed,adjusted,gaps,uncertain,dropped,reported);
  reconcileBiliBridge(store,source,window.sealed && (window.bridged || window.clockTail),ready);
  return waiting;
}

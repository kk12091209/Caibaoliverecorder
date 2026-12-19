import { clockPoint, indexBiliChat, isClockedChat } from './bili-chat-sync.js';
import { recordIndexedXml } from './interrupted-recording-receipts.js';
import { decodeXML, chatEventTime, chatMessageId, xmlAttributes } from './chat-xml.js';
import { recordingAnchor } from './recording-content.js';
import { fingerprint } from './storage-files.js';
import { chatRate, isLongChat } from './chat-rules.js';
import { giftFromXml, retractSuperChat, saveGift } from './gifts.js';
import { prepareSenderInsert, advanceSenderIndexes, senderFromXml, saveSender } from './senders.js';

// The p field can contain extra platform metadata. Only timestamp, color,
// server timestamp and sender are consumed here. Reuse one local buffer,
// clearing any missing suffix so a short record cannot inherit a sender.
function readChatFields(text,fields) {
  let from=0;
  for (let i=0;i<=6;i++) {
    const end=text.indexOf(',',from);
    if (i===0 || i===3 || i===4 || i===6)
      fields[i]=end<0 ? text.slice(from) : text.slice(from,end);
    if (end<0) {
      fields.length=i+1;
      return;
    }
    from=end+1;
  }
}

const lotteryPattern=/^(?:anchor|red-pocket):[1-9]\d{0,19}$/;

function parseChatBatch(store,source,state,from,records) {
  const fields=new Array(7);
  let nextPos = from;
  const sync = [];
  const messages = [], lotteryMessages = [], density = [],gifts=[],senders=[],retractions=[];
  for (const {match,offset:byteOffset,end} of records) {
    // Keep paid messages out of the ordinary chat quota and index.
    nextPos = end;
    const attributes = xmlAttributes(match[2]);
    if (match[1] === 'cbclock') {
      const anchor=clockPoint(attributes);
      if (anchor) sync.push({anchor});
      continue;
    }
    if(match[1]==='gift'||match[1]==='guard'||match[1]==='sc'){
      const gift=giftFromXml(match[1],attributes,source,byteOffset,match[1]==='sc'?decodeXML(match[3]||''):'');
      if(gift)gifts.push(gift);continue;
    }
    if(match[1]==='sc_retract') {retractions.push(attributes.scid);continue;}
    if(match[1]==='density') {
      const local=Number(attributes.ts), count=Number(attributes.count), kept=Number(attributes.kept);
      if(Number.isSafeInteger(local)&&local>=0&&local<=366*86400&&Number.isSafeInteger(count)&&count>=0&&count<=1000000000&&Number.isSafeInteger(kept)&&kept>=0&&kept<=count&&kept<=2000) {
        density.push([source.session,source.id,source.start+local,count-kept]);
        if (attributes.cb==='1' && count>kept) sync.push({loss:count-kept});
      }
      continue;
    }
    // Time, colour, server stamp and sender all live in the same XML field.
    readChatFields(attributes.p||'',fields);
    const time = chatEventTime(attributes,source.start,fields[0]);
    const id = chatMessageId(source,byteOffset);
    const content = decodeXML(match[3] || '');
    const lottery=!!attributes.lottery && lotteryPattern.test(attributes.lottery);
    if (match[1]==='d' && isClockedChat(attributes,time,source.start)) {
      const sender=senderFromXml(attributes,source,store,state,fields);
      if (state.senderPlatform==='bilibili') {
        // Reserve the correction field before calibration fills the batch.
        sync.push({id, elapsed:time-source.start, stamp:Number(fields[4]), color:fields[3]||'16777215',
          user:attributes.user || '观众', text:content.slice(0,10000), sender,
          bridge:attributes.cb==='gap', lottery, corrected:undefined});
        continue;
      }
    }
    if (Number.isFinite(time) && !isLongChat(content)) {
      messages.push([id, source.session, source.id, time, attributes.user || '观众', content.slice(0, 10000), match[1], fields[3] || '16777215']);
      const sender=senderFromXml(attributes,source,store,state,fields);
      if(sender)senders[messages.length-1]=sender;
      // Written only after the recorder observed an explicit lottery event,
      // matching its exact passphrase inside the server's activity window.
      if (lottery) lotteryMessages.push(messages.length-1);
    }
  }
  return {nextPos,sync,messages,lotteryMessages,density,gifts,senders,retractions};
}

// This path also handles older XML without clock samples. Prepare each query
// once per batch. Lottery labels on pre-existing rows invalidate cached layouts.
function insertChatMessages(store,messages,lotteryMessages,senders) {
  if (!messages.length) return null;
  // XML offsets give each message a unique ID. Use its position in this
  // batch for both sender and lottery metadata instead of a second ID index.
  const inserted=lotteryMessages.length || senders.length ? new Uint8Array(messages.length) : null;
  const counts=new Map(), rate=chatRate(store);
  const count=store.db.prepare("SELECT COUNT(*) AS count FROM danmaku WHERE session=? AND type='d' AND time>=? AND time<?");
  const insert=store.db.prepare('INSERT OR IGNORE INTO danmaku VALUES(?,?,?,?,?,?,?,?)');
  for (let i=0;i<messages.length;i++) {
    const values=messages[i];
    const second=Math.floor(values[3]);
    let used=counts.get(second);
    if (used===undefined) {
      used=count.get(values[1],second,second+1).count;
      counts.set(second,used);
    }
    if (used>=rate || !insert.run(...values).changes) continue;
    if (inserted) inserted[i]=1;
    counts.set(second,used+1);
  }
  if (senders.length) {
    // A successful insert already proves presence in this transaction.
    // Duplicates and rate-limited rows still need the existing-row check.
    const write=prepareSenderInsert(store);
    for (let i=0;i<senders.length;i++) {
      const sender=senders[i];
      if (!sender) continue;
      const id=messages[i][0];
      if (inserted[i]) write.run(id,sender.platform,sender.uid);
      else saveSender(store,id,sender);
    }
  }
  return inserted;
}

// The XML position, sender indexes and all accepted messages advance together.
// In-memory queue state is published only after the transaction commits.
export function commitChatBatch(store,source,state,current,precise,buffer,from,records,sealed,lookahead) {
  const batch=stageChatBatch(store,source,state,current,precise,buffer,records,from,sealed,lookahead);
  if (batch.nextPos>from || sealed) store.transaction(batch.write);
  batch.publish();
  return batch.nextPos;
}

export function stageChatBatch(store,source,state,current,precise,buffer,records,from=current.xmlpos,sealed=false,lookahead) {
  const {nextPos,sync,messages,lotteryMessages,density,gifts,senders,retractions} =
    parseChatBatch(store,source,state,from,records);
  const pending=!sealed && !lookahead && sync.length ? {
    prior:state.clockWait?.cursor===from ? state.clockWait : undefined,cursor:nextPos
  } : undefined;
  let waiting;
  const write=() => {
    if (sync.length || sealed) waiting=indexBiliChat(store,source,sync,{
      closed:sealed,duration:current.duration,lookahead,pending,audio:state.audio,xmlAnchor:recordingAnchor(precise),
      xmlFingerprint:sealed?fingerprint(precise):undefined
    });
    if (nextPos <= from) return;
    const inserted=insertChatMessages(store,messages,lotteryMessages,senders);
    for(const values of density)store.run('INSERT OR IGNORE INTO danmaku_density VALUES(?,?,?,?)',...values);
    for(const gift of gifts)saveGift(store,gift);
    for(const id of retractions)retractSuperChat(store,source.session,id);
    // New rows and their flags become visible atomically to the rowid
    // cursor. Rebuild only when a previously indexed row is reclassified.
    let changed=false;
    for (const i of lotteryMessages) {
      const added=store.run("INSERT OR IGNORE INTO danmaku_filters(message,reason) VALUES(?,'lottery')",messages[i][0]);
      if (added.changes && !inserted[i]) changed=true;
    }
    if (changed) store.density?.invalidate(source.session);
    recordIndexedXml(store,source,precise,from,buffer.subarray(from-current.xmlpos,nextPos-current.xmlpos));
    store.run('UPDATE sources SET xmlpos=? WHERE id=?', nextPos, source.id);
    advanceSenderIndexes(store,source.id,from,nextPos);
  };
  // Keep the cursor and in-memory clock wait together across rollbacks.
  function publish() {
    if (lookahead && waiting!==undefined) lookahead.waiting=waiting;
    state.clockWait=pending?.next;
  }
  return {source,state,from,nextPos,write,publish};
}

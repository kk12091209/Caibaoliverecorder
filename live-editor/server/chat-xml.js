import {hash,randomUUID} from 'node:crypto';

export const CHAT_BATCH_SIZE=512;

// Fresh regex per read: each caller owns its scan cursor and byte offsets.
export function chatEventPattern() {
  return /<(d|sc|sc_retract|gift|guard|density|cbclock)\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
}

export function chatEventTime(attributes,start,first=(attributes.p || '').split(',',1)[0]) {
  return Number(first || attributes.ts || 0)+start;
}

// XML matches use UTF-16 indices, while durable cursors and event IDs use
// UTF-8 bytes. Measure each gap and complete record once, excluding a torn tail.
export function* chatEventsWithOffsets(text, start) {
  let previousEnd = 0, end = start;
  const pattern=chatEventPattern();
  let match;
  while ((match=pattern.exec(text))) {
    const offset = end + (match.index === previousEnd ? 0 : Buffer.byteLength(text.slice(previousEnd, match.index)));
    end = offset + Buffer.byteLength(match[0]);
    previousEnd = match.index + match[0].length;
    yield {match, offset, end};
  }
}

// Keep the existing 4 MiB physical read and split only between complete
// records. A large tag or a multi-byte character can straddle any byte budget.
// One-record lookahead keeps the XML footer in the last transaction.
export function* chatBatches(text,start,limit=CHAT_BATCH_SIZE) {
  let records=[];
  for (const record of chatEventsWithOffsets(text,start)) {
    if (records.length>=limit) {
      yield {records,final:false};
      records=[];
    }
    records.push(record);
  }
  yield {records,final:true};
}

// Mark new sources for receipt-order placement without changing the
// byte-based identity used by edits, sender lookups and XML recovery.
export function newSourceId() {
  const id=randomUUID();
  return id.slice(0,14)+'8cb8'+id.slice(18);
}

export function chatMessageId(source, offset) {
  return hash('sha256',`${source.id}:${offset}`,'hex').slice(0,32);
}

export const decodeXML = s => !s.includes('&') ? s : s.replace(/&#x([0-9a-f]+);|&#(\d+);|&(lt|gt|quot|apos|amp);/gi, (_, x, d, n) => x || d ? String.fromCodePoint(Math.min(0x10ffff, parseInt(x || d, x ? 16 : 10))) : ({lt:'<',gt:'>',quot:'"',apos:"'",amp:'&'}[n] || ''));

// Recorder-produced ordinary chat carries two mandatory attributes and
// an optional display name. Any additional fields, platform tags or
// duplicate attributes must still go through the full parser.
const clockedFields=/^(?:p="([^"]*)" cb="(1|gap)"|cb="(1|gap)" p="([^"]*)")(?: user="([^"]*)")?$/;

export function clockedTime(text,start) {
  // Lookahead only needs the timestamp. Validate the same grammar without
  // allocating all capture groups for every comment in the recording.
  if (!clockedFields.test(text)) return;
  const from=text.indexOf('p="')+3;
  const p=decodeXML(text.slice(from,text.indexOf('"',from))), separator=p.indexOf(',');
  const time=separator<0?p:p.slice(0,separator);
  return Number(time||0)+start;
}

export function xmlAttributes(text) {
  // Only a bare p field is unambiguous. More attributes and duplicate
  // fields still use the full decoder, preserving their order.
  if (text.startsWith('p="') && text.indexOf('"',3)===text.length-1)
    return {p:decodeXML(text.slice(3,-1))};
  const fast=clockedFields.exec(text);
  if (fast) {
    const values=fast[1]!==undefined ? {p:decodeXML(fast[1]),cb:fast[2]} : {cb:fast[3],p:decodeXML(fast[4])};
    if (fast[5]!==undefined) values.user=decodeXML(fast[5]);
    return values;
  }
  const attributes = {},pattern=/([\w-]+)="([^"]*)"/g;
  let match;
  while ((match=pattern.exec(text))) attributes[match[1]]=decodeXML(match[2]);
  return attributes;
}

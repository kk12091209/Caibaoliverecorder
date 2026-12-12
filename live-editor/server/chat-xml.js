import {createHash} from 'node:crypto';

// Fresh regex per read: each caller owns its scan cursor and byte offsets.
export function chatEventPattern() {
  return /<(d|sc|sc_retract|gift|guard|density)\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
}

// XML matches use UTF-16 indices, while durable cursors and event IDs use
// UTF-8 bytes. Measure each gap and complete record once, excluding a torn tail.
export function* chatEventsWithOffsets(text, start) {
  let previousEnd = 0, end = start;
  for (const match of text.matchAll(chatEventPattern())) {
    const offset = end + (match.index === previousEnd ? 0 : Buffer.byteLength(text.slice(previousEnd, match.index)));
    end = offset + Buffer.byteLength(match[0]);
    previousEnd = match.index + match[0].length;
    yield {match, offset, end};
  }
}

export function chatMessageId(source, offset) {
  return createHash('sha256').update(`${source.id}:${offset}`).digest('hex').slice(0,32);
}

export const decodeXML = s => s.replace(/&#x([0-9a-f]+);|&#(\d+);|&(lt|gt|quot|apos|amp);/gi, (_, x, d, n) => x || d ? String.fromCodePoint(Math.min(0x10ffff, parseInt(x || d, x ? 16 : 10))) : ({lt:'<',gt:'>',quot:'"',apos:"'",amp:'&'}[n] || ''));

export function xmlAttributes(text) {
  const attributes = {};
  for (const [, name, value] of text.matchAll(/([\w-]+)="([^"]*)"/g)) {
    attributes[name] = decodeXML(value);
  }
  return attributes;
}

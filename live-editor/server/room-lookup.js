import { platformSignal } from './recorder-platform.js';

export function numericRoomId(value){
  const input=String(value??'').trim();if(!/^\d+$/.test(input))return null;
  if(input.length>20||BigInt(input)===0n)throw new Error('请输入有效的直播间号。');
  return BigInt(input).toString();
}

// A resolver can outlive its timeout (for example a delayed browser reply).
// Only race read-only discovery. Writes and recorder shutdown must be drained.
async function lookupCandidate(platform, id, parentSignal) {
  const signal = platformSignal(platform, parentSignal);
  signal.throwIfAborted();
  const candidate = Promise.withResolvers();
  const abort = () => candidate.reject(signal.reason);
  signal.addEventListener('abort', abort, {once:true});
  try {
    Promise.resolve(platform.lookupRoom(id, signal)).then(candidate.resolve, candidate.reject);
    return await candidate.promise;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function discoverRoomNumber(id, platforms, {signal=AbortSignal.timeout(10000)}={}) {
  const lookups = [...platforms];
  const results = await Promise.allSettled(lookups.map(platform => lookupCandidate(platform, id, signal)));
  const candidates = [], unavailable = [];
  for (let index = 0; index < results.length; index++) {
    const result = results[index], platform = lookups[index].id;
    if (result.status === 'rejected') {
      if (result.reason?.code !== 'ROOM_NOT_FOUND') unavailable.push(platform);
      continue;
    }
    const room = result.value;
    if (!room) continue;
    const { roomNumber, url } = room;
    candidates.push({
      platform, roomNumber,
      name: String(room.name || `直播间 ${roomNumber}`).slice(0, 100),
      title: String(room.title || '').slice(0, 300),
      streaming: !!room.streaming,
      url,
    });
  }
  return { candidates, unavailable };
}

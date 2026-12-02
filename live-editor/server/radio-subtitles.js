// These are subtitle observations carried by video frames. The source does not
// provide speech start/end times; a subtitle must never drive the mic indicator.
export const RADIO_SUBTITLE_TTL = 2.5;
const layoutTTL = 6;

function captionText(value) {
  if (typeof value !== 'string' || value.length > 1024) return null;
  return Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/gu, ' ').trim()).slice(0, 160).join('');
}

// The caller supplies only the already decoded top-level type-100 payload and
// its verified layout, if present. Most real subtitle packets contain no layout.
export function observeRadioSubtitle(state, time, frame, value, roomId) {
  if (!Number.isFinite(time) || !roomId) return;
  // H.264 B frames can present out of decode order. Never make an earlier
  // revision reappear after a newer one in the presentation timeline.
  const at = Math.max(state.at ?? time, time);
  let clear = state.channel !== roomId && !!state.showing;
  if (state.channel !== roomId) {
    state.channel = roomId;
    state.seats = [];
    state.layoutUntil = at;
  }
  if (frame || Object.hasOwn(value || {}, 'app_data') || state.layoutUntil <= at) {
    const seats = frame?.layout === 'douyin-radio' && frame.channel === roomId ? frame.participants : [];
    const previous = state.layoutUntil > at ? state.seats || [] : [];
    state.seats = seats.map(({position, linkId}) => previous.find(p => p.position === position && p.linkId === linkId)
      || {position, linkId});
    state.layoutUntil = seats.length ? at + layoutTTL : at;
    if (state.showing && !state.seats.some(p => p.linkId === state.showing && p.position === state.position)) clear = true;
  }
  const items = value?.audio_subtitle?.subtitles;
  if (Array.isArray(items) && items.length <= 9 && state.seats?.length) {
    // Revisions replace the whole sentence. Final and draft counters are
    // distinct per speaker; neither is an ordering across different seats.
    let chosen;
    for (const item of items) {
      const person = state.seats.find(p => p.linkId === item?.user_id);
      const text = captionText(item?.text);
      if (!person || text === null || !Number.isSafeInteger(item.sequence) || item.sequence < 0 ||
          typeof item.definite !== 'boolean') continue;
      const counter = item.definite ? 'finalSequence' : 'draftSequence';
      if (person[counter] !== undefined && item.sequence <= person[counter]) continue;
      person[counter] = item.sequence;
      chosen = {person,text};
    }
    // The UI has one caption area. For a packet with several valid updates,
    // take the last accepted item in the platform-provided order.
    if (chosen?.text) {
      const {person,text} = chosen;
      state.at = at;
      state.showing = person.linkId;
      state.position = person.position;
      return {time:at,data:{channel:roomId,position:person.position,linkId:person.linkId,text}};
    }
    if (!items.length || (chosen && state.showing === chosen.person.linkId)) clear = true;
  }
  if (frame) state.at = at;
  if (clear && state.showing) {
    state.showing = '';
    state.at = at;
    return {time:at,data:{}};
  }
}

// Split only confirmed SEI layouts. A polled roster alone cannot establish that
// a caption belongs to a microphone in the currently displayed composition.
export function withRadioSubtitles(frames, subtitles) {
  if (!subtitles.length) return frames;
  const result = [];
  let next = 0;
  for (const event of frames) {
    if (event.layout !== 'douyin-radio') { result.push(event); continue; }
    while (next < subtitles.length && subtitles[next].end <= event.time) next++;
    let start = event.time;
    for (let i = next; i < subtitles.length && subtitles[i].time < event.end; i++) {
      const row = subtitles[i], cue = row.data;
      if (!cue.text || cue.channel !== event.channel ||
          !event.participants.some(p => p.position === cue.position && p.linkId === cue.linkId)) continue;
      const begin = Math.max(start,row.time), end = Math.min(row.end,event.end);
      if (begin >= end) continue;
      if (begin > start) result.push({...event,time:start,end:begin});
      result.push({...event,time:begin,end,radioSubtitle:{position:cue.position,linkId:cue.linkId,text:cue.text}});
      start = end;
    }
    if (start < event.end) result.push(start === event.time ? event : {...event,time:start});
  }
  return result;
}

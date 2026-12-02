import {observeRadioSubtitle,RADIO_SUBTITLE_TTL} from './radio-subtitles.js';

const tracks = [
  ['linkmic_frames', 6, 'frame'],
  ['camera_frames', 10, 'camera'],
  ['radio_subtitles', RADIO_SUBTITLE_TTL, 'subtitle'],
];

// Separate media scanning from publication during upgrades. Ordered reads of
// the queue also handle backwards timestamps larger than the live lookback.
export function installLinkmicStaging(store) {
  store.run(`CREATE TABLE IF NOT EXISTS linkmic_observations(
    source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    time REAL NOT NULL, sequence INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(source,time,sequence)) WITHOUT ROWID`);
  store.run(`CREATE TABLE IF NOT EXISTS linkmic_intervals_pending(
    source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    track TEXT NOT NULL, time REAL NOT NULL, end REAL NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(source,track,time)) WITHOUT ROWID`);
}

function recordFrame(store, source, state, table, ttl, time, data, staged) {
  const value=JSON.stringify(data), previous=state[table];
  const target=staged?'linkmic_intervals_pending':table;
  const key=staged?'source=? AND track=?':'source=?';
  const args=staged?[source,table]:[source];
  if(previous?.value===value&&time-previous.seen<=ttl) {
    store.run(`UPDATE ${target} SET end=? WHERE ${key} AND time=?`,time+ttl,...args,previous.start);
    previous.seen=time;
    previous.end=time+ttl;
    return;
  }
  if(previous&&previous.start<time)
    store.run(`UPDATE ${target} SET end=MIN(end,?) WHERE ${key} AND time=?`,time,...args,previous.start);
  if(staged)store.run(`INSERT OR REPLACE INTO ${target}(source,track,time,end,data) VALUES(?,?,?,?,?)`,source,table,time,time+ttl,value);
  else store.run(`INSERT OR REPLACE INTO ${target}(source,time,end,data) VALUES(?,?,?,?)`,source,time,time+ttl,value);
  state[table]={start:time,seen:time,end:time+ttl,value};
}

export function recordTimeline(store, source, state, samples, roomId, staged=false) {
  for(const {time,frame,camera,speech} of samples) {
    const subtitle=roomId&&speech&&observeRadioSubtitle(state.subtitleState??={},time,frame,speech,roomId)?.data;
    const sample={frame,camera,subtitle};
    for(const [table,ttl,kind] of tracks)if(sample[kind])
      recordFrame(store,source,state,table,ttl,time,sample[kind],staged);
  }
}

// A live tail is shown immediately. Before more packets arrive, restore the
// last settled state and replay the small tail in display order. Earlier rows
// never change, except for the expiry of the last interval in each track.
export function renewLiveTimeline(store, source, progress, samples, decodeTime, roomId, complete) {
  const state=progress.timeline??={};
  const through=progress.settledThrough??-Infinity;
  const pending=(progress.tail||[]).concat(samples);
  const tail=pending.filter(sample=>sample.time>through).sort((a,b)=>a.time-b.time);
  if(tail.length<pending.length)progress.rebuild=true;
  if(progress.tail?.length) {
    for(const [table] of tracks) {
      if(Number.isFinite(through))store.run(`DELETE FROM ${table} WHERE source=? AND time>?`,source,through);
      else store.run(`DELETE FROM ${table} WHERE source=?`,source);
      const previous=state[table];
      if(previous)store.run(`UPDATE ${table} SET end=? WHERE source=? AND time=?`,previous.end,source,previous.start);
    }
  }
  // A longer reordering survives the live pass as a rebuild request. Cap the
  // persisted speculative data even if the source sends many equal timestamps.
  const cutoff=complete?Infinity:Math.max((decodeTime??0)-1,tail.at(-1024)?.time??-Infinity);
  let count=0;
  while(count<tail.length&&tail[count].time<=cutoff)count++;
  if(count) {
    recordTimeline(store,source,state,tail.slice(0,count),roomId);
    progress.settledThrough=tail[count-1].time;
  }
  progress.tail=tail.slice(count);
  if(progress.tail.length)recordTimeline(store,source,structuredClone(state),progress.tail,roomId);
}

export function publishLinkmicTimeline(store,source) {
  for(const [table] of tracks) {
    store.run(`DELETE FROM ${table} WHERE source=?`,source);
    store.run(`INSERT INTO ${table}(source,time,end,data)
      SELECT source,time,end,data FROM linkmic_intervals_pending WHERE source=? AND track=?`,source,table);
  }
  store.run('DELETE FROM linkmic_intervals_pending WHERE source=?',source);
}

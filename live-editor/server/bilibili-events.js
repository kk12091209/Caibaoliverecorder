import path from 'node:path';
import { observeCoreRecordingFiles } from './recording-file-receipts.js';
import { registerSegment, closeSegment, transitionRecording } from './recording-sessions.js';

// A task ID refers to one native writer, not the entire broadcast. It changes
// on reconnect. Older cores omit it, so also compare the source's wall time.
const writerKey = source => 'recording-writer:' + source.id;
const writerId = data => typeof data.SessionId === 'string' ? data.SessionId : '';

function sourceFile(directory, relativePath) {
  const file = path.resolve(directory, String(relativePath || ''));
  const relative = path.relative(directory, file);
  if (relative.startsWith('..') || path.isAbsolute(relative) || !/\.flv$/i.test(file))
    throw Error('录制文件路径无效。');
  return file;
}

// Reuse a fixed number of statements for event bursts. Keep neither result
// rows nor references to previous database connections between app instances.
function eventStatements(db) {
  return {
    seen:db.prepare('SELECT 1 FROM events WHERE id=?'),
    done:db.prepare('INSERT OR IGNORE INTO events VALUES(?)'),
    file:db.prepare(`SELECT s.*, a.room AS ownerRoom, a.deleted_at AS removed FROM sources s
      JOIN sessions a ON a.id=s.session WHERE s.path=?`),
    writer:db.prepare('SELECT value FROM settings WHERE key=?'),
    bind:db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)'),
    active:db.prepare(`SELECT * FROM sessions WHERE room=? AND deleted_at=''
      AND status IN ('recording','waiting') ORDER BY created DESC LIMIT 1`),
    sessions:db.prepare(`SELECT id FROM sessions WHERE room=? AND deleted_at='' AND
      (status IN ('recording','waiting') OR (? AND status='finished' AND
       EXISTS (SELECT 1 FROM sources WHERE session=sessions.id AND closed=0)))`),
    latest:db.prepare('SELECT id,wall FROM sources WHERE session=? ORDER BY start DESC,rowid DESC LIMIT 1'),
  };
}

function matchesWriter(queries, source, data) {
  const writer = writerId(data);
  if (!writer) return true;
  const saved = queries.writer.get(writerKey(source));
  return !saved || saved.value === JSON.stringify(writer);
}

function endSession(store, queries, room, type, data, timestamp) {
  const streamEnded = type === 'StreamEnded';
  const status = streamEnded || !data.Streaming ? 'finished' : 'waiting';
  const at = Date.parse(timestamp);
  store.transaction(() => {
    const sessions = queries.sessions.all(room, +streamEnded);
    for (const session of sessions) {
      const latest = queries.latest.get(session.id);
      if (latest && (at < Date.parse(latest.wall) || !matchesWriter(queries, latest, data))) continue;
      transitionRecording(store, session.id, status, {seal:streamEnded});
    }
  });
}

async function fileEvent(recorder, queries, room, event) {
  const {store, directory} = recorder;
  const {EventType:type, EventData:data} = event;
  const file = sourceFile(directory, data.RelativePath);
  if (store.wasSourceDeleted(file)) return;
  const opening = type === 'FileOpening';
  // A late file must remain readable after a user stop, but the event itself
  // cannot restore monitoring, grant deletion rights or opt into a post.
  const stopped = recorder.quitting || recorder.roomState.get(room)?.enabled === false;
  const opened = Date.parse(data.FileOpenTime);
  // Old notifications may omit a usable file clock. The event time suffices
  // for indexing, never for cleanup eligibility or a live posting trigger.
  const wall = Number.isFinite(opened) ? data.FileOpenTime : event.EventTimestamp;
  const writer = writerId(data);
  const existing = queries.file.get(file);
  let source = existing;
  let historical = stopped;
  if (!source) {
    const active = queries.active.get(room);
    // A missed segment can first surface after a new writer takes over. An
    // older file from a different writer must not become the new tail, shift
    // existing edit times or receive the active recording's permissions.
    const latest = active && queries.latest.get(active.id);
    const late = latest && opened < Date.parse(latest.wall) &&
      (!matchesWriter(queries, latest, data) || Date.parse(event.EventTimestamp) < Date.parse(latest.wall));
    const current = late ? undefined : active;
    historical ||= late || (!opening && !current);
    const segment = registerSegment(store, {
      current, room, title:data.Title || data.Name || '直播间 ' + room, file, wall,
      closed:!opening, hasXml:data.DanmakuFileCreated !== false, observed:!historical,
      eligible:opening && !historical && Number.isFinite(opened) && opened >= recorder.storageEligibilitySince,
      initialize:(session, source) => {
        if (historical) transitionRecording(store,session.id,'finishing');
        if (writer) queries.bind.run(writerKey(source), JSON.stringify(writer));
      },
    });
    source = segment.source;
  } else {
    // Scans and retries may win the race. Never transfer a path to another
    // room, grant storage ownership retroactively or reopen an indexed file.
    if (source.removed || source.ownerRoom !== room || !matchesWriter(queries, source, data)) return;
    if (data.DanmakuFileCreated === false && source.xml && Date.parse(source.wall) === opened) {
      source.xml = '';
      store.run("UPDATE sources SET xml='' WHERE id=?", source.id);
    }
  }
  if (opening && !historical && !source.closed && !source.live_opened) {
    recorder.openings.set(room, event.EventId);
    if (Number.isFinite(opened)) {
      const session = store.session(source.session);
      if (session && ['recording','waiting'].includes(session.status)) store.transaction(() => {
        if (writer && existing) queries.bind.run(writerKey(source), JSON.stringify(writer));
        const changed = store.run('UPDATE sources SET live_opened=1 WHERE id=? AND live_opened=0 AND closed=0', source.id);
        if (changed.changes) recorder.onRecordingOpened?.(session);
      });
    }
  }
  try { await observeCoreRecordingFiles(store, source, type, data); }
  catch (error) { store.diagnostics?.record('素材文件登记', error, {level:'警告'}); }
  if (!opening) closeSegment(store, {source:source.id, session:source.session});
}

function report(store, room, type, data) {
  const elapsed = (Date.parse(data.FileCloseTime) - Date.parse(data.FileOpenTime)) / 1000;
  const details = type === 'FileClosed' ?
    '；媒体时长 ' + (Number.isFinite(data.Duration) && data.Duration > 0 ? data.Duration.toFixed(1) : '未知') +
    ' 秒；打开至关闭 ' + (Number.isFinite(elapsed) && elapsed >= 0 ? elapsed.toFixed(1) : '未知') +
    ' 秒；文件 ' + (Number.isFinite(data.FileSize) ? data.FileSize : '未知') + ' 字节' : '';
  const reason = type === 'SessionEnded' && data.StopReason === 'disk_full' ? '；原片存储空间不足，已停止录制' : '';
  store.diagnostics?.record('B站录制事件', '房间 ' + room + '：' + type + details + reason);
}

export async function recordBilibiliEvent(recorder, event) {
  recorder.assertOpen();
  const {store} = recorder;
  const {EventId:id, EventType:type, EventData:data} = event || {};
  if (!data || typeof id !== 'string' || !id) throw Error('录制事件无效。');
  const room = Number(data.RoomId);
  if (!Number.isInteger(room) || room <= 0 || room > 2147483647) throw Error('房间编号无效。');
  const queries = recorder.eventStatements ??= eventStatements(store.db);
  if (queries.seen.get(id)) return;
  if (type === 'FileOpening' || type === 'FileClosed') {
    await fileEvent(recorder, queries, room, event);
  } else if (type === 'SessionEnded' && data.StopReason === 'disk_full') {
    // The on-disk latch survives SQLITE_FULL. An old incident cannot stop
    // a resumed room whose permit has already been restored.
    if (recorder.roomState.storageFullStopped({roomId:room})) {
      recorder.recovery.forget(room);
      recorder.rooms = recorder.rooms.map(raw => raw.roomId === room ?
        recorder.roomState.project({...raw,recording:false,storageFullStopped:true}) : raw);
      recorder.finishDiskStoppedRoom(room);
    }
  } else if (type === 'SessionEnded' || type === 'StreamEnded') {
    endSession(store, queries, room, type, data, event.EventTimestamp);
  }
  queries.done.run(id);
  if (['FileOpening','FileClosed','SessionEnded','StreamEnded'].includes(type)) report(store, room, type, data);
}

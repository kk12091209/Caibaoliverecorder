// Closing one adapter must not cancel a lookup on another adapter. Only the
// coordinator's signal is common to every participant in the same request.
export function platformSignal(platform, parent) {
  const local = platform.shutdownSignal;
  return local ? AbortSignal.any([parent, local]) : parent;
}

// Resolve a platform's user/room identity and any shared owners first. Only
// then dispatch to a writer. A monitor toggle is distinct from a manual start.
export function controlRoom(writer, key, action, input = {}, startOptions) {
  switch (action) {
    case 'start': return writer.startRoom(key, startOptions);
    case 'stop': return writer.stopRoom(key);
    case 'auto': return writer.setAuto(key, input.enabled);
    case 'remove': return writer.removeRoom(key, input.confirmed);
    default: throw Error('直播间操作无效。');
  }
}

export function roomAnchor(room, key) {
  return {
    ...room,
    key,
    enabled: room.recordingEnabled ?? (room.autoRecord && room.autoRecordForThisSession !== false),
    ownWebRid: String(room.webRid || room.roomId),
    legacy: true,
    history: [],
  };
}

// Legacy core counters are sampled output, not a measurement of FLV write
// latency. Keep old snapshots readable without inventing a zero latency.
export function bilibiliProgress(room) {
  return {
    outputOnly:true,
    observedAt:room.recordingObservedAt,
    bytes:room.recordingStats?.totalOutputBytes,
    mediaMs:room.recordingStats?.sessionMaxTimestamp,
  };
}

export function bilibiliHasOutput(room) {
  if (typeof room.recordingHasOutput === 'boolean') return room.recordingHasOutput;
  const output = room.recordingStats?.totalOutputBytes;
  return !Number.isFinite(output) || output > 0 || room.ioStats?.diskBytesWritten > 0;
}

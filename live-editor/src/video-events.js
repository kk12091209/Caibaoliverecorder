const playbackEvents = ['timeupdate','seeking','seeked','loadedmetadata','loadeddata','resize','play','pause','ended','emptied'];

// Bind the original listener directly. A component changing its video or
// unmounting must detach exactly the same events from the previous player.
export function bindVideoEvents(previous, next, listener, events = playbackEvents) {
  if (previous) for (const event of events) previous.removeEventListener(event, listener);
  if (next) for (const event of events) next.addEventListener(event, listener);
  return next;
}

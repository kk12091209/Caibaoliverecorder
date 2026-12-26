// Only the video tags needed to decode one short AVC seek. Never expose the
// original file, FLV metadata, audio, recorder credentials or other sources.
import { tags } from './storage-files.js';
import { seekBase, sourceStream } from './source-stream.js';
import { sourcePlaybackEnd } from '../shared/recording-seams.js';

const maxBytes = 4 * 1024 * 1024;
const maxFrames = 150;

export async function scrubAvcSample(media, source, start, signal, normalGeometry) {
  const base = seekBase(media.store, source.id, start);
  if (base == null || base > start || start - base > 3 || source.seamToNext) return null;
  const end = sourcePlaybackEnd(source);
  const until = Math.min(end, start + .15);
  // Preserve any custom portrait composition and recorded seam handling in FFmpeg.
  if (media.store.sources(source.session).some(row => row.seamToNext?.next === source.id)) return null;
  if (await media.previewVideoGeometry(source, start, until, signal) !== normalGeometry) return null;
  const parts = [];
  let size = 0, count = 0, reached = false;
  for await (const bytes of sourceStream(media.store, source.id, start, until, { signal })) {
    signal.throwIfAborted();
    if (bytes.length === 13 && bytes.toString('ascii', 0, 3) === 'FLV') continue;
    const {items, consumed} = tags(bytes, Infinity, false);
    if (consumed !== bytes.length) return null;
    for (const tag of items) {
      if (tag[0] !== 9) continue;
      if (tag.length <= 20 || (tag[11] & 15) !== 7) return null;
      if (tag[12] === 2) continue;
      if (tag[12] === 0) {
        if (count) return null;
        parts.length = 0;
        size = 0;
      } else {
        if (tag[12] !== 1 || !parts.length || (!count && tag[11] >> 4 !== 1)) return null;
        if (++count > maxFrames) return null;
        const ms = tag[7] * 0x1000000 + tag.readUIntBE(4, 3) + tag.readIntBE(13, 3);
        if (base + ms / 1000 >= end) return null;
        if (ms >= (start - base) * 1000 - .1) reached = true;
      }
      size += tag.length;
      if (size > maxBytes) return null;
      parts.push(tag);
    }
  }
  if (!reached) return null;
  return { bytes: Buffer.concat(parts, size), base, start };
}

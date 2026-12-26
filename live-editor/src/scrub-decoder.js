// Use WebView2's decoder for short H.264 seeks, without starting an FFmpeg
// process per pointer move. Safari and non-AVC material retain JPEG previews.
export function supportsScrubAvc() {
  return typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function'
    && !window.webkit?.messageHandlers?.caibo;
}

// The server returns complete, bounded FLV video tags, starting with avcC.
// Composition time is a signed 24-bit offset (decode order can differ from PTS).
export function* avcPackets(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < bytes.length;) {
    if (i + 20 > bytes.length || bytes[i] !== 9 || (bytes[i + 11] & 15) !== 7)
      throw new Error('Invalid preview tag');
    const end = i + 11 + (view.getUint32(i) & 0xffffff);
    if (end <= i + 16 || end + 4 > bytes.length || view.getUint32(end) !== end - i)
      throw new Error('Incomplete preview tag');
    const dts = (view.getUint32(i + 3) & 0xffffff) + bytes[i + 7] * 0x1000000;
    const pts = dts + (view.getInt32(i + 12) << 8 >> 8);
    const data = bytes.subarray(i + 16, end);
    if (i === 0) {
      if (bytes[i + 12] !== 0 || data.length < 7 || data[0] !== 1) throw new Error('Missing AVC configuration');
      const codec = 'avc1.' + [...data.subarray(1, 4)].map(n => n.toString(16).padStart(2, '0')).join('');
      yield { codec, description: data, optimizeForLatency: true };
    } else {
      if (bytes[i + 12] !== 1) throw new Error('Unexpected AVC packet');
      yield { type: bytes[i + 11] >> 4 === 1 ? 'key' : 'delta', timestamp: pts * 1000, data };
    }
    i = end + 4;
  }
}

export function createScrubDecoder() {
  let decoder, config, selected, target;
  function drop() {
    selected?.close();
    selected = null;
  }
  function close() {
    drop();
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = config = null;
  }
  function output(frame) {
    if (frame.timestamp < target || (selected && selected.timestamp <= frame.timestamp)) frame.close();
    else { drop(); selected = frame; }
  }
  async function decode(bytes, base, start, signal) {
    signal.throwIfAborted();
    const packets = avcPackets(bytes);
    const next = packets.next().value;
    if (!config || config.description.length !== next.description.length ||
        config.description.some((v,i) => v !== next.description[i])) {
      close();
      decoder = new VideoDecoder({output, error: () => {}});
      decoder.configure(next);
      // Do not retain the full compressed segment between seeks.
      config = { description: next.description.slice() };
    }
    target = Math.round((start - base) * 1e6) - 100;
    signal.addEventListener('abort', close, {once:true});
    try {
      for (const packet of packets) decoder.decode(new EncodedVideoChunk(packet));
      await decoder.flush();
      signal.throwIfAborted();
      if (!selected) throw new Error('No preview picture');
      const frame = selected;
      selected = null;
      return { frame, time: base + frame.timestamp / 1e6 };
    } catch (e) {
      close();
      throw e;
    } finally {
      signal.removeEventListener('abort', close);
    }
  }
  return { decode, close };
}

import { createHash } from 'node:crypto';

export function frame(action, content) {
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(JSON.stringify(content));
  const packet = Buffer.alloc(16 + payload.length);
  packet.writeUInt32BE(packet.length);
  packet.writeUInt16BE(16, 4);
  packet.writeUInt16BE(1, 6);
  packet.writeUInt32BE(action, 8);
  packet.writeUInt32BE(1, 12);
  payload.copy(packet, 16);
  const header = Buffer.from(packet.length < 126 ? [130, packet.length] : [130, 126, packet.length >> 8, packet.length & 255]);
  return Buffer.concat([header, packet]);
}

// Only the short masked join/heartbeat packets of our own fixture client are accepted.
export function upgrade(req, socket, joined) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  let pending = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      const short = pending[1] & 127;
      if (short === 127 || !(pending[1] & 128)) return socket.destroy();
      const offset = short === 126 ? 4 : 2;
      if (pending.length < offset) return;
      const length = short === 126 ? pending.readUInt16BE(2) : short;
      if (pending.length < offset + 4 + length) return;
      const opcode = pending[0] & 15;
      if (opcode === 8) return socket.destroy();
      const payload = pending.subarray(offset + 4, offset + 4 + length);
      for (let i = 0; i < payload.length; i++) payload[i] ^= pending[offset + i % 4];
      pending = pending.subarray(offset + 4 + length);
      if (opcode !== 2 || payload.length < 16) continue;
      const action = payload.readUInt32BE(8);
      if (action === 7) {
        socket.write(frame(8, { code: 0 }));
        joined(socket);
      } else if (action === 2) socket.write(frame(3, Buffer.alloc(4)));
    }
  });
}

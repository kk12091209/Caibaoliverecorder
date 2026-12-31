// Decode just the fields this application uses. Large user profiles, gifts,
// images and unrelated message bodies remain byte slices, never object trees.
export function* protobufFields(bytes, { maxFields = 100000 } = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 16 * 1024 * 1024) throw new Error('弹幕数据包过大。');
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0, count = 0;
  const integer = () => {
    let value = 0n;
    for (let shift = 0; shift < 70; shift += 7) {
      if (offset >= data.length) throw new Error('弹幕数据包不完整。');
      const byte = data[offset++];
      if (shift === 63 && byte > 1) throw new Error('弹幕整数字段无效。');
      value |= BigInt(byte & 127) << BigInt(shift);
      if (!(byte & 128)) return value;
    }
    throw new Error('弹幕整数字段无效。');
  };
  while (offset < data.length) {
    if (++count > maxFields) throw new Error('弹幕字段过多。');
    const tag = integer(), field = Number(tag >> 3n), wire = Number(tag & 7n);
    if (field < 1 || field > 536870911) throw new Error('弹幕字段无效。');
    if (wire === 0) yield { field, wire, value: integer() };
    else if (wire === 2) {
      const length = integer();
      if (length > BigInt(data.length - offset)) throw new Error('弹幕数据包不完整。');
      const end = offset + Number(length); yield { field, wire, value: data.subarray(offset, end) }; offset = end;
    } else if (wire === 1 || wire === 5) {
      const end = offset + (wire === 1 ? 8 : 4);
      if (end > data.length) throw new Error('弹幕数据包不完整。');
      yield { field, wire, value: data.subarray(offset, end) }; offset = end;
    } else throw new Error('弹幕字段类型无效。');
  }
}

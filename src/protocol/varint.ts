// Protobuf-style varint + zigzag helpers. Ported from bosch-bes3-reader's src/protocol.js —
// same wire format, this project's own confirmed reference implementation.

export function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

export function readVarint(bytes: Uint8Array, offset: number): [number, number] {
  let result = 0;
  let shift = 0;
  let i = offset;
  for (;;) {
    const b = bytes[i];
    i += 1;
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return [result >>> 0, i];
}

export function zigzagDecode(n: number): number {
  return (n >>> 1) ^ -(n & 1);
}

export function zigzagEncode(n: number): number {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

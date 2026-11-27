// DriveUnit addresses this PoC uses — all confirmed present and subscribable in
// bosch-bes3-reader's own address registry (src/address-registry.json), which is the
// authoritative source for this project's whole address catalog.
import { readVarint } from './protocol/varint';

export const ASSIST_MODE_ADDR = 6153; // 0x1809 — current mode (unsigned byte; readable, subscribable, nominally writable)
// RPC-style data points taking a boolean: the mechanism the LED remote's up/down buttons use
// (distinct from ASSIST_MODE's own write, which is DENIED).
export const ASSIST_MODE_UP_ADDR = 6154; // 0x180a
export const ASSIST_MODE_DOWN_ADDR = 6155; // 0x180b
export const ASSIST_MODE_SHORT_NAMES_ADDR = 6156; // 0x180c — read once at startup
export const ASSIST_MODE_COLORS_ADDR = 6158; // 0x180e — read once at startup
export const BIKE_SPEED_ADDR = 6152; // 0x1808 — BikeSpeedWithValidity, subscribed live

// --- shared top-level protobuf field parser (varint / length-delimited only — this protocol
// never uses the other wire types) ---
interface Field {
  wireType: number;
  value: number | Uint8Array;
}
function parseFields(bytes: Uint8Array): Record<number, Field> {
  const fields: Record<number, Field> = {};
  let i = 0;
  while (i < bytes.length) {
    const [tagByte, afterTag] = readVarint(bytes, i);
    i = afterTag;
    const fieldNum = tagByte >>> 3;
    const wireType = tagByte & 0x7;
    if (wireType === 0) {
      const [value, next] = readVarint(bytes, i);
      fields[fieldNum] = { wireType, value };
      i = next;
    } else if (wireType === 2) {
      const [len, next] = readVarint(bytes, i);
      fields[fieldNum] = { wireType, value: bytes.slice(next, next + len) };
      i = next + len;
    } else {
      break;
    }
  }
  return fields;
}

// ASSIST_MODE: bare UByte, wire-encoded the same as every other plain-scalar field in this
// protocol — field 1, varint. proto3 omits the field entirely at its default (0 = off/walk).
export function decodeAssistModeIndex(payload: Uint8Array): number {
  if (!payload || payload.length === 0) return 0;
  const f1 = parseFields(payload)[1];
  return f1 && f1.wireType === 0 ? (f1.value as number) : 0;
}

export interface BikeSpeed {
  kmh: number;
  valid: boolean;
}
// BikeSpeedWithValidity: field1 = value (uint32, ÷100 = km/h), field2 = validity (bool).
export function decodeBikeSpeed(payload: Uint8Array): BikeSpeed {
  if (!payload || payload.length === 0) return { kmh: 0, valid: false };
  const fields = parseFields(payload);
  const value = fields[1] && fields[1].wireType === 0 ? (fields[1].value as number) : 0;
  const valid = fields[2] && fields[2].wireType === 0 ? (fields[2].value as number) !== 0 : false;
  return { kmh: value / 100, valid };
}

// ASSIST_MODE_SHORT_NAMES: repeated string (field 1, length-delimited UTF-8), one entry per mode
// in index order (index 0 = off/walk — confirmed on real hardware to be included, not synthesized).
export function decodeStringList(payload: Uint8Array): string[] {
  const values: string[] = [];
  let i = 0;
  const decoder = new TextDecoder('utf-8');
  while (i < payload.length) {
    const tag = payload[i];
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;
    i += 1;
    if (wireType !== 2) break;
    const [len, next] = readVarint(payload, i);
    i = next;
    if (fieldNum === 1) values.push(decoder.decode(payload.slice(i, i + len)));
    i += len;
  }
  return values;
}

export interface AssistModeColor {
  hex: string;
  a: number;
}
// ASSIST_MODE_COLORS (ArrayOf5Uint32): field 1, packed repeated varint uint32, one per mode in
// the same index order as the short names. Each uint32 packs R<<24|G<<16|B<<8|A — alpha LAST,
// confirmed empirically on real hardware earlier this session (every real mode's alpha decodes
// to 0xff only with this byte order, not the more conventional alpha-first ARGB).
export function decodeAssistModeColors(payload: Uint8Array): AssistModeColor[] {
  const fields = parseFields(payload);
  const f1 = fields[1];
  const bytes = f1 && f1.wireType === 2 ? (f1.value as Uint8Array) : payload;
  const colors: AssistModeColor[] = [];
  let i = 0;
  while (i < bytes.length) {
    const [v, next] = readVarint(bytes, i);
    i = next;
    const r = (v >>> 24) & 0xff;
    const g = (v >>> 16) & 0xff;
    const b = (v >>> 8) & 0xff;
    const a = v & 0xff;
    colors.push({ a, hex: '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('') });
  }
  return colors;
}

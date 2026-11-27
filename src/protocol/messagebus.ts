// The MessageBus application-layer frame: the same shape on both USB and BLE. This is the
// shared, transport-agnostic layer bosch-bes3-reader already implements for USB in src/protocol.js.
// Over BLE there's no outer "0x30 <len>" wrapper (that was USB's own control-transfer framing) —
// the segmentation layer (segmentation.ts) plays that role instead, so what arrives here after
// reassembly IS the raw message-bus frame.
//
// Frame layout:
//   byte[0..1]  source address (16-bit, MSB-flagged)
//   byte[2..3]  destination address (16-bit, MSB-flagged)
//   byte[4]     (type << 4) | (sequence & 0x0F)
//   byte[5]     ResponseMessageStatusCode — present only if destination MSB is clear
//   ...         payload (only for types that carry one)
//
// Our own source address on BLE is NOT the USB code's fixed 0x0e10: the mobile-app
// gateway's own node identity on this transport is 0x4180.
import { encodeVarint } from './varint';

export const HOST_ADDRESS = 0x4180; // mobile-app gateway node address

export const MessageType = {
  READ: 0,
  READ_RESPONSE: 1,
  WRITE: 2,
  WRITE_RESPONSE: 3,
  RPC: 4,
  RPC_RESPONSE: 5,
  SUBSCRIBE: 6,
  SUBSCRIBE_RESPONSE: 7,
  UNSUBSCRIBE: 8,
  UNSUBSCRIBE_RESPONSE: 9,
} as const;
export type MessageTypeValue = (typeof MessageType)[keyof typeof MessageType];

const STATUS_CODES: Record<number, string> = {
  0: 'SUCCESS',
  1: 'OVERLOADED',
  2: 'NO_ROUTE_FOUND',
  3: 'NOT_READY',
  4: 'UNSUPPORTED',
  6: 'DENIED',
  7: 'INVALID_VALUE',
  8: 'MALFORMED',
  9: 'TIMEOUT',
  10: 'TOO_LARGE',
};
export function statusCodeName(byte: number): string {
  return STATUS_CODES[byte] ?? `UNKNOWN_ERROR(${byte})`;
}

export function buildMessageBusFrame(
  addr: number,
  type: MessageTypeValue,
  seq: number,
  payload: number[] = []
): Uint8Array {
  const highByte = (addr >> 8) & 0xff;
  const lowByte = addr & 0xff;
  const marker = 0x80 | highByte; // destination address, MSB set on every outgoing request
  const typeSeq = ((type & 0x0f) << 4) | (seq & 0x0f);
  const srcHigh = (HOST_ADDRESS >> 8) & 0xff;
  const srcLow = HOST_ADDRESS & 0xff;
  return Uint8Array.from([srcHigh, srcLow, marker, lowByte, typeSeq, ...payload]);
}

export function buildReadRequestFrame(addr: number, seq: number): Uint8Array {
  return buildMessageBusFrame(addr, MessageType.READ, seq);
}
export function buildWriteFrame(addr: number, seq: number, payload: number[]): Uint8Array {
  return buildMessageBusFrame(addr, MessageType.WRITE, seq, payload);
}
export function buildSubscribeRequestFrame(addr: number, seq: number): Uint8Array {
  return buildMessageBusFrame(addr, MessageType.SUBSCRIBE, seq);
}
export function buildUnsubscribeRequestFrame(addr: number, seq: number): Uint8Array {
  return buildMessageBusFrame(addr, MessageType.UNSUBSCRIBE, seq);
}
// ASSIST_MODE_UP/ASSIST_MODE_DOWN are callable data points taking a boolean, not plain writable
// ones. A callable data point is invoked as an RPC, not a WRITE, which made it worth testing
// separately from the ASSIST_MODE write that third-party clients are denied.
export function buildRpcRequestFrame(addr: number, seq: number, payload: number[] = []): Uint8Array {
  return buildMessageBusFrame(addr, MessageType.RPC, seq, payload);
}

// Encodes a plain single-field varint value (field 1) — the wire shape for a bare
// UByte/uint-typed data point like DriveUnit.ASSIST_MODE, consistent with every other
// plain-scalar field already confirmed in bosch-bes3-reader's registry.
export function encodeUintArg(value: number): number[] {
  return [0x08, ...encodeVarint(value)];
}
// Same field-1 wire shape, boolean value — the argument shape
// for ASSIST_MODE_UP/ASSIST_MODE_DOWN. Meaning of the boolean itself isn't confirmed (a guess:
// short-press vs. long-press, mirroring the remote's own button semantics) — this PoC tries `true`.
export function encodeBoolArg(value: boolean): number[] {
  return [0x08, value ? 1 : 0];
}

export interface ParsedResponse {
  addrHigh: number;
  addrLow: number;
  type: number;
  seq: number;
  status: number;
  statusName: string;
  ok: boolean;
  payload: Uint8Array;
}

// Parses a reassembled message-bus frame (request OR response shape — both request and
// response types share this layout; only the destination-MSB/status-byte presence differs).
// Returns null if the source address MSB is set — that's a NotifyMessage/push, a different
// shape entirely, handled by parseNotifyMessage below.
export function parseMessageBusFrame(body: Uint8Array): ParsedResponse | null {
  if (!body || body.length < 5) return null;
  const srcHigh = body[0];
  const srcLow = body[1];
  const destHigh = body[2];
  const typeSeq = body[4];

  if (srcHigh & 0x80) return null; // NotifyMessage shape — use parseNotifyMessage instead

  const destMsbSet = !!(destHigh & 0x80);
  const type = (typeSeq >> 4) & 0x0f;
  const seq = typeSeq & 0x0f;

  let statusByte = 0;
  let payloadStart = 5;
  if (!destMsbSet) {
    statusByte = body[5];
    payloadStart = 6;
  }

  return {
    addrHigh: srcHigh & 0x7f,
    addrLow: srcLow,
    type,
    seq,
    status: statusByte,
    statusName: statusCodeName(statusByte),
    ok: statusByte === 0,
    payload: body.slice(payloadStart),
  };
}

export interface ParsedNotify {
  addr: number;
  payload: Uint8Array;
}

// Parses an unsolicited NotifyMessage — the shape a subscription's pushed value arrives as:
// source address MSB set, no destination address/type-seq/status byte at all, just the 2-byte
// source address then the raw payload directly.
export function parseNotifyMessage(body: Uint8Array): ParsedNotify | null {
  if (!body || body.length < 2) return null;
  const srcHigh = body[0];
  const srcLow = body[1];
  if (!(srcHigh & 0x80)) return null;
  return {
    addr: ((srcHigh & 0x7f) << 8) | srcLow,
    payload: body.slice(2),
  };
}

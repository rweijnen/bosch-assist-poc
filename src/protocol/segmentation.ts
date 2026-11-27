// BLE-specific outer framing layer. Every fragment written to or read from the two MCSP characteristics
// is prefixed with this 2-byte header; multiple complete [header][payload] segments can be packed
// back-to-back into one physical BLE write/notification, and the encoder does the same on send.
//
//   byte0: [channel:3 bits][end-of-channel:1 bit][payload-length hi-nibble:4 bits]
//   byte1: payload-length lo-byte
//
// channel is 0-7 (0 = COMMAND, reserved for handshake; 1-7 = application data — this project's
// MessageBus traffic is confirmed to ride channel 1, see messagebus.ts/BikeConnection.ts).
// end-of-channel (0x10 mask on byte0) marks the last fragment of one logical message on that
// channel; length is a 12-bit value (4 bits + 8 bits, max 4095).

export const COMMAND_CHANNEL = 0;
export const APP_CHANNEL = 1; // confirmed: DriveUnitAddresses/MessageBus traffic rides CHANNEL1

export function encodeSegment(channel: number, payload: number[], endOfChannel: boolean): number[] {
  const length = payload.length;
  if (length > 0x0fff) throw new Error(`segment payload too large: ${length} bytes (max 4095)`);
  const byte0 = ((channel & 0x07) << 5) | (endOfChannel ? 0x10 : 0) | ((length >> 8) & 0x0f);
  const byte1 = length & 0xff;
  return [byte0, byte1, ...payload];
}

export interface DecodedSegment {
  channel: number;
  endOfChannel: boolean;
  payload: Uint8Array;
}

// Decodes every complete [header][payload] segment packed into one buffer. If the buffer ends
// mid-segment (a fragment split across two physical BLE writes/notifications — shouldn't happen
// for our small messages, but handled defensively), the leftover bytes are returned so the caller
// can prepend them to the next chunk.
export function decodeSegments(buffer: Uint8Array): { segments: DecodedSegment[]; remainder: Uint8Array } {
  const segments: DecodedSegment[] = [];
  let i = 0;
  while (i + 2 <= buffer.length) {
    const byte0 = buffer[i];
    const byte1 = buffer[i + 1];
    const channel = (byte0 >> 5) & 0x07;
    const endOfChannel = !!(byte0 & 0x10);
    const length = ((byte0 & 0x0f) << 8) | byte1;
    if (i + 2 + length > buffer.length) break; // incomplete fragment, wait for more data
    segments.push({ channel, endOfChannel, payload: buffer.slice(i + 2, i + 2 + length) });
    i += 2 + length;
  }
  return { segments, remainder: buffer.slice(i) };
}

// Reassembles fragments per channel into complete logical messages, calling onMessage once a
// channel's end-of-channel fragment arrives. Feed it raw bytes from every characteristic
// notification (react-native-ble-plx delivers each notification's bytes separately).
export class SegmentationReassembler {
  private pending: Uint8Array = new Uint8Array(0);
  private perChannel = new Map<number, number[]>();

  constructor(private onMessage: (channel: number, payload: Uint8Array) => void) {}

  push(chunk: Uint8Array): void {
    const combined = new Uint8Array(this.pending.length + chunk.length);
    combined.set(this.pending, 0);
    combined.set(chunk, this.pending.length);

    const { segments, remainder } = decodeSegments(combined);
    this.pending = remainder;

    for (const seg of segments) {
      const acc = this.perChannel.get(seg.channel) ?? [];
      acc.push(...seg.payload);
      if (seg.endOfChannel) {
        this.perChannel.delete(seg.channel);
        this.onMessage(seg.channel, Uint8Array.from(acc));
      } else {
        this.perChannel.set(seg.channel, acc);
      }
    }
  }
}

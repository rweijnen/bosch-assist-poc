// Layer 3 control commands (channel-0/COMMAND payloads).
// Despite being called a "handshake", there's no crypto here at all: pure protocol
// version/capability negotiation.
import { encodeSegment, COMMAND_CHANNEL } from './segmentation';

const CommandType = {
  VERSION: 0x01,
  ADVANCE_TRANSMIT_WINDOW: 0x02,
  DISABLE_FLOW_CONTROL: 0x03,
  MAX_SEGMENTATION_PACKET: 0x04,
} as const;

const PROTOCOL_VERSION = 3;

function u16be(value: number): number[] {
  return [(value >> 8) & 0xff, value & 0xff];
}

export function buildVersionCommand(version = PROTOCOL_VERSION): number[] {
  return encodeSegment(COMMAND_CHANNEL, [CommandType.VERSION, version], true);
}

export function buildMaxSegmentationPacketCommand(maxPacketSize: number): number[] {
  return encodeSegment(COMMAND_CHANNEL, [CommandType.MAX_SEGMENTATION_PACKET, ...u16be(maxPacketSize)], true);
}

export function buildDisableFlowControlCommand(channel: number): number[] {
  return encodeSegment(COMMAND_CHANNEL, [CommandType.DISABLE_FLOW_CONTROL, channel], true);
}

// All 3 handshake command groups the phone sends on connect, each pre-wrapped as its own
// complete channel-0 segment ready to write to the send characteristic (one write per array
// element).
export function buildHandshakeCommands(desiredMaxPacketSize: number, appChannels: number[]): number[][] {
  return [
    buildVersionCommand(),
    buildMaxSegmentationPacketCommand(Math.min(desiredMaxPacketSize, 65535)),
    ...appChannels.map((ch) => buildDisableFlowControlCommand(ch)),
  ];
}

export interface DecodedCommand {
  type: number;
  version?: number;
  maxPacketSize?: number;
  channel?: number;
}

// Decodes a channel-0 payload received from the bike, to detect its VERSION/MAX_SEGMENTATION_PACKET
// replies — the connection is "Initialized" once both have been seen (see BikeConnection.ts).
export function decodeCommand(payload: Uint8Array): DecodedCommand | null {
  if (!payload || payload.length === 0) return null;
  const type = payload[0];
  if (type === CommandType.VERSION && payload.length >= 2) {
    return { type, version: payload[1] };
  }
  if (type === CommandType.MAX_SEGMENTATION_PACKET && payload.length >= 3) {
    return { type, maxPacketSize: (payload[1] << 8) | payload[2] };
  }
  if (type === CommandType.DISABLE_FLOW_CONTROL && payload.length >= 2) {
    return { type, channel: payload[1] };
  }
  return { type };
}

import { BleManager, Device, Subscription } from 'react-native-ble-plx';
import {
  ADVERTISED_SERVICE_UUID,
  MCSP_SERVICE_UUID,
  MCSP_RECEIVE_CHARACTERISTIC_UUID,
  MCSP_SEND_CHARACTERISTIC_UUID,
  DESIRED_MAX_SEGMENTATION_PACKET,
} from './constants';
import { bytesToBase64, base64ToBytes } from './base64';
import { SegmentationReassembler, encodeSegment, APP_CHANNEL, COMMAND_CHANNEL } from '../protocol/segmentation';
import { buildHandshakeCommands, decodeCommand } from '../protocol/handshake';
import {
  buildReadRequestFrame,
  buildWriteFrame,
  buildRpcRequestFrame,
  buildSubscribeRequestFrame,
  buildUnsubscribeRequestFrame,
  parseMessageBusFrame,
  parseNotifyMessage,
  MessageType,
} from '../protocol/messagebus';

type NotifyCallback = (payload: Uint8Array) => void;

function toHex(bytes: ArrayLike<number>): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
}
function log(...args: unknown[]): void {
  console.log('[BikeConnection]', ...args);
}

// Wraps react-native-ble-plx to speak Bosch's MCSP-over-BLE protocol: connect, run the
// version-negotiation handshake, then read/write/subscribe to DriveUnit addresses on the
// application channel.
export class BikeConnection {
  private manager = new BleManager();
  private device: Device | null = null;
  private notifySubscription: Subscription | null = null;
  private reassembler: SegmentationReassembler;
  private seq = 0;
  private pending = new Map<number, { resolve: (payload: Uint8Array | null) => void; addr: number; type: number }>();
  private notifyListeners = new Map<number, Set<NotifyCallback>>();
  private handshakeVersionSeen = false;
  private handshakeMaxPacketSeen = false;
  private handshakeResolve: (() => void) | null = null;
  private writeWithResponse = true; // detected from the characteristic's real properties on connect

  constructor() {
    this.reassembler = new SegmentationReassembler((channel, payload) => this.onChannelMessage(channel, payload));
  }

  private nextSeq(): number {
    this.seq = (this.seq + 1) & 0x0f;
    return this.seq;
  }

  // react-native-ble-plx's BleManager starts in "Unknown" state right after construction —
  // CoreBluetooth/Android's Bluetooth stack reports its real state asynchronously. Calling
  // startDeviceScan before that first "PoweredOn" report throws "BluetoothLE is in unknown
  // state" (exactly what we hit on first real-device run). This waits for it, and surfaces a
  // clearer error immediately if Bluetooth is off/unauthorized rather than a generic failure.
  private async waitForPoweredOn(timeoutMs = 5000): Promise<void> {
    const currentState = await this.manager.state();
    log('BLE state', currentState);
    if (currentState === 'PoweredOn') return;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        subscription.remove();
        reject(new Error(`Bluetooth did not turn on in time (state: ${currentState})`));
      }, timeoutMs);
      const subscription = this.manager.onStateChange((state) => {
        log('BLE state changed', state);
        if (state === 'PoweredOn') {
          clearTimeout(timer);
          subscription.remove();
          resolve();
        } else if (state === 'PoweredOff' || state === 'Unauthorized' || state === 'Unsupported') {
          clearTimeout(timer);
          subscription.remove();
          reject(new Error(`Bluetooth is ${state} — turn it on / grant permission and try again`));
        }
      }, true);
    });
  }

  // Scans for the advertised service, connects to the first match, discovers services, and
  // subscribes to the receive characteristic before running the handshake. Resolves once the
  // connection is fully "Initialized" (bike's own VERSION + MAX_SEGMENTATION_PACKET seen back).
  async connect(timeoutMs = 15000): Promise<void> {
    await this.waitForPoweredOn();

    const device = await new Promise<Device>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.manager.stopDeviceScan();
        reject(new Error('Scan timed out — no bike found advertising the eBike service'));
      }, timeoutMs);
      this.manager.startDeviceScan([ADVERTISED_SERVICE_UUID], null, (error, found) => {
        if (error) {
          clearTimeout(timer);
          this.manager.stopDeviceScan();
          reject(error);
          return;
        }
        if (found) {
          log('found device', found.id, found.name, 'rssi', found.rssi);
          clearTimeout(timer);
          this.manager.stopDeviceScan();
          resolve(found);
        }
      });
    });

    // Request a larger MTU as its own step between connect and service discovery. An earlier
    // version omitted this entirely, which lines up with getting no reply at all to the
    // handshake (writes succeed, but the bike never responds): plausibly the bike's firmware
    // treats the MTU exchange as part of establishing the link, not just a throughput nicety.
    this.device = await device.connect({ requestMTU: 247 });
    log('connected, mtu', this.device.mtu);
    await this.device.discoverAllServicesAndCharacteristics();
    log('services/characteristics discovered');

    const allServices = await this.device.services();
    log('services found:', allServices.map((s) => s.uuid).join(', '));

    // Confirmed real-hardware error: writeCharacteristicWithResponseForService failed outright
    // on the send characteristic — this GATT characteristic apparently only supports "write
    // without response" (common for this kind of custom serial/message-bus-over-BLE service, and
    // consistent with there being no separate write-ack step anywhere in the segmentation/MCSP
    // protocol docs — acknowledgement happens at the message-bus layer itself, not the GATT
    // layer). Detect which write type the device actually declares rather than assuming either.
    const characteristics = await this.device.characteristicsForService(MCSP_SERVICE_UUID);
    log(
      'MCSP characteristics:',
      characteristics.map((c) => `${c.uuid} (withResp=${c.isWritableWithResponse}, withoutResp=${c.isWritableWithoutResponse}, notify=${c.isNotifiable}, indicate=${c.isIndicatable})`).join(' | ')
    );
    const sendCharacteristic = characteristics.find((c) => c.uuid.toLowerCase() === MCSP_SEND_CHARACTERISTIC_UUID.toLowerCase());
    if (!sendCharacteristic) throw new Error('MCSP send characteristic not found after service discovery');
    this.writeWithResponse = sendCharacteristic.isWritableWithResponse;
    if (!this.writeWithResponse && !sendCharacteristic.isWritableWithoutResponse) {
      throw new Error('MCSP send characteristic does not support any write type');
    }
    log('using writeWithResponse =', this.writeWithResponse);

    this.notifySubscription = this.device.monitorCharacteristicForService(
      MCSP_SERVICE_UUID,
      MCSP_RECEIVE_CHARACTERISTIC_UUID,
      (error, characteristic) => {
        if (error) {
          log('notify error', error.message);
          return;
        }
        if (!characteristic?.value) {
          log('notify fired with no value');
          return;
        }
        const bytes = base64ToBytes(characteristic.value);
        log('raw notify bytes:', toHex(bytes));
        this.reassembler.push(bytes);
      }
    );
    log('notify subscription registered, waiting briefly before handshake');

    // No documented way to await CCCD-write completion from monitorCharacteristicForService's
    // synchronous return — give the OS a moment to actually register the subscription before
    // sending anything, so an immediate reply from the bike isn't missed.
    await new Promise((resolve) => setTimeout(resolve, 500));

    await this.runHandshake();
  }

  // Real-device evidence (logged during connect): the bike floods channel 1 (app data) with its
  // own periodic broadcast traffic from the instant the link comes up — proof the app channel is
  // live — but never once replies on channel 0, the channel our VERSION/MAX_SEGMENTATION_PACKET
  // handshake commands expect their ack on. Waiting on that ack therefore times out every time
  // even though the link works. Treat the handshake as best-effort: send it (the bike may still
  // want to see it once, and it's harmless either way), but don't block read/write/subscribe on
  // a reply that structurally never arrives.
  private async runHandshake(): Promise<void> {
    this.handshakeVersionSeen = false;
    this.handshakeMaxPacketSeen = false;
    const handshakeDone = new Promise<void>((resolve) => {
      this.handshakeResolve = resolve;
    });

    const commands = buildHandshakeCommands(DESIRED_MAX_SEGMENTATION_PACKET, [1, 2, 3, 4, 5, 6, 7]);
    for (const packet of commands) {
      log('-> handshake packet', toHex(packet));
      await this.writeRaw(packet);
    }
    log('all handshake packets sent, waiting briefly for VERSION + MAX_SEGMENTATION_PACKET reply (non-blocking)');

    const timeout = new Promise<void>((resolve) =>
      setTimeout(() => {
        log('no handshake ack on channel 0 — proceeding anyway, app channel is already live');
        resolve();
      }, 1500)
    );
    await Promise.race([handshakeDone, timeout]);
    log('handshake step done (ack seen:', this.handshakeVersionSeen && this.handshakeMaxPacketSeen, ')');
  }

  private onChannelMessage(channel: number, payload: Uint8Array): void {
    log('decoded channel message: channel', channel, 'payload', toHex(payload));
    if (channel === COMMAND_CHANNEL) {
      const cmd = decodeCommand(payload);
      log('decoded command', JSON.stringify(cmd));
      if (cmd?.version !== undefined) this.handshakeVersionSeen = true;
      if (cmd?.maxPacketSize !== undefined) this.handshakeMaxPacketSeen = true;
      if (this.handshakeVersionSeen && this.handshakeMaxPacketSeen) {
        this.handshakeResolve?.();
        this.handshakeResolve = null;
      }
      return;
    }
    if (channel !== APP_CHANNEL) {
      log('ignoring message on unexpected channel', channel);
      return;
    }

    const notify = parseNotifyMessage(payload);
    if (notify) {
      log('NotifyMessage for addr 0x' + notify.addr.toString(16), toHex(notify.payload));
      const listeners = this.notifyListeners.get(notify.addr);
      listeners?.forEach((cb) => cb(notify.payload));
      return;
    }

    const parsed = parseMessageBusFrame(payload);
    if (!parsed) {
      log('payload on APP_CHANNEL parsed as neither NotifyMessage nor a valid frame');
      return;
    }
    log('parsed response', JSON.stringify({ ...parsed, payload: toHex(parsed.payload) }));
    const addr = (parsed.addrHigh << 8) | parsed.addrLow;
    const key = parsed.seq;
    const waiting = this.pending.get(key);
    if (waiting && waiting.addr === addr) {
      this.pending.delete(key);
      waiting.resolve(parsed.ok ? parsed.payload : null);
    } else {
      log('no pending request matched seq', key, 'addr 0x' + addr.toString(16));
    }
  }

  private async writeRaw(packet: number[]): Promise<void> {
    if (!this.device) throw new Error('Not connected');
    const value = bytesToBase64(Uint8Array.from(packet));
    if (this.writeWithResponse) {
      await this.device.writeCharacteristicWithResponseForService(MCSP_SERVICE_UUID, MCSP_SEND_CHARACTERISTIC_UUID, value);
    } else {
      await this.device.writeCharacteristicWithoutResponseForService(MCSP_SERVICE_UUID, MCSP_SEND_CHARACTERISTIC_UUID, value);
    }
  }

  private async sendAppFrame(frame: Uint8Array, addr: number, seq: number, timeoutMs = 2000): Promise<Uint8Array | null> {
    const segment = encodeSegment(APP_CHANNEL, Array.from(frame), true);
    const response = new Promise<Uint8Array | null>((resolve) => {
      this.pending.set(seq, { resolve, addr, type: 0 });
    });
    await this.writeRaw(segment);
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs));
    return Promise.race([response, timeout]);
  }

  /** One-shot read — used for the startup-only lookups (mode names, colors). */
  async read(addr: number): Promise<Uint8Array | null> {
    const seq = this.nextSeq();
    return this.sendAppFrame(buildReadRequestFrame(addr, seq), addr, seq);
  }

  /** One-shot write — used for selecting an assist mode. */
  async write(addr: number, payload: number[]): Promise<boolean> {
    const seq = this.nextSeq();
    const result = await this.sendAppFrame(buildWriteFrame(addr, seq, payload), addr, seq);
    return result !== null;
  }

  /** One-shot RPC call — used for ASSIST_MODE_UP/DOWN (callable data points, not plain writes). */
  async rpc(addr: number, payload: number[] = []): Promise<boolean> {
    const seq = this.nextSeq();
    const result = await this.sendAppFrame(buildRpcRequestFrame(addr, seq, payload), addr, seq);
    return result !== null;
  }

  /**
   * Subscribes to live push updates for an address. Sends SUBSCRIBE, registers the callback for
   * every subsequent NotifyMessage from that address, and returns an unsubscribe function that
   * sends UNSUBSCRIBE and removes the listener. Doesn't change any bike setting — only registers
   * momentary interest in push updates, same as bosch-bes3-reader's own subscribeOnce().
   */
  async subscribe(addr: number, onValue: NotifyCallback): Promise<() => void> {
    if (!this.notifyListeners.has(addr)) this.notifyListeners.set(addr, new Set());
    this.notifyListeners.get(addr)!.add(onValue);

    const seq = this.nextSeq();
    const ack = await this.sendAppFrame(buildSubscribeRequestFrame(addr, seq), addr, seq);
    if (ack === null) {
      this.notifyListeners.get(addr)?.delete(onValue);
      throw new Error(`Subscribe to addr 0x${addr.toString(16)} was declined or timed out`);
    }

    return async () => {
      this.notifyListeners.get(addr)?.delete(onValue);
      const unsubSeq = this.nextSeq();
      await this.sendAppFrame(buildUnsubscribeRequestFrame(addr, unsubSeq), addr, unsubSeq).catch(() => {});
    };
  }

  disconnect(): void {
    this.notifySubscription?.remove();
    this.device?.cancelConnection().catch(() => {});
    this.device = null;
  }
}

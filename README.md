# bosch-assist-poc

Proof-of-concept React Native (Expo) app: connects to a Bosch Smart System eBike over BLE,
shows live speed and the active assist mode, and lets you tap a mode to try switching to it.

Built as a companion experiment to
[bosch-bes3-reader](https://github.com/rweijnen/bosch-bes3-reader). It reuses the same address
catalog and MessageBus frame shape that project uses over USB, adapted for BLE's own framing.

This is an independent hobby project. It is not affiliated with, endorsed by or supported by
Bosch. Use it at your own risk.

**AI assistance disclosure**: this project uses AI assistance, with human
verification as much as possible. This has helped accelerate both the
research and the coding.

## What's implemented

- `src/protocol/varint.ts`: protobuf-style varint/zigzag helpers.
- `src/protocol/messagebus.ts`: the MessageBus application frame (source/destination address,
  type + sequence, status, payload). Same shape as over USB, but with this transport's own host
  address (`0x4180`) instead of the USB code's `0x0e10`.
- `src/protocol/segmentation.ts`: BLE's outer fragmentation layer (2-byte channel + length
  header per fragment, reassembly per channel).
- `src/protocol/handshake.ts`: the channel-0 version-negotiation commands sent on connect (no
  crypto involved).
- `src/ble/BikeConnection.ts`: wraps `react-native-ble-plx`: scan/connect, run the handshake,
  then read/write/RPC/subscribe on the application channel (channel 1).
- `src/addresses.ts`: the drive-unit addresses used: `ASSIST_MODE` (6153 / `0x1809`),
  `ASSIST_MODE_UP` / `ASSIST_MODE_DOWN` (6154 / 6155), `ASSIST_MODE_SHORT_NAMES` (6156),
  `ASSIST_MODE_COLORS` (6158), `BIKE_SPEED` (6152).
- `App.tsx`: the one screen: big speed readout, a row of mode pills in the bike's own per-mode
  colors (tap to select), and two test buttons for the mode up/down RPCs.

## Findings on real hardware

**Works:**

- No pairing or bonding is needed to connect.
- Read and subscribe both work: live speed and live assist-mode updates (including mode changes
  made on the physical remote) arrive correctly and in real time.

**Does not work:**

- Writing `ASSIST_MODE` is explicitly `DENIED` (status 6) by the bike. The reply is a real,
  well-formed write response addressed back to `0x1809`, not a timeout and not `MALFORMED`: the
  bike parses the request and refuses it. Read/subscribe access is open to any BLE client;
  control writes are not.
- The `ASSIST_MODE_UP` / `ASSIST_MODE_DOWN` RPCs (the mechanism the LED remote uses) are also
  `DENIED`, consistently across repeated attempts on both addresses. So the gate is not specific
  to the WRITE message type or to `ASSIST_MODE` itself.
- The same three operations were tested over USB with `bosch-bes3-reader` against the same bike
  and were `DENIED` there too, so the gate is not specific to BLE.

**Quirks:**

- The bike never replies to the handshake on the command channel (channel 0), even though the
  application channel is live from the moment the link comes up. `BikeConnection.connect()`
  therefore treats the handshake as best-effort: it sends it, waits briefly, and proceeds.
- The connection requests a larger MTU (247) as an explicit step at connect time. Whether the
  bike strictly requires this was not isolated.

**Still open:**

- What grants control authorization. This is the one open question between this PoC and its
  original goal of restoring the last assist mode.
- The bike's actual negotiated maximum segmentation packet size (not needed for these small
  messages, but relevant if you extend this).

## Running it

```bash
npm install
npx expo start
```

This needs a native dev-client build, not plain Expo Go, because `react-native-ble-plx` is a
native module. `eas.json` has the build profiles for EAS Build if you don't have Xcode locally;
run `eas init` first to link the project to your own Expo account, and set your own
`bundleIdentifier` in `app.json`.

## License

[MIT](LICENSE)

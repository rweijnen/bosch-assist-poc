import { useEffect, useRef, useState } from 'react';
import { SafeAreaView, StatusBar, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { BikeConnection } from './src/ble/BikeConnection';
import {
  ASSIST_MODE_ADDR,
  ASSIST_MODE_UP_ADDR,
  ASSIST_MODE_DOWN_ADDR,
  ASSIST_MODE_SHORT_NAMES_ADDR,
  ASSIST_MODE_COLORS_ADDR,
  BIKE_SPEED_ADDR,
  decodeAssistModeIndex,
  decodeBikeSpeed,
  decodeStringList,
  decodeAssistModeColors,
} from './src/addresses';
import { encodeUintArg, encodeBoolArg } from './src/protocol/messagebus';

type Status = 'idle' | 'connecting' | 'ready' | 'error';

// Fallback palette (same as bosch-bes3-reader's) for modes we haven't read real colors for yet —
// only ever shown briefly during startup, before ASSIST_MODE_COLORS comes back.
const FALLBACK_COLORS = ['#8a8f98', '#4caf50', '#2196f3', '#ff9800', '#e53935', '#9c27b0'];

export default function App() {
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);
  const [modeNames, setModeNames] = useState<string[]>([]);
  const [modeColors, setModeColors] = useState<string[]>([]);
  const [activeMode, setActiveMode] = useState(0);
  const [speedKmh, setSpeedKmh] = useState(0);
  const [pendingMode, setPendingMode] = useState<number | null>(null); // optimistic tap feedback
  const [rpcBusy, setRpcBusy] = useState(false);
  const bikeRef = useRef<BikeConnection | null>(null);

  useEffect(() => {
    let cancelled = false;
    const bike = new BikeConnection();
    bikeRef.current = bike;

    (async () => {
      try {
        setStatus('connecting');
        await bike.connect();
        if (cancelled) return;

        // Read the mode catalog once at startup — same index order as ASSIST_MODE itself.
        const namesPayload = await bike.read(ASSIST_MODE_SHORT_NAMES_ADDR);
        const colorsPayload = await bike.read(ASSIST_MODE_COLORS_ADDR);
        if (namesPayload) setModeNames(decodeStringList(namesPayload));
        if (colorsPayload) setModeColors(decodeAssistModeColors(colorsPayload).map((c) => c.hex));

        await bike.subscribe(ASSIST_MODE_ADDR, (payload) => {
          if (!cancelled) setActiveMode(decodeAssistModeIndex(payload));
        });
        await bike.subscribe(BIKE_SPEED_ADDR, (payload) => {
          const { kmh, valid } = decodeBikeSpeed(payload);
          if (!cancelled && valid) setSpeedKmh(kmh);
        });

        if (!cancelled) setStatus('ready');
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setStatus('error');
        }
      }
    })();

    return () => {
      cancelled = true;
      bike.disconnect();
    };
  }, []);

  async function selectMode(index: number) {
    if (!bikeRef.current) return;
    setPendingMode(index);
    try {
      // ASSIST_MODE is nominally a writable unsigned-byte data point, but whether this bike applies
      // a live mode change from a third-party client, vs. silently no-op'ing like the start-mode
      // "try all values" experiment showed for a different address, is exactly the open question
      // this PoC exists to answer.
      const ok = await bikeRef.current.write(ASSIST_MODE_ADDR, encodeUintArg(index));
      if (!ok) setError(`Write to mode ${index} was declined`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingMode(null);
    }
  }

  // ASSIST_MODE_UP/DOWN are the LED remote's own mechanism (an RPC, not a plain
  // write) - distinct from the direct ASSIST_MODE write above, which the bike DENIED outright.
  // Testing whether an RPC-style "press" is treated differently from a raw state overwrite.
  async function triggerAssistMode(direction: 'up' | 'down') {
    if (!bikeRef.current) return;
    setRpcBusy(true);
    try {
      const addr = direction === 'up' ? ASSIST_MODE_UP_ADDR : ASSIST_MODE_DOWN_ADDR;
      const ok = await bikeRef.current.rpc(addr, encodeBoolArg(true));
      setError(ok ? `assistMode${direction === 'up' ? 'Up' : 'Down'} RPC acked` : `assistMode${direction === 'up' ? 'Up' : 'Down'} RPC was declined`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRpcBusy(false);
    }
  }

  const activeColor = modeColors[activeMode] ?? FALLBACK_COLORS[activeMode % FALLBACK_COLORS.length];

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" />

      {status !== 'ready' && (
        <View style={styles.statusOverlay}>
          <Text style={styles.statusText}>
            {status === 'connecting' && 'Connecting to bike…'}
            {status === 'error' && `Connection failed: ${error}`}
            {status === 'idle' && 'Starting…'}
          </Text>
        </View>
      )}

      <View style={styles.speedBlock}>
        <Text style={styles.speedValue}>{speedKmh.toFixed(1)}</Text>
        <Text style={styles.speedUnit}>km/h</Text>
      </View>

      <View style={styles.modeRow}>
        {modeNames.map((name, index) => {
          const isActive = index === activeMode;
          const color = modeColors[index] ?? FALLBACK_COLORS[index % FALLBACK_COLORS.length];
          return (
            <TouchableOpacity
              key={`${name}-${index}`}
              style={[
                styles.modePill,
                { borderColor: color },
                isActive && { backgroundColor: color },
                pendingMode === index && styles.modePillPending,
              ]}
              onPress={() => selectMode(index)}
              disabled={pendingMode !== null}
            >
              <Text style={[styles.modePillText, isActive && styles.modePillTextActive]}>{name}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <View style={styles.rpcRow}>
        <TouchableOpacity
          style={styles.rpcButton}
          onPress={() => triggerAssistMode('down')}
          disabled={rpcBusy}
        >
          <Text style={styles.rpcButtonText}>▼ Mode Down (RPC)</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.rpcButton}
          onPress={() => triggerAssistMode('up')}
          disabled={rpcBusy}
        >
          <Text style={styles.rpcButtonText}>▲ Mode Up (RPC)</Text>
        </TouchableOpacity>
      </View>

      {error && status === 'ready' && <Text style={styles.errorBanner}>{error}</Text>}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0b0e11',    justifyContent: 'space-between',
    paddingVertical: 32,
  },
  statusOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(11,14,17,0.92)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 10,
    paddingHorizontal: 32,
  },
  statusText: {
    color: '#fff',
    fontSize: 16,
    textAlign: 'center',
  },
  speedBlock: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  speedValue: {
    color: '#fff',
    fontSize: 96,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  speedUnit: {
    color: '#8a94a3',
    fontSize: 20,
    marginTop: -8,
  },
  modeRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    flexWrap: 'wrap',
    gap: 10,
    paddingHorizontal: 16,
  },
  modePill: {
    borderWidth: 2,
    borderRadius: 999,
    paddingVertical: 10,
    paddingHorizontal: 18,
  },
  modePillPending: {
    opacity: 0.5,
  },
  modePillText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
  modePillTextActive: {
    color: '#0b0e11',
  },
  rpcRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 16,
    marginTop: 16,
  },
  rpcButton: {
    borderWidth: 2,
    borderColor: '#4a5568',
    borderRadius: 999,
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  rpcButtonText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
  },
  errorBanner: {
    color: '#ff6b6b',
    textAlign: 'center',
    paddingHorizontal: 16,
    paddingTop: 8,
  },
});

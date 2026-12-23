import React from 'react';
import { StyleSheet, View } from 'react-native';

import { colors } from '@/theme';

interface WaveformProps {
  seed: string;
  progress?: number;
  bars?: number;
  height?: number;
  activeColor?: string;
  inactiveColor?: string;
}

function seedValue(seed: string, index: number): number {
  let hash = 2166136261;
  const input = `${seed}:${index}`;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 1000) / 1000;
}

/**
 * Deterministic, non-interactive waveform. It is a visual anchor for position
 * and rhythm, not a real audio analysis.
 */
export function Waveform({
  seed,
  progress = 0,
  bars = 52,
  height = 56,
  activeColor = colors.lime,
  inactiveColor = colors.borderStrong,
}: WaveformProps) {
  const clamped = Math.max(0, Math.min(1, progress));
  const activeBars = Math.floor(clamped * bars);

  return (
    <View style={[styles.row, { height }]} pointerEvents="none">
      {Array.from({ length: bars }, (_, index) => {
        const base = seedValue(seed, index);
        const envelope = 0.42 + 0.58 * Math.sin((index / (bars - 1)) * Math.PI);
        const barHeight = Math.max(4, height * (0.18 + base * 0.82) * envelope);
        const active = index <= activeBars;
        return (
          <View
            key={index}
            style={[
              styles.bar,
              {
                height: barHeight,
                backgroundColor: active ? activeColor : inactiveColor,
                opacity: active ? 1 : 0.75,
              },
            ]}
          />
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
  },
  bar: {
    flex: 1,
    maxWidth: 4,
    minWidth: 2,
    borderRadius: 3,
    marginHorizontal: 1.2,
  },
});

import React from 'react';
import { StyleSheet, View, type ViewStyle } from 'react-native';

import { colors, radius } from '@/theme';

interface BrandMarkProps {
  size?: number;
  tone?: 'lime' | 'ink' | 'light';
  bare?: boolean;
  style?: ViewStyle;
}

const BAR_HEIGHTS = [0.34, 0.62, 0.9, 0.52, 0.76, 0.4];

/** Five-bar waveform inside a squircle. The whole visual identity in one mark. */
export function BrandMark({ size = 40, tone = 'lime', bare = false, style }: BrandMarkProps) {
  const fg = tone === 'ink' ? colors.ink : tone === 'light' ? colors.text : colors.lime;
  const bg = tone === 'ink' ? colors.lime : colors.surface;
  const barWidth = Math.max(2, size * 0.085);
  const gap = Math.max(1.5, size * 0.055);

  return (
    <View
      style={[
        styles.wrap,
        {
          width: size,
          height: size,
          borderRadius: bare ? 0 : radius.sm + size * 0.08,
          backgroundColor: bare ? 'transparent' : bg,
        },
        style,
      ]}
    >
      <View style={[styles.bars, { gap }]}>
        {BAR_HEIGHTS.map((height, index) => (
          <View
            key={index}
            style={{
              width: barWidth,
              height: size * 0.52 * height,
              borderRadius: barWidth,
              backgroundColor: fg,
            }}
          />
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  bars: {
    flexDirection: 'row',
    alignItems: 'center',
  },
});

import React from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { Circle } from 'react-native-svg';

import { colors, fonts, radius } from '@/theme';

interface ArtworkProps {
  color: string;
  title: string;
  size: number;
  radiusSize?: number;
  label?: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * Generated cover art: a colored sleeve with a black record peeking out.
 * Every track gets a distinct, deterministic cover without bundling images.
 */
export function Artwork({ color, title, size, radiusSize = 24, label, style }: ArtworkProps) {
  const disc = size * 0.62;
  const cx = size * 0.78;
  const cy = size * 0.24;

  return (
    <View
      style={[
        styles.wrap,
        { width: size, height: size, borderRadius: radiusSize, backgroundColor: color },
        style,
      ]}
    >
      <Svg width={size} height={size} style={StyleSheet.absoluteFill}>
        <Circle cx={cx} cy={cy} r={disc / 2} fill={colors.ink} />
        <Circle cx={cx} cy={cy} r={disc * 0.37} fill="none" stroke="rgba(255,255,255,0.10)" strokeWidth={Math.max(1, size * 0.006)} />
        <Circle cx={cx} cy={cy} r={disc * 0.29} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth={Math.max(1, size * 0.006)} />
        <Circle cx={cx} cy={cy} r={disc * 0.21} fill="none" stroke="rgba(255,255,255,0.07)" strokeWidth={Math.max(1, size * 0.006)} />
        <Circle cx={cx} cy={cy} r={disc * 0.13} fill={color} />
        <Circle cx={cx} cy={cy} r={disc * 0.025} fill={colors.ink} />
      </Svg>
      <View style={[styles.sheen, { width: size * 0.8, height: size * 0.5, borderRadius: size }]} />
      <View style={styles.copy}>
        <Text
          style={[styles.kicker, { fontSize: Math.max(11, size * 0.045) }]}
          numberOfLines={1}
        >
          {label ?? 'JAMSYNC'}
        </Text>
        <Text
          style={[styles.title, { fontSize: Math.max(13, size * 0.13), lineHeight: Math.max(15, size * 0.14) }]}
          numberOfLines={2}
        >
          {title}
        </Text>
      </View>
    </View>
  );
}

/** Smaller version for list rows: a colored tile with the record motif. */
export function ArtworkTile({
  color,
  size = 56,
  radiusSize = radius.sm + 2,
}: {
  color: string;
  size?: number;
  radiusSize?: number;
}) {
  const disc = size * 0.58;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: radiusSize,
        backgroundColor: color,
        overflow: 'hidden',
      }}
    >
      <Svg width={size} height={size}>
        <Circle cx={size * 0.72} cy={size * 0.28} r={disc / 2} fill={colors.ink} />
        <Circle cx={size * 0.72} cy={size * 0.28} r={disc * 0.15} fill={color} />
        <Circle cx={size * 0.72} cy={size * 0.28} r={disc * 0.035} fill={colors.ink} />
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    overflow: 'hidden',
    justifyContent: 'flex-end',
  },
  sheen: {
    position: 'absolute',
    left: '-18%',
    top: '-18%',
    backgroundColor: 'rgba(255,255,255,0.14)',
    transform: [{ rotate: '-18deg' }],
  },
  copy: {
    padding: 16,
    paddingRight: 64,
    gap: 2,
  },
  kicker: {
    fontFamily: fonts.monoMedium,
    color: 'rgba(10,12,5,0.65)',
    letterSpacing: 1.2,
  },
  title: {
    fontFamily: fonts.black,
    color: colors.ink,
    letterSpacing: -0.6,
  },
});

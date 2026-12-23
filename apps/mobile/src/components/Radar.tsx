import React, { useEffect, useState } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';

import { colors } from '@/theme';

/** Pulsing concentric rings used for discovery and the join card. */
export function Radar({
  size = 96,
  color = colors.lime,
  active = true,
}: {
  size?: number;
  color?: string;
  active?: boolean;
}) {
  const [pulse] = useState(() => new Animated.Value(0));
  const [pulseTwo] = useState(() => new Animated.Value(0));

  useEffect(() => {
    if (!active) return;
    const makeLoop = (value: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(value, {
            toValue: 1,
            duration: 2200,
            easing: Easing.out(Easing.quad),
            useNativeDriver: true,
          }),
          Animated.timing(value, {
            toValue: 0,
            duration: 0,
            useNativeDriver: true,
          }),
        ]),
      );
    const first = makeLoop(pulse, 0);
    const second = makeLoop(pulseTwo, 900);
    first.start();
    second.start();
    return () => {
      first.stop();
      second.stop();
    };
  }, [active, pulse, pulseTwo]);

  const ring = (value: Animated.Value, diameter: number) => ({
    transform: [
      {
        scale: value.interpolate({
          inputRange: [0, 1],
          outputRange: [0.35, 1],
        }),
      },
    ],
    opacity: value.interpolate({
      inputRange: [0, 0.15, 1],
      outputRange: [0, 0.55, 0],
    }),
  });

  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <View
        style={[
          styles.ring,
          {
            width: size * 0.58,
            height: size * 0.58,
            borderRadius: size,
            borderColor: `${color}30`,
          },
        ]}
      />
      <Animated.View
        style={[
          styles.ring,
          {
            width: size,
            height: size,
            borderRadius: size,
            borderColor: color,
            borderWidth: 1.5,
          },
          ring(pulse, size),
        ]}
      />
      <Animated.View
        style={[
          styles.ring,
          {
            width: size,
            height: size,
            borderRadius: size,
            borderColor: color,
            borderWidth: 1.5,
          },
          ring(pulseTwo, size),
        ]}
      />
      <View
        style={{
          width: size * 0.2,
          height: size * 0.2,
          borderRadius: size,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  ring: {
    position: 'absolute',
    borderWidth: 1,
  },
});

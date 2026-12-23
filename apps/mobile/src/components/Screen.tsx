import React from 'react';
import {
  KeyboardAvoidingView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { colors } from '@/theme';

interface ScreenProps {
  children: React.ReactNode;
  edges?: ('top' | 'bottom')[];
  glow?: 'lime' | 'coral' | 'blue' | 'none';
  style?: StyleProp<ViewStyle>;
  keyboard?: boolean;
}

/** Shared page chrome: ink background, a soft colored bloom, safe areas. */
export function Screen({
  children,
  edges = ['top', 'bottom'],
  glow = 'lime',
  style,
  keyboard = false,
}: ScreenProps) {
  const insets = useSafeAreaInsets();
  const glowColor =
    glow === 'coral' ? colors.coral : glow === 'blue' ? colors.blue : colors.lime;

  const body = (
    <View
      style={[
        styles.root,
        {
          paddingTop: edges.includes('top') ? insets.top : 0,
          paddingBottom: edges.includes('bottom') ? insets.bottom : 0,
        },
        style,
      ]}
    >
      {glow !== 'none' ? (
        <LinearGradient
          pointerEvents="none"
          colors={[`${glowColor}22`, `${glowColor}08`, 'transparent']}
          locations={[0, 0.42, 1]}
          start={{ x: 0.85, y: 0 }}
          end={{ x: 0.2, y: 0.72 }}
          style={StyleSheet.absoluteFill}
        />
      ) : null}
      <StatusBar style="light" />
      {children}
    </View>
  );

  if (!keyboard) return body;
  // Android is edge-to-edge, so the window no longer resizes for the keyboard.
  // Padding works on both platforms; "pan" must not be set alongside it.
  return (
    <KeyboardAvoidingView style={styles.flex} behavior="padding">
      {body}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  flex: {
    flex: 1,
    backgroundColor: colors.bg,
  },
});

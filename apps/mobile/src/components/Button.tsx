import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { colors, fonts, radius } from '@/theme';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'light';
type Size = 'sm' | 'md' | 'lg';

interface ButtonProps extends Omit<PressableProps, 'style' | 'children'> {
  label: string;
  variant?: Variant;
  size?: Size;
  icon?: React.ComponentProps<typeof Ionicons>['name'];
  iconRight?: React.ComponentProps<typeof Ionicons>['name'];
  loading?: boolean;
  fullWidth?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function Button({
  label,
  variant = 'primary',
  size = 'md',
  icon,
  iconRight,
  loading = false,
  disabled,
  fullWidth = false,
  style,
  ...rest
}: ButtonProps) {
  const palette = VARIANTS[variant];
  const isDisabled = disabled || loading;
  const iconSize = size === 'sm' ? 16 : size === 'lg' ? 22 : 18;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!isDisabled, busy: loading }}
      disabled={isDisabled}
      style={({ pressed }) => [
        styles.base,
        SIZES[size],
        { backgroundColor: palette.bg, borderColor: palette.border },
        fullWidth && styles.fullWidth,
        pressed && !isDisabled && styles.pressed,
        isDisabled && styles.disabled,
        style,
      ]}
      {...rest}
    >
      {loading ? (
        <ActivityIndicator size="small" color={palette.fg} />
      ) : (
        <>
          {icon ? <Ionicons name={icon} size={iconSize} color={palette.fg} /> : null}
          <Text
            numberOfLines={1}
            style={[
              styles.label,
              { color: palette.fg, fontSize: size === 'sm' ? 13 : size === 'lg' ? 17 : 15 },
            ]}
          >
            {label}
          </Text>
          {iconRight ? <Ionicons name={iconRight} size={iconSize} color={palette.fg} /> : null}
        </>
      )}
    </Pressable>
  );
}

function IconButton({
  name,
  onPress,
  accessibilityLabel,
  tone = 'default',
  size = 44,
  disabled,
}: {
  name: React.ComponentProps<typeof Ionicons>['name'];
  onPress?: () => void;
  accessibilityLabel: string;
  tone?: 'default' | 'danger' | 'lime';
  size?: number;
  disabled?: boolean;
}) {
  const color = tone === 'danger' ? colors.danger : tone === 'lime' ? colors.lime : colors.text;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      disabled={disabled}
      hitSlop={8}
      style={({ pressed }) => [
        styles.iconButton,
        { width: size, height: size, borderRadius: size / 2 },
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Ionicons name={name} size={size * 0.46} color={color} />
    </Pressable>
  );
}

const VARIANTS: Record<Variant, { bg: string; fg: string; border: string }> = {
  primary: { bg: colors.lime, fg: colors.ink, border: colors.lime },
  secondary: { bg: colors.surfaceRaised, fg: colors.text, border: colors.border },
  ghost: { bg: 'transparent', fg: colors.text, border: 'transparent' },
  danger: { bg: colors.dangerSoft, fg: colors.danger, border: '#59252A' },
  light: { bg: colors.text, fg: colors.ink, border: colors.text },
};

const SIZES: Record<Size, ViewStyle> = {
  sm: { minHeight: 40, paddingHorizontal: 14, borderRadius: radius.pill },
  md: { minHeight: 50, paddingHorizontal: 20, borderRadius: radius.pill },
  lg: { minHeight: 58, paddingHorizontal: 24, borderRadius: radius.pill },
};

const styles = StyleSheet.create({
  base: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderWidth: 1,
  },
  fullWidth: {
    alignSelf: 'stretch',
  },
  pressed: {
    opacity: 0.82,
    transform: [{ scale: 0.985 }],
  },
  disabled: {
    opacity: 0.42,
  },
  label: {
    fontFamily: fonts.bold,
    letterSpacing: -0.1,
  },
  iconButton: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceRaised,
    borderWidth: 1,
    borderColor: colors.border,
  },
});

export { IconButton };

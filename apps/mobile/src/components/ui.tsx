import React from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { colors, fonts, radius, space, type } from '@/theme';

export function Card({
  children,
  style,
  tone = 'surface',
  padded = true,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  tone?: 'surface' | 'raised' | 'lime' | 'outline';
  padded?: boolean;
}) {
  return (
    <View
      style={[
        styles.card,
        padded && { padding: space.lg },
        tone === 'surface' && { backgroundColor: colors.surface, borderColor: colors.border },
        tone === 'raised' && { backgroundColor: colors.surfaceRaised, borderColor: colors.border },
        tone === 'outline' && { backgroundColor: 'transparent', borderColor: colors.border },
        tone === 'lime' && { backgroundColor: colors.lime, borderColor: colors.lime },
        style,
      ]}
    >
      {children}
    </View>
  );
}

type PillTone = 'neutral' | 'lime' | 'coral' | 'blue' | 'amber' | 'success' | 'danger';

export function Pill({
  label,
  tone = 'neutral',
  dot = false,
  icon,
  style,
}: {
  label: string;
  tone?: PillTone;
  dot?: boolean;
  icon?: React.ComponentProps<typeof Ionicons>['name'];
  style?: StyleProp<ViewStyle>;
}) {
  const palette = PILL_TONES[tone];
  return (
    <View style={[styles.pill, { backgroundColor: palette.bg, borderColor: palette.border }, style]}>
      {dot ? <View style={[styles.pillDot, { backgroundColor: palette.fg }]} /> : null}
      {icon ? <Ionicons name={icon} size={12} color={palette.fg} /> : null}
      <Text style={[styles.pillText, { color: palette.fg }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

const PILL_TONES: Record<PillTone, { bg: string; fg: string; border: string }> = {
  neutral: { bg: colors.surfaceRaised, fg: colors.textSoft, border: colors.border },
  lime: { bg: 'rgba(214,255,63,0.12)', fg: colors.lime, border: 'rgba(214,255,63,0.28)' },
  coral: { bg: 'rgba(255,107,87,0.12)', fg: colors.coral, border: 'rgba(255,107,87,0.3)' },
  blue: { bg: 'rgba(125,167,255,0.12)', fg: colors.blue, border: 'rgba(125,167,255,0.3)' },
  amber: { bg: 'rgba(255,209,102,0.12)', fg: colors.amber, border: 'rgba(255,209,102,0.3)' },
  success: { bg: colors.successSoft, fg: colors.success, border: 'rgba(142,240,176,0.28)' },
  danger: { bg: colors.dangerSoft, fg: colors.danger, border: 'rgba(255,100,100,0.3)' },
};

export function Avatar({
  name,
  size = 40,
  tone = 'lime',
}: {
  name: string;
  size?: number;
  tone?: 'lime' | 'coral' | 'blue' | 'amber';
}) {
  const initials = name
    .trim()
    .split(/\s+/)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  const bg =
    tone === 'coral' ? colors.coral : tone === 'blue' ? colors.blue : tone === 'amber' ? colors.amber : colors.lime;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: bg,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text style={{ fontFamily: fonts.black, fontSize: Math.max(11, size * 0.36), color: colors.ink }}>
        {initials || '?'}
      </Text>
    </View>
  );
}

export function ProgressBar({
  progress,
  color = colors.lime,
  trackColor = colors.surfaceHi,
  height = 4,
}: {
  progress: number;
  color?: string;
  trackColor?: string;
  height?: number;
}) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
  return (
    <View style={{ height, borderRadius: height, backgroundColor: trackColor, overflow: 'hidden' }}>
      <View
        style={{
          width: `${clamped * 100}%`,
          height: '100%',
          borderRadius: height,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

interface FieldProps extends TextInputProps {
  label?: string;
  hint?: string;
  error?: string;
  right?: React.ReactNode;
  containerStyle?: StyleProp<ViewStyle>;
}

export function TextField({
  label,
  hint,
  error,
  right,
  containerStyle,
  style,
  ...rest
}: FieldProps) {
  const [focused, setFocused] = React.useState(false);
  return (
    <View style={containerStyle}>
      {label ? <Text style={styles.fieldLabel}>{label}</Text> : null}
      <View
        style={[
          styles.field,
          focused && { borderColor: colors.lime },
          !!error && { borderColor: colors.danger },
        ]}
      >
        <TextInput
          placeholderTextColor={colors.faint}
          selectionColor={colors.lime}
          onFocus={(event) => {
            setFocused(true);
            rest.onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            rest.onBlur?.(event);
          }}
          style={[styles.fieldInput, style]}
          {...rest}
        />
        {right}
      </View>
      {error ? (
        <Text style={[styles.fieldHint, { color: colors.danger }]}>{error}</Text>
      ) : hint ? (
        <Text style={styles.fieldHint}>{hint}</Text>
      ) : null}
    </View>
  );
}

export function SectionTitle({
  eyebrow,
  title,
  action,
  style,
}: {
  eyebrow?: string;
  title: string;
  action?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View style={[styles.sectionTitle, style]}>
      <View style={{ flex: 1 }}>
        {eyebrow ? <Text style={styles.eyebrow}>{eyebrow}</Text> : null}
        <Text style={type.h2}>{title}</Text>
      </View>
      {action}
    </View>
  );
}

export function EmptyState({
  icon,
  title,
  body,
  action,
}: {
  icon: React.ComponentProps<typeof Ionicons>['name'];
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <View style={styles.empty}>
      <View style={styles.emptyIcon}>
        <Ionicons name={icon} size={26} color={colors.lime} />
      </View>
      <Text style={[type.h3, { textAlign: 'center' }]}>{title}</Text>
      <Text style={[type.body, { color: colors.muted, textAlign: 'center', maxWidth: 280 }]}>
        {body}
      </Text>
      {action ? <View style={{ marginTop: space.sm }}>{action}</View> : null}
    </View>
  );
}

export function Row({
  icon,
  label,
  value,
  valueColor,
  style,
}: {
  icon?: React.ComponentProps<typeof Ionicons>['name'];
  label: string;
  value: string;
  valueColor?: string;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View style={[styles.row, style]}>
      <View style={styles.rowLeft}>
        {icon ? <Ionicons name={icon} size={16} color={colors.muted} /> : null}
        <Text style={styles.rowLabel}>{label}</Text>
      </View>
      <Text style={[styles.rowValue, valueColor ? { color: valueColor } : null]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

export function LinkText({
  label,
  onPress,
  color = colors.lime,
  style,
}: {
  label: string;
  onPress: () => void;
  color?: string;
  style?: StyleProp<TextStyle>;
}) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} hitSlop={10}>
      <Text style={[{ fontFamily: fonts.bold, fontSize: 14, color }, style]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.lg,
    borderWidth: 1,
  },
  pill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  pillDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  pillText: {
    fontFamily: fonts.bold,
    fontSize: 11,
    letterSpacing: 0.4,
  },
  fieldLabel: {
    fontFamily: fonts.bold,
    fontSize: 12,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    color: colors.muted,
    marginBottom: 8,
  },
  field: {
    minHeight: 52,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
  },
  fieldInput: {
    flex: 1,
    paddingVertical: 13,
    fontFamily: fonts.medium,
    fontSize: 16,
    color: colors.text,
  },
  fieldHint: {
    marginTop: 6,
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.muted,
  },
  sectionTitle: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: 12,
  },
  eyebrow: {
    ...type.label,
    color: colors.lime,
    marginBottom: 4,
  },
  empty: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingVertical: space.huge,
    paddingHorizontal: space.xxl,
  },
  emptyIcon: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(214,255,63,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(214,255,63,0.24)',
    marginBottom: 4,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingVertical: 10,
  },
  rowLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  rowLabel: {
    fontFamily: fonts.medium,
    fontSize: 14,
    color: colors.muted,
  },
  rowValue: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
    flexShrink: 1,
  },
});

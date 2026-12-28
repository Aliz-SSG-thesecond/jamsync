import React, { useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance,
} from 'react-native';
import Constants from 'expo-constants';
import { useRouter } from 'expo-router';

import { BrandMark } from '@/components/BrandMark';
import { Button } from '@/components/Button';
import { Screen } from '@/components/Screen';
import { TopBar } from '@/components/TopBar';
import { useKeyboardScroll } from '@/components/useKeyboardScroll';
import { Card, Row, TextField } from '@/components/ui';
import { PREFETCH_POLICY_OPTIONS } from '@/lib/manifestSync';
import { useApp } from '@/state/AppProvider';
import { colors, fonts, space, type } from '@/theme';

export default function SettingsScreen() {
  const router = useRouter();
  const {
    displayName,
    setDisplayName,
    tracks,
    recent,
    clearRecent,
    prefetchPolicy,
    setPrefetchPolicy,
  } = useApp();
  const [draftName, setDraftName] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const name = draftName ?? displayName;
  const { scrollRef, onScroll } = useKeyboardScroll<ScrollViewInstance>();

  const save = async () => {
    await setDisplayName(name.trim() || 'Music lover');
    setDraftName(null);
    setSaved(true);
    setTimeout(() => setSaved(false), 1600);
  };

  return (
    <Screen glow="lime" keyboard>
      <TopBar title="Settings" onBack={() => router.back()} />
      <ScrollView
        ref={scrollRef}
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.brandRow}>
          <BrandMark size={52} />
          <View>
            <Text style={type.h2}>JamSync</Text>
            <Text style={styles.version}>Version {Constants.expoConfig?.version ?? '0.1.0'}</Text>
          </View>
        </View>

        <View style={{ gap: space.sm }}>
          <Text style={type.label}>What friends see</Text>
          <TextField
            value={name}
            onChangeText={(value) => {
              setDraftName(value);
              setSaved(false);
            }}
            placeholder="Your display name"
            maxLength={40}
            autoCapitalize="words"
            returnKeyType="done"
            onSubmitEditing={() => void save()}
            hint="Only shown to people in your listening session. Stored on this phone."
          />
          <Button
            label={saved ? 'Saved' : 'Save name'}
            icon={saved ? 'checkmark' : undefined}
            variant={saved ? 'secondary' : 'primary'}
            onPress={() => void save()}
            disabled={!name.trim() || name.trim() === displayName}
            fullWidth
          />
        </View>

        <View style={{ gap: space.sm }}>
          <Text style={type.label}>Queue downloads</Text>
          <Card tone="surface" padded={false} style={{ overflow: 'hidden' }}>
            {PREFETCH_POLICY_OPTIONS.map((option, index) => {
              const selected = prefetchPolicy === option.value;
              return (
                <Pressable
                  key={option.value}
                  onPress={() => void setPrefetchPolicy(option.value)}
                  style={[
                    styles.policyRow,
                    index > 0 && { borderTopWidth: 1, borderTopColor: colors.border },
                  ]}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${option.label}: ${option.description}`}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={styles.policyLabel}>{option.label}</Text>
                    <Text style={styles.policyHint}>{option.description}</Text>
                  </View>
                  <View style={[styles.radio, selected && styles.radioSelected]}>
                    {selected ? <View style={styles.radioDot} /> : null}
                  </View>
                </Pressable>
              );
            })}
          </Card>
          <Text style={styles.policyNote}>
            Background downloads use at most two connections and pause while the current track is
            loading. Partial downloads resume where they stopped.
          </Text>
        </View>

        <Card tone="surface" style={{ gap: 2 }}>
          <Text style={[type.label, { marginBottom: space.sm }]}>On this phone</Text>
          <Row icon="musical-notes-outline" label="Tracks in library" value={String(tracks.length)} />
          <Row icon="time-outline" label="Rooms joined" value={String(recent.length)} />
          <Row icon="cloud-offline-outline" label="Cloud storage" value="None" valueColor={colors.lime} />
          <Row icon="person-outline" label="Account" value="Not needed" valueColor={colors.lime} />
        </Card>

        {recent.length > 0 ? (
          <Button
            label="Clear join history"
            variant="secondary"
            icon="trash-outline"
            fullWidth
            onPress={() => {
              Alert.alert('Clear join history?', 'This only clears the recent-rooms list on this phone.', [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Clear', style: 'destructive', onPress: () => void clearRecent() },
              ]);
            }}
          />
        ) : null}

        <Card tone="outline" style={{ gap: space.sm }}>
          <Text style={type.h3}>How syncing works</Text>
          <Text style={styles.about}>
            The host is always the authority. Your phone estimates the host&apos;s clock with a few
            quick pings, lines up the local file, and lets both players run on their own clocks.
            Two phone crystals drift only about 1.2 ms per minute, so JamSync checks quietly and
            only steps in when it matters.
          </Text>
          <View style={styles.thresholds}>
            <Threshold label="Under 40 ms" value="Leave it alone" tone={colors.success} />
            <Threshold label="40–250 ms" value="Nudge rate ±3%" tone={colors.amber} />
            <Threshold label="Over 250 ms" value="Jump to the beat" tone={colors.coral} />
          </View>
        </Card>

        <Text style={styles.footnote}>
          JamSync works entirely on your local network. It never uploads music, creates an account,
          or talks to a server on the internet.
        </Text>
      </ScrollView>
    </Screen>
  );
}

function Threshold({ label, value, tone }: { label: string; value: string; tone: string }) {
  return (
    <View style={styles.threshold}>
      <View style={[styles.thresholdDot, { backgroundColor: tone }]} />
      <View style={{ flex: 1 }}>
        <Text style={styles.thresholdLabel}>{label}</Text>
        <Text style={styles.thresholdValue}>{value}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: space.xl,
    paddingTop: space.sm,
    paddingBottom: space.giant,
    gap: space.xxl,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
  },
  version: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.faint,
    marginTop: 2,
  },
  about: {
    ...type.body,
    fontSize: 14,
    lineHeight: 21,
    color: colors.muted,
  },
  thresholds: {
    gap: space.sm,
    marginTop: space.xs,
  },
  threshold: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.bgSoft,
    borderRadius: 12,
    paddingHorizontal: space.md,
    paddingVertical: 9,
  },
  thresholdDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  thresholdLabel: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.faint,
  },
  thresholdValue: {
    fontFamily: fonts.bold,
    fontSize: 13,
    color: colors.text,
  },
  footnote: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.faint,
    textAlign: 'center',
    paddingHorizontal: space.md,
  },
  policyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: 12,
  },
  policyLabel: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  policyHint: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.muted,
    marginTop: 2,
  },
  radio: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioSelected: {
    borderColor: colors.lime,
  },
  radioDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.lime,
  },
  policyNote: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.faint,
    paddingHorizontal: 4,
  },
});

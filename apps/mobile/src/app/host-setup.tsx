import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, type ScrollViewInstance } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';

import { formatTimeLong } from '@jamsync/core';

import { Artwork, ArtworkTile } from '@/components/Artwork';
import { Button } from '@/components/Button';
import { Screen } from '@/components/Screen';
import { TopBar } from '@/components/TopBar';
import { useKeyboardScroll } from '@/components/useKeyboardScroll';
import { Card, EmptyState, Pill, TextField } from '@/components/ui';
import { useApp } from '@/state/AppProvider';
import { colors, fonts, radius, space, type } from '@/theme';

export default function HostSetupScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ trackId?: string }>();
  const { tracks, displayName, setDisplayName } = useApp();

  const initialId = useMemo(() => {
    if (params.trackId && tracks.some((track) => track.id === params.trackId)) {
      return params.trackId;
    }
    return tracks[0]?.id ?? null;
  }, [params.trackId, tracks]);

  const [pickedId, setPickedId] = useState<string | null>(initialId);
  const [name, setName] = useState(displayName);
  const [starting, setStarting] = useState(false);
  const { scrollRef, onScroll } = useKeyboardScroll<ScrollViewInstance>();
  const selectedId = tracks.some((track) => track.id === pickedId)
    ? pickedId
    : (tracks[0]?.id ?? null);

  const selected = tracks.find((track) => track.id === selectedId) ?? null;

  const start = async () => {
    if (!selected || starting) return;
    setStarting(true);
    try {
      const clean = name.trim() || displayName.trim() || 'Host';
      if (clean !== displayName) await setDisplayName(clean);
      router.replace({
        pathname: '/host-session',
        params: { trackId: selected.id },
      } as Href);
    } finally {
      setStarting(false);
    }
  };

  if (tracks.length === 0) {
    return (
      <Screen>
        <TopBar title="Host a session" />
        <View style={{ flex: 1, justifyContent: 'center' }}>
          <EmptyState
            icon="disc-outline"
            title="Add a track first"
            body="A session needs one song on this phone. Import an audio file, then come back and go live."
            action={
              <Button label="Open library" icon="musical-notes-outline" onPress={() => router.replace('/library' as Href)} />
            }
          />
        </View>
      </Screen>
    );
  }

  return (
    <Screen glow="lime" keyboard>
      <TopBar
        title="Host a session"
        right={<Pill label="Host" tone="lime" dot />}
      />
      <ScrollView
        ref={scrollRef}
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {selected ? (
          <View style={styles.hero}>
            <Artwork
              color={selected.artworkColor}
              title={selected.title}
              size={132}
              radiusSize={28}
              label="NOW PLAYING"
            />
            <View style={styles.heroCopy}>
              <Text style={type.label}>You&apos;ll press play</Text>
              <Text style={type.h2} numberOfLines={2}>
                {selected.title}
              </Text>
              <Text style={styles.heroArtist} numberOfLines={1}>
                {selected.artist || 'Unknown artist'}
              </Text>
              <View style={styles.heroMeta}>
                <Pill
                  label={selected.durationMs > 0 ? formatTimeLong(selected.durationMs) : 'Audio file'}
                  tone="neutral"
                  icon="time-outline"
                />
                <Pill label="1.0×" tone="lime" icon="pulse-outline" />
              </View>
            </View>
          </View>
        ) : null}

        <View style={{ gap: space.sm }}>
          <View style={styles.sectionHead}>
            <Text style={type.label}>Pick the first track</Text>
            <Text style={styles.sectionCount}>{tracks.length} in library</Text>
          </View>
          <View style={styles.trackList}>
            {tracks.map((track) => {
              const active = track.id === selectedId;
              return (
                <Pressable
                  key={track.id}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={track.title}
                  onPress={() => setPickedId(track.id)}
                  style={({ pressed }) => [
                    styles.trackRow,
                    active && styles.trackRowActive,
                    pressed && { opacity: 0.8 },
                  ]}
                >
                  <ArtworkTile color={track.artworkColor} size={46} />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.trackTitle, active && { color: colors.text }]} numberOfLines={1}>
                      {track.title}
                    </Text>
                    <Text style={styles.trackArtist} numberOfLines={1}>
                      {track.artist || 'Unknown artist'}
                      {track.durationMs > 0 ? ` · ${formatTimeLong(track.durationMs)}` : ''}
                    </Text>
                  </View>
                  <View style={[styles.radio, active && styles.radioActive]}>
                    {active ? <View style={styles.radioInner} /> : null}
                  </View>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={{ gap: space.sm }}>
          <Text style={type.label}>Your name in the room</Text>
          <TextField
            value={name}
            onChangeText={setName}
            placeholder={displayName || 'Host'}
            maxLength={40}
            autoCapitalize="words"
            returnKeyType="done"
            hint="Shown next to the host badge for everyone who joins."
          />
        </View>

        <Card tone="surface" style={styles.tip}>
          <View style={styles.tipIcon}>
            <Ionicons name="wifi" size={18} color={colors.coral} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.tipTitle}>Best on the same Wi-Fi</Text>
            <Text style={styles.tipBody}>
              Friends find you automatically by mDNS, or scan your QR code if the network blocks
              discovery. No internet is used either way.
            </Text>
          </View>
        </Card>

        <Button
          label={starting ? 'Setting up…' : 'Go live'}
          icon="radio-outline"
          size="lg"
          loading={starting}
          onPress={() => void start()}
          fullWidth
        />
        <Text style={styles.legal}>
          The session is ephemeral. When you leave this screen, the room closes for everyone.
        </Text>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: space.xl,
    paddingTop: space.md,
    paddingBottom: space.giant,
    gap: space.xxl,
  },
  hero: {
    flexDirection: 'row',
    gap: space.lg,
    alignItems: 'center',
  },
  heroCopy: {
    flex: 1,
    gap: 5,
  },
  heroArtist: {
    ...type.body,
    color: colors.muted,
  },
  heroMeta: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 4,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionCount: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.faint,
  },
  trackList: {
    gap: 8,
  },
  trackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    padding: 10,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  trackRowActive: {
    borderColor: colors.lime,
    backgroundColor: 'rgba(214,255,63,0.055)',
  },
  trackTitle: {
    fontFamily: fonts.bold,
    fontSize: 15,
    color: colors.textSoft,
  },
  trackArtist: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.muted,
    marginTop: 2,
  },
  radio: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 4,
  },
  radioActive: {
    borderColor: colors.lime,
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.lime,
  },
  tip: {
    flexDirection: 'row',
    gap: space.md,
    alignItems: 'flex-start',
  },
  tipIcon: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,107,87,0.12)',
  },
  tipTitle: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
    marginBottom: 2,
  },
  tipBody: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.muted,
  },
  legal: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.faint,
    textAlign: 'center',
  },
});

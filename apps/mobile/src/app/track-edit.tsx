import React, { useMemo, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { formatBytes, formatTimeLong } from '@jamsync/core';

import { Artwork } from '@/components/Artwork';
import { Button } from '@/components/Button';
import { Screen } from '@/components/Screen';
import { TopBar } from '@/components/TopBar';
import { useKeyboardScroll } from '@/components/useKeyboardScroll';
import { Row, TextField } from '@/components/ui';
import { useApp } from '@/state/AppProvider';
import { colors, fonts, space, type } from '@/theme';

export default function TrackEditScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string }>();
  const { tracks, editTrack, removeAudio } = useApp();
  const track = useMemo(() => tracks.find((item) => item.id === params.id), [tracks, params.id]);

  const [title, setTitle] = useState(track?.title ?? '');
  const [artist, setArtist] = useState(track?.artist ?? '');
  const [saving, setSaving] = useState(false);
  const { scrollRef, onScroll } = useKeyboardScroll<ScrollViewInstance>();

  if (!track) {
    return (
      <Screen glow="none">
        <TopBar title="Track" onBack={() => router.back()} />
        <View style={styles.missing}>
          <Text style={type.h3}>This track is no longer in your library.</Text>
          <Button label="Close" variant="secondary" onPress={() => router.back()} />
        </View>
      </Screen>
    );
  }

  const dirty = title.trim() !== track.title || artist.trim() !== track.artist;

  const save = async () => {
    if (!dirty || !title.trim()) return;
    setSaving(true);
    try {
      await editTrack(track.id, { title: title.trim(), artist: artist.trim() });
      router.back();
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = () => {
    Alert.alert(
      'Remove from this phone?',
      `“${track.title}” will be deleted from your JamSync library. The original file you imported is not touched.`,
      [
        { text: 'Keep', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              await removeAudio(track);
              router.back();
            })();
          },
        },
      ],
    );
  };

  return (
    <Screen glow="blue" keyboard>
      <TopBar title="Track details" onBack={() => router.back()} />
      <ScrollView
        ref={scrollRef}
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.hero}>
          <Artwork color={track.artworkColor} title={track.title} size={168} radiusSize={30} />
          <View style={{ flex: 1, gap: 6 }}>
            <Text style={type.label}>In your library</Text>
            <Text style={type.h2} numberOfLines={3}>
              {track.title}
            </Text>
            <Text style={[type.body, { color: colors.muted }]}>{track.artist || 'Unknown artist'}</Text>
          </View>
        </View>

        <View style={styles.form}>
          <TextField
            label="Title"
            value={title}
            onChangeText={setTitle}
            placeholder="Track title"
            maxLength={120}
            error={!title.trim() ? 'A title is required' : undefined}
          />
          <TextField
            label="Artist"
            value={artist}
            onChangeText={setArtist}
            placeholder="Artist"
            maxLength={120}
          />
        </View>

        <View style={styles.info}>
          <Row label="Duration" value={track.durationMs > 0 ? formatTimeLong(track.durationMs) : 'Unknown'} />
          <Row label="File size" value={formatBytes(track.sizeBytes)} />
          <Row label="Format" value={track.mimeType.replace('audio/', '').toUpperCase()} />
          <Row label="Source" value={track.source === 'download' ? 'Downloaded from a room' : 'Imported on this phone'} />
          <Row label="Fingerprint" value={`${track.sha256.slice(0, 12)}…${track.sha256.slice(-6)}`} />
        </View>

        <Button
          label={saving ? 'Saving…' : 'Save changes'}
          onPress={() => void save()}
          disabled={!dirty || !title.trim()}
          loading={saving}
          fullWidth
        />

        <Pressable onPress={confirmDelete} style={styles.deleteButton} accessibilityRole="button">
          <Ionicons name="trash-outline" size={16} color={colors.danger} />
          <Text style={styles.deleteText}>Remove from library</Text>
        </Pressable>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: space.xl,
    paddingBottom: space.huge,
    gap: space.xxl,
  },
  missing: {
    flex: 1,
    padding: space.xl,
    justifyContent: 'center',
    gap: space.lg,
  },
  hero: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.lg,
  },
  form: {
    gap: space.lg,
  },
  info: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingTop: space.sm,
  },
  deleteButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: space.md,
  },
  deleteText: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.danger,
  },
});

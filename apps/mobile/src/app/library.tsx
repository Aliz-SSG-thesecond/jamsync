import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import { useRouter, type Href } from 'expo-router';

import { formatBytes, formatTimeLong } from '@jamsync/core';

import { ArtworkTile } from '@/components/Artwork';
import { Button, IconButton } from '@/components/Button';
import { Screen } from '@/components/Screen';
import { TopBar } from '@/components/TopBar';
import { useKeyboardScroll } from '@/components/useKeyboardScroll';
import { EmptyState, Pill, TextField } from '@/components/ui';
import type { StoredTrack } from '@/lib/db';
import { useApp } from '@/state/AppProvider';
import { colors, fonts, space, type } from '@/theme';

export default function LibraryScreen() {
  const router = useRouter();
  const { tracks, importAudio, ready } = useApp();
  const [query, setQuery] = useState('');
  const [importing, setImporting] = useState(false);
  const { scrollRef, onScroll } = useKeyboardScroll<FlatList<StoredTrack>>();

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return tracks;
    return tracks.filter(
      (track) =>
        track.title.toLowerCase().includes(needle) ||
        track.artist.toLowerCase().includes(needle),
    );
  }, [query, tracks]);

  const totalMs = useMemo(
    () => tracks.reduce((sum, track) => sum + track.durationMs, 0),
    [tracks],
  );

  const pickFiles = async () => {
    if (importing) return;
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: 'audio/*',
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (result.canceled || result.assets.length === 0) return;
      setImporting(true);
      let imported = 0;
      for (const asset of result.assets) {
        try {
          await importAudio(asset.uri, asset.name);
          imported += 1;
        } catch (error) {
          console.warn('Import failed', error);
        }
      }
      if (imported === 0) {
        Alert.alert('Could not import', 'JamSync could not read that audio file.');
      }
    } catch (error) {
      Alert.alert(
        'Import failed',
        error instanceof Error ? error.message : 'Something went wrong while importing.',
      );
    } finally {
      setImporting(false);
    }
  };

  const hostTrack = (track: StoredTrack) => {
    router.push({ pathname: '/host-setup', params: { trackId: track.id } } as Href);
  };

  const openTrack = (track: StoredTrack) => {
    router.push({ pathname: '/track-edit', params: { id: track.id } } as Href);
  };

  return (
    <Screen glow="lime" edges={['top']} keyboard>
      <TopBar
        onBack={false}
        caption="On this phone"
        title="Library"
        right={
          <IconButton
            name="add"
            accessibilityLabel="Import audio"
            tone="lime"
            onPress={() => void pickFiles()}
          />
        }
      />

      {tracks.length === 0 && ready ? (
        <View style={styles.emptyWrap}>
          <EmptyState
            icon="musical-notes-outline"
            title="Bring your own music"
            body="Import MP3, M4A, WAV, FLAC or OGG files from this phone. They stay on-device and are shared only with guests in your session."
            action={
              <Button
                label={importing ? 'Importing…' : 'Import audio'}
                icon="cloud-upload-outline"
                loading={importing}
                onPress={() => void pickFiles()}
              />
            }
          />
        </View>
      ) : (
        <FlatList<StoredTrack>
          ref={scrollRef}
          onScroll={onScroll}
          scrollEventThrottle={16}
          data={filtered}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.list}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            <View style={{ gap: space.lg }}>
              <View style={styles.summaryRow}>
                <View>
                  <Text style={type.label}>Your collection</Text>
                  <Text style={styles.summaryValue}>
                    {tracks.length} {tracks.length === 1 ? 'track' : 'tracks'}
                    {totalMs > 0 ? ` · ${formatTimeLong(totalMs)}` : ''}
                  </Text>
                </View>
                <Pill label="On-device" icon="phone-portrait-outline" tone="lime" />
              </View>
              <TextField
                value={query}
                onChangeText={setQuery}
                placeholder="Search title or artist"
                autoCorrect={false}
                returnKeyType="search"
                right={
                  query ? (
                    <Pressable onPress={() => setQuery('')} hitSlop={12}>
                      <Ionicons name="close-circle" size={18} color={colors.faint} />
                    </Pressable>
                  ) : (
                    <Ionicons name="search" size={18} color={colors.faint} />
                  )
                }
              />
              {filtered.length === 0 ? (
                <Text style={styles.noResults}>No tracks match “{query}”.</Text>
              ) : null}
            </View>
          }
          renderItem={({ item, index }) => (
            <View style={[styles.trackRow, index === 0 && { marginTop: space.lg }]}>
              <Pressable
                style={styles.trackMain}
                onPress={() => hostTrack(item)}
                onLongPress={() => openTrack(item)}
                accessibilityRole="button"
                accessibilityLabel={`Host ${item.title}`}
              >
                <ArtworkTile color={item.artworkColor} size={58} />
                <View style={styles.trackCopy}>
                  <Text style={styles.trackTitle} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text style={styles.trackArtist} numberOfLines={1}>
                    {item.artist || 'Unknown artist'}
                  </Text>
                  <View style={styles.trackMetaRow}>
                    <Text style={styles.trackMeta}>
                      {item.durationMs > 0 ? formatTimeLong(item.durationMs) : '—:—'} ·{' '}
                      {formatBytes(item.sizeBytes)}
                    </Text>
                    {item.source === 'download' ? (
                      <View style={styles.downloadedTag}>
                        <Ionicons name="arrow-down-circle" size={11} color={colors.blue} />
                        <Text style={styles.downloadedText}>FROM ROOM</Text>
                      </View>
                    ) : null}
                  </View>
                </View>
              </Pressable>
              <Pressable
                onPress={() => openTrack(item)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={`Edit ${item.title}`}
                style={styles.moreButton}
              >
                <Ionicons name="ellipsis-horizontal" size={18} color={colors.muted} />
              </Pressable>
            </View>
          )}
          ListFooterComponent={
            <View style={styles.footer}>
              {importing ? (
                <View style={styles.importingRow}>
                  <ActivityIndicator size="small" color={colors.lime} />
                  <Text style={styles.importingText}>Importing and fingerprinting…</Text>
                </View>
              ) : (
                <Button
                  label="Import more audio"
                  variant="secondary"
                  icon="add"
                  onPress={() => void pickFiles()}
                  fullWidth
                />
              )}
              <Text style={styles.footerHint}>
                Tap a track to host it. Long-press or use ••• to edit.
              </Text>
            </View>
          }
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  emptyWrap: {
    flex: 1,
    justifyContent: 'center',
    paddingBottom: 60,
  },
  list: {
    paddingHorizontal: space.xl,
    paddingBottom: space.huge,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
    paddingTop: space.sm,
  },
  summaryValue: {
    ...type.h2,
    marginTop: 4,
  },
  noResults: {
    ...type.body,
    color: colors.muted,
  },
  trackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  trackMain: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
  },
  trackCopy: {
    flex: 1,
    gap: 2,
  },
  trackTitle: {
    fontFamily: fonts.bold,
    fontSize: 16,
    color: colors.text,
    letterSpacing: -0.2,
  },
  trackArtist: {
    fontFamily: fonts.medium,
    fontSize: 13,
    color: colors.muted,
  },
  trackMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 3,
  },
  trackMeta: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.faint,
  },
  downloadedTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  downloadedText: {
    fontFamily: fonts.bold,
    fontSize: 11,
    letterSpacing: 0.7,
    color: colors.blue,
  },
  moreButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footer: {
    paddingTop: space.xxl,
    gap: space.md,
  },
  importingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    minHeight: 50,
  },
  importingText: {
    fontFamily: fonts.semibold,
    fontSize: 13,
    color: colors.muted,
  },
  footerHint: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.faint,
    textAlign: 'center',
  },
});

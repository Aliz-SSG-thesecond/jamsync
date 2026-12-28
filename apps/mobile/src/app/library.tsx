import React, { useMemo, useRef, useState } from 'react';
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
import { useRouter, type Href } from 'expo-router';

import { formatBytes, formatTimeLong } from '@jamsync/core';

import { ArtworkTile } from '@/components/Artwork';
import { Button, IconButton } from '@/components/Button';
import { Screen } from '@/components/Screen';
import { TopBar } from '@/components/TopBar';
import { useKeyboardScroll } from '@/components/useKeyboardScroll';
import { EmptyState, Pill, ProgressBar, TextField } from '@/components/ui';
import type { StoredTrack } from '@/lib/db';
import type { ImportProgressSnapshot, ImportSource } from '@/lib/importQueue';
import { pickAudioFiles, pickAudioFolder, supportsFolderImport } from '@/lib/picker';
import { useApp } from '@/state/AppProvider';
import { colors, fonts, space, type } from '@/theme';

export default function LibraryScreen() {
  const router = useRouter();
  const { tracks, importFiles, ready } = useApp();
  const [query, setQuery] = useState('');
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<ImportProgressSnapshot | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [retryItems, setRetryItems] = useState<ImportSource[]>([]);
  const abortRef = useRef<AbortController | null>(null);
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

  const runSources = async (sources: ImportSource[]) => {
    if (importing || sources.length === 0) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setImporting(true);
    setSummary(null);
    setRetryItems([]);
    setProgress({
      total: sources.length,
      finished: 0,
      imported: 0,
      duplicates: 0,
      failed: 0,
      active: [],
    });
    try {
      const result = await importFiles(sources, {
        concurrency: 3,
        signal: controller.signal,
        onProgress: setProgress,
      });
      const parts: string[] = [];
      if (result.imported.length > 0) {
        parts.push(`${result.imported.length} imported`);
      }
      if (result.duplicates.length > 0) {
        parts.push(`${result.duplicates.length} already in library`);
      }
      if (result.failures.length > 0) {
        parts.push(`${result.failures.length} failed`);
      }
      if (result.cancelled) parts.push('cancelled');
      setSummary(parts.length > 0 ? parts.join(' · ') : 'Nothing was imported.');
      setRetryItems(result.failures.map((failure) => failure.item));
      if (result.imported.length === 0 && result.duplicates.length === 0 && result.failures.length > 0) {
        Alert.alert(
          'Could not import',
          result.failures[0]?.message ?? 'JamSync could not read that audio file.',
        );
      }
    } catch (error) {
      Alert.alert(
        'Import failed',
        error instanceof Error ? error.message : 'Something went wrong while importing.',
      );
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setImporting(false);
      setProgress(null);
    }
  };

  const pickFiles = async () => {
    if (importing) return;
    try {
      const picked = await pickAudioFiles();
      if (!picked) return;
      if (picked.sources.length === 0) {
        Alert.alert('No audio selected', 'Those files are not a supported audio format.');
        return;
      }
      await runSources(picked.sources);
    } catch (error) {
      Alert.alert(
        'Import failed',
        error instanceof Error ? error.message : 'Something went wrong while importing.',
      );
    }
  };

  const pickFolder = async () => {
    if (importing || !supportsFolderImport()) return;
    try {
      const picked = await pickAudioFolder();
      if (!picked) return;
      if (picked.sources.length === 0) {
        Alert.alert('No audio found', 'That folder did not contain supported audio files.');
        return;
      }
      await runSources(picked.sources);
    } catch (error) {
      Alert.alert(
        'Folder import failed',
        error instanceof Error ? error.message : 'Could not read that folder.',
      );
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
              <View style={{ gap: space.sm, alignSelf: 'stretch' }}>
                <Button
                  label={importing ? 'Importing…' : 'Import audio'}
                  icon="cloud-upload-outline"
                  loading={importing}
                  onPress={() => void pickFiles()}
                />
                {supportsFolderImport() ? (
                  <Button
                    label="Import a folder"
                    variant="secondary"
                    icon="folder-open-outline"
                    onPress={() => void pickFolder()}
                    fullWidth
                  />
                ) : null}
              </View>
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
                <View style={styles.importProgress}>
                  <View style={styles.importingRow}>
                    <ActivityIndicator size="small" color={colors.lime} />
                    <Text style={styles.importingText} numberOfLines={1}>
                      {progress?.active[0]
                        ? `${progress.active[0].phase === 'hashing' ? 'Fingerprinting' : progress.active[0].phase === 'copying' ? 'Copying' : 'Saving'} ${progress.active[0].name}`
                        : 'Importing…'}
                    </Text>
                  </View>
                  <ProgressBar
                    progress={
                      progress && progress.total > 0
                        ? Math.min(
                            1,
                            (progress.finished +
                              progress.active.reduce(
                                (sum, item) => sum + (item.phase === 'saving' ? 1 : item.ratio),
                                0,
                              )) /
                              progress.total,
                          )
                        : 0
                    }
                    height={6}
                  />
                  {progress ? (
                    <Text style={styles.importCounts}>
                      {progress.finished} of {progress.total} · {progress.imported} imported
                      {progress.duplicates > 0 ? ` · ${progress.duplicates} duplicates` : ''}
                      {progress.failed > 0 ? ` · ${progress.failed} failed` : ''}
                    </Text>
                  ) : null}
                  <Button
                    label="Cancel import"
                    variant="secondary"
                    icon="close-circle-outline"
                    onPress={() => abortRef.current?.abort()}
                    fullWidth
                  />
                </View>
              ) : (
                <View style={{ gap: space.sm }}>
                  {summary ? <Text style={styles.summaryText}>{summary}</Text> : null}
                  {retryItems.length > 0 ? (
                    <Button
                      label={`Retry ${retryItems.length} failed`}
                      variant="secondary"
                      icon="refresh-outline"
                      onPress={() => void runSources(retryItems)}
                      fullWidth
                    />
                  ) : null}
                  <Button
                    label="Import more audio"
                    variant="secondary"
                    icon="add"
                    onPress={() => void pickFiles()}
                    fullWidth
                  />
                  {supportsFolderImport() ? (
                    <Button
                      label="Import a folder"
                      variant="secondary"
                      icon="folder-open-outline"
                      onPress={() => void pickFolder()}
                      fullWidth
                    />
                  ) : null}
                </View>
              )}
              <Text style={styles.footerHint}>
                Multi-select supported. Duplicates are detected by audio fingerprint. Tap a track to
                host it. Long-press or use ••• to edit.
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
    flex: 1,
  },
  importProgress: {
    gap: space.sm,
  },
  importCounts: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.faint,
    textAlign: 'center',
  },
  summaryText: {
    fontFamily: fonts.semibold,
    fontSize: 12,
    color: colors.lime,
    textAlign: 'center',
  },
  footerHint: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.faint,
    textAlign: 'center',
  },
});

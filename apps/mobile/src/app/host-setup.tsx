import React, { useMemo, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';

import { formatTimeLong } from '@jamsync/core';

import { ArtworkTile } from '@/components/Artwork';
import { Button } from '@/components/Button';
import { Screen } from '@/components/Screen';
import { TopBar } from '@/components/TopBar';
import { useKeyboardScroll } from '@/components/useKeyboardScroll';
import { Card, EmptyState, Pill, TextField } from '@/components/ui';
import type { StoredTrack } from '@/lib/db';
import {
  filterSetupTracks,
  hostSessionRouteParams,
  resolveInitialQueueTrackIds,
  selectedTrackOrder,
  toggleSelectedTrack,
  tracksForIds,
} from '@/lib/sessionSetup';
import { useApp } from '@/state/AppProvider';
import { colors, fonts, radius, space, type } from '@/theme';

export default function HostSetupScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ trackId?: string; trackIds?: string }>();
  const { tracks, displayName, setDisplayName } = useApp();

  const initialSelectedIds = useMemo(
    () =>
      resolveInitialQueueTrackIds(
        params.trackIds,
        params.trackId,
        tracks.map((track) => track.id),
      ),
    [params.trackId, params.trackIds, tracks],
  );

  const initialSelectionKey = initialSelectedIds.join('\u0000');
  const [selection, setSelection] = useState<{ key: string; ids: string[] }>({
    key: initialSelectionKey,
    ids: initialSelectedIds,
  });
  // If tracks finish loading after a deep link mounts this screen, adopt the
  // newly resolvable route selection until the user edits the selection.
  const selectedIds =
    selection.key === initialSelectionKey ? selection.ids : initialSelectedIds;
  const setSelectedIds = (update: string[] | ((previous: string[]) => string[])) => {
    setSelection({
      key: initialSelectionKey,
      ids: typeof update === 'function' ? update(selectedIds) : update,
    });
  };
  const [query, setQuery] = useState('');
  const [name, setName] = useState(displayName);
  const [starting, setStarting] = useState(false);
  const { scrollRef, onScroll } = useKeyboardScroll<FlatList<StoredTrack>>();

  const selectedTracks = useMemo(() => tracksForIds(tracks, selectedIds), [selectedIds, tracks]);
  const orderByTrackId = useMemo(
    () => selectedTrackOrder(selectedTracks.map((track) => track.id)),
    [selectedTracks],
  );
  const filtered = useMemo(() => filterSetupTracks(tracks, query), [query, tracks]);
  const hasQuery = query.trim().length > 0;

  const toggle = (trackId: string) => {
    setSelectedIds((previous) => toggleSelectedTrack(previous, trackId));
  };

  const start = async () => {
    const routeParams = hostSessionRouteParams(selectedTracks.map((track) => track.id));
    if (!routeParams || starting) return;
    setStarting(true);
    try {
      const clean = name.trim() || displayName.trim() || 'Host';
      if (clean !== displayName) await setDisplayName(clean);
      router.replace({
        pathname: '/host-session',
        params: routeParams,
      } as unknown as Href);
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
            body="A session needs at least one song on this phone. Import an audio file, then come back and go live."
            action={
              <Button
                label="Open library"
                icon="musical-notes-outline"
                onPress={() => router.replace('/library' as Href)}
              />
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

      <View style={styles.searchWrap}>
        <TextField
          value={query}
          onChangeText={setQuery}
          placeholder="Search songs or artists"
          accessibilityLabel="Search songs by title or artist"
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          right={
            query ? (
              <Pressable
                onPress={() => setQuery('')}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                style={styles.searchClear}
              >
                <Ionicons name="close-circle" size={20} color={colors.faint} />
              </Pressable>
            ) : (
              <Ionicons name="search" size={18} color={colors.faint} />
            )
          }
        />
      </View>

      <FlatList<StoredTrack>
        ref={scrollRef}
        onScroll={onScroll}
        scrollEventThrottle={16}
        style={styles.list}
        data={filtered}
        extraData={orderByTrackId}
        keyExtractor={(item) => item.id}
        contentContainerStyle={[
          styles.listContent,
          filtered.length === 0 && styles.listContentEmpty,
        ]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={7}
        removeClippedSubviews={Platform.OS === 'android'}
        ListHeaderComponent={
          <View style={styles.listHeader}>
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
            <View style={styles.sectionHead}>
              <View style={{ flex: 1 }}>
                <Text style={type.label}>Build the queue</Text>
                <Text style={styles.sectionHint}>
                  Tap songs in the order they should play.
                </Text>
              </View>
              <Text style={styles.sectionCount}>
                {hasQuery ? `${filtered.length} of ${tracks.length}` : `${tracks.length} songs`}
              </Text>
            </View>
          </View>
        }
        ListEmptyComponent={
          <EmptyState
            icon="search-outline"
            title="No songs found"
            body={`Nothing matches “${query.trim()}”. Try another title or artist.`}
            action={
              <Button
                label="Clear search"
                variant="secondary"
                icon="close-circle-outline"
                onPress={() => setQuery('')}
              />
            }
          />
        }
        renderItem={({ item }) => {
          const order = orderByTrackId.get(item.id);
          const selected = order !== undefined;
          return (
            <Pressable
              onPress={() => toggle(item.id)}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: selected, selected }}
              accessibilityLabel={`${item.title}, ${item.artist || 'Unknown artist'}${
                selected ? `, queued number ${order}` : ''
              }`}
              accessibilityHint={
                selected ? 'Double tap to remove from the queue' : 'Double tap to add to the queue'
              }
              style={({ pressed }) => [
                styles.trackRow,
                selected && styles.trackRowSelected,
                pressed && { opacity: 0.82 },
              ]}
            >
              <ArtworkTile color={item.artworkColor} size={46} />
              <View style={styles.trackCopy}>
                <Text
                  style={[styles.trackTitle, selected && { color: colors.text }]}
                  numberOfLines={1}
                >
                  {item.title}
                </Text>
                <Text style={styles.trackArtist} numberOfLines={1}>
                  {item.artist || 'Unknown artist'}
                  {item.durationMs > 0 ? ` · ${formatTimeLong(item.durationMs)}` : ''}
                </Text>
              </View>
              {selected ? (
                <View style={styles.orderBadge}>
                  <Text
                    style={styles.orderBadgeText}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.7}
                  >
                    {order}
                  </Text>
                </View>
              ) : (
                <View style={styles.addBadge}>
                  <Ionicons name="add" size={18} color={colors.muted} />
                </View>
              )}
            </Pressable>
          );
        }}
        ListFooterComponent={
          filtered.length > 0 ? (
            <Card tone="surface" style={styles.tip}>
              <View style={styles.tipIcon}>
                <Ionicons name="wifi" size={18} color={colors.coral} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.tipTitle}>Best on the same Wi-Fi</Text>
                <Text style={styles.tipBody}>
                  Friends find you automatically by mDNS, or scan your QR code if the network
                  blocks discovery. No internet is used either way.
                </Text>
              </View>
            </Card>
          ) : undefined
        }
      />

      <View style={styles.footer}>
        <View style={styles.footerSummary}>
          <View style={{ flex: 1 }}>
            <Text style={styles.selectedCount}>
              {selectedTracks.length === 0
                ? 'No songs selected'
                : `${selectedTracks.length} ${selectedTracks.length === 1 ? 'song' : 'songs'} in the queue`}
            </Text>
            <Text style={styles.selectionPreview} numberOfLines={1}>
              {selectedTracks.length === 0
                ? 'Select at least one song to start.'
                : selectedTracks.length === 1
                  ? `Starts with ${selectedTracks[0]?.title ?? ''}`
                  : `Starts with ${selectedTracks[0]?.title ?? ''} · then ${
                      selectedTracks[1]?.title ?? ''
                    }${selectedTracks.length > 2 ? ` +${selectedTracks.length - 2}` : ''}`}
            </Text>
          </View>
          {selectedTracks.length > 0 ? (
            <Pressable
              onPress={() => setSelectedIds([])}
              accessibilityRole="button"
              accessibilityLabel="Clear selected songs"
              hitSlop={10}
              style={({ pressed }) => [styles.clearSelection, pressed && { opacity: 0.65 }]}
            >
              <Text style={styles.clearSelectionText}>Clear</Text>
            </Pressable>
          ) : null}
        </View>
        <Button
          label={starting ? 'Setting up…' : 'Start session'}
          icon="radio-outline"
          size="lg"
          loading={starting}
          disabled={selectedTracks.length === 0}
          onPress={() => void start()}
          fullWidth
        />
        <Text style={styles.legal}>
          The session is ephemeral. When you leave, the room closes for everyone.
        </Text>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  searchWrap: {
    paddingHorizontal: space.xl,
    paddingTop: space.xs,
    paddingBottom: space.sm,
  },
  searchClear: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  list: {
    flex: 1,
  },
  listContent: {
    paddingHorizontal: space.xl,
    paddingTop: space.sm,
    paddingBottom: space.xl,
    gap: 8,
  },
  listContentEmpty: {
    flexGrow: 1,
  },
  listHeader: {
    gap: space.lg,
    paddingBottom: space.sm,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: space.md,
  },
  sectionHint: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 17,
    color: colors.muted,
    marginTop: 2,
  },
  sectionCount: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.faint,
    paddingBottom: 2,
  },
  trackRow: {
    minHeight: 66,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  trackRowSelected: {
    borderColor: colors.lime,
    backgroundColor: 'rgba(214,255,63,0.055)',
  },
  trackCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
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
  },
  addBadge: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 1.5,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  orderBadge: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: colors.lime,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 2,
  },
  orderBadgeText: {
    fontFamily: fonts.black,
    fontSize: 12,
    color: colors.ink,
  },
  tip: {
    flexDirection: 'row',
    gap: space.md,
    alignItems: 'flex-start',
    marginTop: space.md,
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
  footer: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.bg,
    paddingHorizontal: space.xl,
    paddingTop: space.md,
    paddingBottom: space.sm,
    gap: space.sm,
  },
  footerSummary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
  },
  selectedCount: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  selectionPreview: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.muted,
    marginTop: 2,
  },
  clearSelection: {
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: space.sm,
    borderRadius: radius.pill,
  },
  clearSelectionText: {
    fontFamily: fonts.bold,
    fontSize: 13,
    color: colors.lime,
  },
  legal: {
    fontFamily: fonts.medium,
    fontSize: 11,
    lineHeight: 15,
    color: colors.faint,
    textAlign: 'center',
  },
});

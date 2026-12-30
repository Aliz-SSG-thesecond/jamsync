import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Modal,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import QRCode from 'react-native-qrcode-svg';

import { formatTime, formatTimeLong } from '@jamsync/core';

import { Artwork, ArtworkTile } from '@/components/Artwork';
import { Button, IconButton } from '@/components/Button';
import { Screen } from '@/components/Screen';
import { TopBar } from '@/components/TopBar';
import { Avatar, Pill, SectionTitle } from '@/components/ui';
import { Waveform } from '@/components/Waveform';
import type { StoredTrack } from '@/lib/db';
import { resolveInitialQueueTrackIds, tracksForIds } from '@/lib/sessionSetup';
import { useHostSession, type HostSessionEngine } from '@/state/useHostSession';
import { useApp } from '@/state/AppProvider';
import { colors, fonts, radius, shadow, space, type } from '@/theme';

export default function HostSessionScreen() {
  const params = useLocalSearchParams<{ trackId?: string; trackIds?: string }>();
  const { tracks, displayName, ready } = useApp();
  const router = useRouter();
  const initialQueue = useMemo(() => {
    const ids = resolveInitialQueueTrackIds(
      params.trackIds,
      params.trackId,
      tracks.map((item) => item.id),
    );
    return tracksForIds(tracks, ids);
  }, [params.trackId, params.trackIds, tracks]);
  const track = initialQueue[0] ?? null;

  if (!ready) {
    return (
      <Screen>
        <View style={styles.center}>
          <ActivityIndicator color={colors.lime} />
        </View>
      </Screen>
    );
  }

  if (!track) {
    return (
      <Screen>
        <TopBar title="Host a session" onBack={() => router.replace('/' as Href)} />
        <View style={styles.center}>
          <Text style={type.h2}>Track not found</Text>
          <Text style={[type.body, { color: colors.muted, textAlign: 'center' }]}>
            It may have been removed from your library.
          </Text>
          <Button label="Back home" onPress={() => router.replace('/' as Href)} />
        </View>
      </Screen>
    );
  }

  return (
    <HostSessionView
      track={track}
      initialQueue={initialQueue}
      displayName={displayName}
    />
  );
}

function HostSessionView({
  track,
  initialQueue,
  displayName,
}: {
  track: StoredTrack;
  initialQueue: StoredTrack[];
  displayName: string;
}) {
  const router = useRouter();
  const { tracks } = useApp();
  const engine = useHostSession({
    initialTrack: track,
    initialQueue,
    hostName: displayName || 'Host',
    library: tracks,
  });
  const [qrOpen, setQrOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [waveWidth, setWaveWidth] = useState(1);
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  // Keep playback controls on screen even on short phones (e.g. 360x640).
  const coverSize = Math.round(
    Math.min(286, Math.max(132, windowWidth - 104), Math.max(140, windowHeight - 462)),
  );

  const requestEnd = () => {
    Alert.alert(
      'End the session?',
      'Everyone in the room will be disconnected. This cannot be undone.',
      [
        { text: 'Keep playing', style: 'cancel' },
        {
          text: 'End session',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              await engine.endSession('host_left');
              router.replace('/' as Href);
            })();
          },
        },
      ],
    );
  };

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (qrOpen) {
        setQrOpen(false);
        return true;
      }
      if (queueOpen) {
        setQueueOpen(false);
        return true;
      }
      requestEnd();
      return true;
    });
    return () => sub.remove();
  });

  if (engine.status === 'starting') {
    return (
      <Screen>
        <TopBar title="Live session" onBack={requestEnd} />
        <View style={styles.center}>
          <View style={styles.startingBadge}>
            <ActivityIndicator color={colors.lime} />
          </View>
          <Text style={type.h2}>Opening the room…</Text>
          <Text style={styles.startingBody}>
            Starting the local server, fingerprinting the track and announcing it on your Wi-Fi.
          </Text>
          <View style={styles.startingSteps}>
            <StartingStep label="Local server" done={!!engine.port} />
            <StartingStep label="Wi-Fi address" done={!!engine.ip} />
            <StartingStep label="Ready for friends" done={false} last />
          </View>
        </View>
      </Screen>
    );
  }

  if (engine.status === 'error') {
    return (
      <Screen>
        <TopBar title="Live session" onBack={() => router.replace('/' as Href)} />
        <View style={styles.center}>
          <View style={[styles.startingBadge, { backgroundColor: colors.dangerSoft }]}>
            <Ionicons name="warning-outline" size={28} color={colors.danger} />
          </View>
          <Text style={type.h2}>Couldn&apos;t open the room</Text>
          <Text style={styles.startingBody}>
            {engine.error ?? 'The local server could not start on this network.'}
          </Text>
          <Button label="Try another track" variant="secondary" onPress={() => router.replace('/host-setup' as Href)} />
          <Button label="Back home" onPress={() => router.replace('/' as Href)} />
        </View>
      </Screen>
    );
  }

  const current = engine.currentTrack ?? track;
  const duration = current.durationMs > 0 ? current.durationMs : 1;
  const progress = Math.min(1, Math.max(0, engine.view.positionMs / duration));
  const queue = engine.queue;
  const otherTracks = tracks.filter(
    (item) => item.id !== current.id && !queue.some((queued) => queued.id === item.id),
  );

  const seekFromPress = (locationX: number) => {
    const ratio = Math.min(1, Math.max(0, locationX / Math.max(1, waveWidth)));
    engine.seek(ratio * current.durationMs);
  };

  const shareInvite = async () => {
    if (!engine.joinUrl) return;
    try {
      await Share.share({
        title: 'Join my JamSync room',
        message: `Join my JamSync listening session "${current.title}" on the same Wi-Fi: ${engine.joinUrl}`,
      });
    } catch {
      // Sharing was dismissed.
    }
  };

  return (
    <Screen glow="lime" edges={['top']}>
      <TopBar
        title="Live session"
        caption={`Room ${engine.sessionId.slice(0, 6).toUpperCase()}`}
        onBack={requestEnd}
        right={
          <Pressable
            onPress={() => setQrOpen(true)}
            style={({ pressed }) => [styles.qrHeaderButton, pressed && { opacity: 0.75 }]}
            accessibilityRole="button"
            accessibilityLabel="Show join QR code"
          >
            <Ionicons name="qr-code-outline" size={19} color={colors.lime} />
          </Pressable>
        }
      />

      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.liveStrip}>
          <View style={styles.liveDotWrap}>
            <View style={styles.liveDot} />
          </View>
          <Text style={styles.liveText}>YOU ARE LIVE</Text>
          <View style={styles.liveDivider} />
          <Ionicons name="wifi" size={13} color={colors.muted} />
          <Text style={styles.liveNetwork} numberOfLines={1}>
            {engine.ip ? `${engine.ip}:${engine.port}` : 'No network address yet'}
          </Text>
        </View>

        {engine.error ? (
          <View style={styles.playbackErrorNotice}>
            <Ionicons name="warning-outline" size={20} color={colors.danger} />
            <View style={{ flex: 1 }}>
              <Text style={styles.playbackErrorTitle}>Playback problem</Text>
              <Text style={styles.playbackErrorBody}>{engine.error}</Text>
            </View>
          </View>
        ) : null}

        {!engine.ip ? (
          <View style={styles.noIpNotice}>
            <Ionicons name="cloud-offline-outline" size={20} color={colors.amber} />
            <View style={{ flex: 1 }}>
              <Text style={styles.noIpTitle}>No Wi-Fi or hotspot address</Text>
              <Text style={styles.noIpBody}>
                Connect this phone to Wi-Fi or start a hotspot so friends can join. The room is
                still running, but QR and sharing stay hidden until an address appears.
              </Text>
            </View>
            <Button label="Retry" variant="secondary" size="sm" onPress={engine.retryIp} />
          </View>
        ) : null}

        <View style={styles.nowPlaying}>
          <Artwork
            color={current.artworkColor}
            title={current.title}
            size={coverSize}
            radiusSize={Math.max(24, Math.round(coverSize * 0.12))}
            label="HOSTING NOW"
            style={styles.cover}
          />
          <View style={styles.trackCopy}>
            <Text style={styles.trackTitle} numberOfLines={2}>
              {current.title}
            </Text>
            <Text style={styles.trackArtist} numberOfLines={1}>
              {current.artist || 'Unknown artist'}
            </Text>
          </View>
        </View>

        <View style={styles.playerBlock}>
          <Pressable
            onLayout={(event: LayoutChangeEvent) => setWaveWidth(event.nativeEvent.layout.width)}
            onPress={(event) => seekFromPress(event.nativeEvent.locationX)}
            accessibilityRole="adjustable"
            accessibilityLabel="Seek in track"
            hitSlop={12}
            style={styles.wavePress}
          >
            <Waveform seed={current.id} progress={progress} height={54} />
          </Pressable>
          <View style={styles.timeRow}>
            <Text style={styles.timeNow}>{formatTime(engine.view.positionMs)}</Text>
            <Text style={styles.timeRemaining}>−{formatTime(Math.max(0, duration - engine.view.positionMs))}</Text>
          </View>

          <View style={styles.controls}>
            <Pressable
              onPress={() => engine.seek(Math.max(0, engine.view.positionMs - 10_000))}
              style={({ pressed }) => [styles.sideControl, pressed && { opacity: 0.6 }]}
              accessibilityRole="button"
              accessibilityLabel="Back 10 seconds"
            >
              <Ionicons name="play-back" size={22} color={colors.text} />
              <Text style={styles.sideControlText}>10</Text>
            </Pressable>
            <Pressable
              onPress={engine.toggle}
              style={({ pressed }) => [styles.playButton, pressed && { transform: [{ scale: 0.95 }] }]}
              accessibilityRole="button"
              accessibilityLabel={engine.view.playing ? 'Pause for everyone' : 'Play for everyone'}
            >
              <Ionicons
                name={engine.view.playing ? 'pause' : 'play'}
                size={34}
                color={colors.ink}
                style={engine.view.playing ? undefined : { marginLeft: 4 }}
              />
            </Pressable>
            <Pressable
              onPress={() => engine.seek(Math.min(duration, engine.view.positionMs + 10_000))}
              style={({ pressed }) => [styles.sideControl, pressed && { opacity: 0.6 }]}
              accessibilityRole="button"
              accessibilityLabel="Forward 10 seconds"
            >
              <Text style={styles.sideControlText}>10</Text>
              <Ionicons name="play-forward" size={22} color={colors.text} />
            </Pressable>
          </View>
          <Text style={styles.controlHint}>
            {engine.view.playing
              ? 'Playing for everyone · tap the waveform to jump'
              : 'Paused for everyone · press play to start together'}
          </Text>
        </View>

        <View style={styles.section}>
          <SectionTitle
            eyebrow="The room"
            title={`Listening · ${engine.guests.length + 1}`}
            action={
              <Button
                label="Invite"
                variant="secondary"
                size="sm"
                icon="qr-code-outline"
                onPress={() => setQrOpen(true)}
              />
            }
          />
          <View style={styles.people}>
            <View style={styles.person}>
              <Avatar name={engine.hostName} tone="lime" size={42} />
              <View style={{ flex: 1 }}>
                <Text style={styles.personName} numberOfLines={1}>
                  {engine.hostName}
                </Text>
                <Text style={styles.personRole}>Host · controls playback</Text>
              </View>
              <Pill label="You" tone="lime" />
            </View>
            {engine.guests.map((guest, index) => (
              <View key={guest.id} style={styles.person}>
                <Avatar
                  name={guest.displayName}
                  tone={index % 3 === 0 ? 'coral' : index % 3 === 1 ? 'blue' : 'amber'}
                  size={42}
                />
                <View style={{ flex: 1 }}>
                  <Text style={styles.personName} numberOfLines={1}>
                    {guest.displayName}
                  </Text>
                  <Text style={styles.personRole}>Guest · synced to you</Text>
                </View>
                <Pill label="Here" tone="success" dot />
              </View>
            ))}
            {engine.guests.length === 0 ? (
              <Pressable onPress={() => setQrOpen(true)} style={styles.waiting}>
                <View style={styles.waitingIcon}>
                  <Ionicons name="person-add-outline" size={20} color={colors.lime} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.waitingTitle}>Waiting for friends</Text>
                  <Text style={styles.waitingBody}>
                    They&apos;ll show up here as soon as they join. Tap to share your QR code.
                  </Text>
                </View>
                <Ionicons name="chevron-forward" size={18} color={colors.faint} />
              </Pressable>
            ) : null}
          </View>
        </View>

        <View style={styles.section}>
          <SectionTitle
            eyebrow="Optional queue"
            title="Up next"
            action={
              <Button
                label="Add"
                variant="secondary"
                size="sm"
                icon="add"
                onPress={() => setQueueOpen(true)}
                disabled={otherTracks.length === 0}
              />
            }
          />
          {queue.length === 0 ? (
            <View style={styles.queueEmpty}>
              <Ionicons name="list-outline" size={18} color={colors.faint} />
              <Text style={styles.queueEmptyText}>
                Nothing queued. Add tracks from your library, or let guests suggest one.
              </Text>
            </View>
          ) : (
            <View style={styles.queueList}>
              {queue.map((item, index) => (
                <View key={item.id} style={styles.queueRow}>
                  <Text style={styles.queueIndex}>{String(index + 1).padStart(2, '0')}</Text>
                  <ArtworkTile color={item.artworkColor} size={44} />
                  <Pressable style={{ flex: 1 }} onPress={() => engine.skipTo(item.id)}>
                    <Text style={styles.queueTitle} numberOfLines={1}>
                      {item.title}
                    </Text>
                    <Text style={styles.queueArtist} numberOfLines={1}>
                      {item.artist || 'Unknown artist'}
                      {item.durationMs > 0 ? ` · ${formatTimeLong(item.durationMs)}` : ''}
                    </Text>
                  </Pressable>
                  <IconButton
                    name="close"
                    accessibilityLabel={`Remove ${item.title} from queue`}
                    onPress={() => engine.removeFromQueue(item.id)}
                    size={36}
                  />
                </View>
              ))}
            </View>
          )}
          {queue.length > 0 ? (
            <Button
              label="Skip to next in queue"
              variant="ghost"
              icon="play-skip-forward-outline"
              onPress={engine.next}
              style={{ marginTop: space.sm }}
            />
          ) : null}
        </View>

        <Button
          label="End session"
          variant="danger"
          icon="stop-circle-outline"
          onPress={requestEnd}
          fullWidth
        />
        <Text style={styles.endNote}>
          Sessions are ephemeral. Ending the session disconnects every guest immediately.
        </Text>
      </ScrollView>

      <QRModal
        visible={qrOpen}
        onClose={() => setQrOpen(false)}
        engine={engine}
        track={current}
        onShare={() => void shareInvite()}
      />

      <Modal
        visible={queueOpen}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setQueueOpen(false)}
      >
        <View style={styles.modalScrim}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setQueueOpen(false)} />
          <View style={styles.sheet}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHead}>
              <View style={{ flex: 1 }}>
                <Text style={type.label}>Add to queue</Text>
                <Text style={type.h2}>From your library</Text>
              </View>
              <IconButton name="close" accessibilityLabel="Close queue picker" onPress={() => setQueueOpen(false)} />
            </View>
            <ScrollView style={{ maxHeight: 420 }} showsVerticalScrollIndicator={false}>
              {otherTracks.length === 0 ? (
                <Text style={styles.queueEmptyText}>
                  Every track in your library is already playing or queued.
                </Text>
              ) : (
                otherTracks.map((item) => (
                  <Pressable
                    key={item.id}
                    style={styles.pickRow}
                    onPress={() => {
                      engine.addToQueue(item);
                      setQueueOpen(false);
                    }}
                  >
                    <ArtworkTile color={item.artworkColor} size={46} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.pickTitle} numberOfLines={1}>
                        {item.title}
                      </Text>
                      <Text style={styles.pickArtist} numberOfLines={1}>
                        {item.artist || 'Unknown artist'}
                      </Text>
                    </View>
                    <View style={styles.addCircle}>
                      <Ionicons name="add" size={18} color={colors.ink} />
                    </View>
                  </Pressable>
                ))
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </Screen>
  );
}

function StartingStep({ label, done, last }: { label: string; done: boolean; last?: boolean }) {
  return (
    <View style={styles.startStep}>
      <View style={[styles.startDot, done && { backgroundColor: colors.lime, borderColor: colors.lime }]}>
        {done ? <Ionicons name="checkmark" size={10} color={colors.ink} /> : null}
      </View>
      {!last ? <View style={styles.startLine} /> : null}
      <Text style={[styles.startLabel, done && { color: colors.text }]}>{label}</Text>
    </View>
  );
}

function QRModal({
  visible,
  onClose,
  engine,
  track,
  onShare,
}: {
  visible: boolean;
  onClose: () => void;
  engine: HostSessionEngine;
  track: StoredTrack;
  onShare: () => void;
}) {
  return (
    <Modal visible={visible} transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View style={styles.modalScrim}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={styles.qrSheet}>
          <View style={styles.qrSheetHead}>
            <View>
              <Text style={type.label}>Scan to join</Text>
              <Text style={type.h2}>Point a friend&apos;s camera here</Text>
            </View>
            <IconButton name="close" accessibilityLabel="Close QR code" onPress={onClose} />
          </View>

          {engine.joinUrl ? (
            <>
              <View style={styles.qrCard}>
                <QRCode
                  value={engine.joinUrl}
                  size={216}
                  color={colors.ink}
                  backgroundColor="#FFFFFF"
                  ecl="M"
                />
              </View>

              <View style={styles.qrTrack}>
                <ArtworkTile color={track.artworkColor} size={40} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.qrTrackTitle} numberOfLines={1}>
                    {track.title}
                  </Text>
                  <Text style={styles.qrTrackArtist} numberOfLines={1}>
                    Hosted by {engine.hostName}
                  </Text>
                </View>
                <Pill label={`${engine.ip}:${engine.port}`} tone="neutral" />
              </View>

              <Text style={styles.qrHint}>
                On the same Wi-Fi, friends can also open JamSync → Join and pick your room from the
                nearby list. If the network blocks discovery, this code always works.
              </Text>

              <Button label="Share invite link" icon="share-outline" onPress={onShare} fullWidth />
            </>
          ) : (
            <View style={styles.qrUnavailable}>
              <Ionicons name="cloud-offline-outline" size={30} color={colors.amber} />
              <Text style={styles.qrUnavailableTitle}>No network address yet</Text>
              <Text style={styles.qrUnavailableBody}>
                Connect this phone to Wi-Fi or a hotspot, wait a moment, then retry. JamSync will
                not show a QR code or share link until it has a real LAN address.
              </Text>
              <Button label="Retry address" icon="refresh-outline" onPress={engine.retryIp} fullWidth />
            </View>
          )}
          <Button label="Done" variant="ghost" onPress={onClose} fullWidth />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space.xxl,
    gap: space.md,
  },
  startingBadge: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: 'rgba(214,255,63,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(214,255,63,0.25)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: space.sm,
  },
  startingBody: {
    ...type.body,
    color: colors.muted,
    textAlign: 'center',
    maxWidth: 310,
  },
  startingSteps: {
    marginTop: space.lg,
    gap: 0,
    width: 220,
  },
  startStep: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    height: 34,
  },
  startDot: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.bg,
    zIndex: 2,
  },
  startLine: {
    position: 'absolute',
    left: 8.5,
    top: 24,
    width: 1,
    height: 22,
    backgroundColor: colors.border,
  },
  startLabel: {
    fontFamily: fonts.semibold,
    fontSize: 13,
    color: colors.faint,
  },
  qrHeaderButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(214,255,63,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(214,255,63,0.25)',
  },
  content: {
    paddingHorizontal: space.xl,
    paddingBottom: space.giant,
    gap: space.xxl,
  },
  liveStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    alignSelf: 'flex-start',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.pill,
  },
  liveDotWrap: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: 'rgba(214,255,63,0.2)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.lime,
  },
  liveText: {
    fontFamily: fonts.bold,
    fontSize: 11,
    letterSpacing: 1.1,
    color: colors.lime,
  },
  liveDivider: {
    width: 1,
    height: 12,
    backgroundColor: colors.borderStrong,
  },
  liveNetwork: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.muted,
  },
  noIpNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: 'rgba(255,209,102,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(255,209,102,0.3)',
    borderRadius: radius.md,
    padding: 12,
  },
  noIpTitle: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  noIpBody: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 17,
    color: colors.muted,
    marginTop: 2,
  },
  playbackErrorNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.dangerSoft,
    borderWidth: 1,
    borderColor: 'rgba(255,100,100,0.3)',
    borderRadius: radius.md,
    padding: 12,
  },
  playbackErrorTitle: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  playbackErrorBody: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 17,
    color: colors.muted,
    marginTop: 2,
  },
  nowPlaying: {
    alignItems: 'center',
    gap: space.lg,
  },
  cover: {
    ...shadow.floating,
  },
  trackCopy: {
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: space.md,
  },
  trackTitle: {
    fontFamily: fonts.black,
    fontSize: 30,
    lineHeight: 34,
    letterSpacing: -1.1,
    color: colors.text,
    textAlign: 'center',
  },
  trackArtist: {
    fontFamily: fonts.medium,
    fontSize: 15,
    color: colors.muted,
  },
  playerBlock: {
    gap: space.xs,
  },
  wavePress: {
    paddingVertical: 8,
  },
  timeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  timeNow: {
    fontFamily: fonts.monoMedium,
    fontSize: 12,
    color: colors.lime,
  },
  timeRemaining: {
    fontFamily: fonts.mono,
    fontSize: 12,
    color: colors.muted,
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 28,
    marginTop: space.lg,
  },
  sideControl: {
    width: 58,
    height: 58,
    borderRadius: 29,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  sideControlText: {
    fontFamily: fonts.bold,
    fontSize: 11,
    color: colors.textSoft,
  },
  playButton: {
    width: 78,
    height: 78,
    borderRadius: 39,
    backgroundColor: colors.lime,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: colors.lime,
    shadowOpacity: 0.3,
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 8 },
    elevation: 8,
  },
  controlHint: {
    textAlign: 'center',
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.faint,
    marginTop: space.md,
  },
  section: {
    gap: space.md,
  },
  people: {
    gap: 8,
  },
  person: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: 12,
  },
  personName: {
    fontFamily: fonts.bold,
    fontSize: 15,
    color: colors.text,
  },
  personRole: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.muted,
    marginTop: 1,
  },
  waiting: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: 'rgba(214,255,63,0.045)',
    borderWidth: 1,
    borderColor: 'rgba(214,255,63,0.2)',
    borderStyle: 'dashed',
    borderRadius: radius.md,
    padding: 14,
  },
  waitingIcon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(214,255,63,0.1)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  waitingTitle: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  waitingBody: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 17,
    color: colors.muted,
    marginTop: 2,
  },
  queueEmpty: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.bgSoft,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: 14,
  },
  queueEmptyText: {
    fontFamily: fonts.medium,
    fontSize: 13,
    lineHeight: 18,
    color: colors.muted,
    flex: 1,
  },
  queueList: {
    gap: 8,
  },
  queueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: 8,
    paddingRight: 8,
  },
  queueIndex: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.faint,
    width: 18,
    textAlign: 'center',
  },
  queueTitle: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  queueArtist: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.muted,
    marginTop: 1,
  },
  endNote: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.faint,
    textAlign: 'center',
    marginTop: -8,
  },
  modalScrim: {
    flex: 1,
    backgroundColor: colors.scrim,
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: 30,
    borderTopRightRadius: 30,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: space.xl,
    paddingTop: space.md,
    paddingBottom: space.xxxl,
    gap: space.lg,
  },
  sheetHandle: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.borderStrong,
    marginBottom: space.xs,
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
  },
  pickRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  pickTitle: {
    fontFamily: fonts.bold,
    fontSize: 15,
    color: colors.text,
  },
  pickArtist: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.muted,
    marginTop: 2,
  },
  addCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.lime,
    alignItems: 'center',
    justifyContent: 'center',
  },
  qrSheet: {
    margin: space.lg,
    marginBottom: space.xxl,
    backgroundColor: colors.surface,
    borderRadius: 30,
    borderWidth: 1,
    borderColor: colors.border,
    padding: space.xl,
    gap: space.lg,
  },
  qrSheetHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space.md,
  },
  qrCard: {
    alignSelf: 'center',
    backgroundColor: '#FFFFFF',
    padding: 16,
    borderRadius: 26,
  },
  qrTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.bgSoft,
    borderRadius: radius.md,
    padding: 10,
  },
  qrTrackTitle: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  qrTrackArtist: {
    fontFamily: fonts.medium,
    fontSize: 12,
    color: colors.muted,
    marginTop: 1,
  },
  qrHint: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.muted,
  },
  qrUnavailable: {
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.bgSoft,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    padding: space.lg,
  },
  qrUnavailableTitle: {
    fontFamily: fonts.bold,
    fontSize: 16,
    color: colors.text,
  },
  qrUnavailableBody: {
    fontFamily: fonts.medium,
    fontSize: 13,
    lineHeight: 19,
    color: colors.muted,
    textAlign: 'center',
  },
});

import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';

import { OUTPUT_DELAY, formatBytes, formatTime, formatTimeLong, type SyncSnapshot } from '@jamsync/core';

import { Artwork, ArtworkTile } from '@/components/Artwork';
import { Button, IconButton } from '@/components/Button';
import { DelaySlider } from '@/components/DelaySlider';
import { Radar } from '@/components/Radar';
import { Screen } from '@/components/Screen';
import { TopBar } from '@/components/TopBar';
import { Avatar, Pill, ProgressBar, SectionTitle } from '@/components/ui';
import { Waveform } from '@/components/Waveform';
import { useApp } from '@/state/AppProvider';
import {
  useGuestSession,
  type GuestEndedReason,
  type GuestSessionEngine,
} from '@/state/useGuestSession';
import { colors, fonts, radius, shadow, space, type } from '@/theme';

export default function GuestSessionScreen() {
  const params = useLocalSearchParams<{
    host?: string;
    port?: string;
    sessionId?: string;
    token?: string;
    hostName?: string;
    addresses?: string;
  }>();
  const router = useRouter();
  const host = typeof params.host === 'string' ? params.host : '';
  const port = Number(params.port ?? '');
  const valid = host.length > 0 && Number.isFinite(port) && port > 0 && port <= 65535;
  const addresses =
    typeof params.addresses === 'string'
      ? params.addresses
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
      : undefined;

  if (!valid) {
    return (
      <Screen>
        <TopBar title="Join a session" onBack={() => router.replace('/join' as Href)} />
        <View style={styles.center}>
          <Text style={type.h2}>Missing room address</Text>
          <Text style={[type.body, { color: colors.muted, textAlign: 'center' }]}>
            Scan the host&apos;s QR code again or pick a room from the nearby list.
          </Text>
          <Button label="Find a room" onPress={() => router.replace('/join' as Href)} />
        </View>
      </Screen>
    );
  }

  return (
    <GuestSessionView
      host={host}
      port={port}
      sessionId={typeof params.sessionId === 'string' ? params.sessionId : undefined}
      token={typeof params.token === 'string' ? params.token : undefined}
      hostName={typeof params.hostName === 'string' ? params.hostName : undefined}
      addresses={addresses}
    />
  );
}

function GuestSessionView({
  host,
  port,
  sessionId,
  token,
  hostName,
  addresses,
}: {
  host: string;
  port: number;
  sessionId?: string;
  token?: string;
  hostName?: string;
  addresses?: string[];
}) {
  const router = useRouter();
  const { tracks } = useApp();
  const engine = useGuestSession({
    host,
    port,
    sessionId,
    token,
    hostName,
    hosts: addresses,
  });
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [showErrorDetails, setShowErrorDetails] = useState(false);
  const [delayDraft, setDelayDraft] = useState<number | null>(null);
  const displayedDelay = delayDraft ?? engine.outputDelayMs;
  const delayLabel =
    displayedDelay === 0
      ? '0 ms'
      : `${displayedDelay > 0 ? '+' : '−'}${Math.abs(displayedDelay)} ms`;
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  // Keep the waveform/progress visible on short phones (e.g. 360x640).
  const coverSize = Math.round(
    Math.min(270, Math.max(132, windowWidth - 104), Math.max(140, windowHeight - 392)),
  );
  const downloadArtSize = Math.round(
    Math.min(210, Math.max(120, windowWidth - 104), Math.max(140, windowHeight * 0.26)),
  );

  const goJoin = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/join' as Href);
  };

  const leave = () => {
    engine.leave();
    router.replace('/join' as Href);
  };

  const confirmLeave = () => {
    Alert.alert('Leave the session?', 'Playback stops on this phone. You can rejoin anytime while the host is live.', [
      { text: 'Stay', style: 'cancel' },
      { text: 'Leave', style: 'destructive', onPress: leave },
    ]);
  };

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (suggestOpen) {
        setSuggestOpen(false);
        return true;
      }
      if (engine.phase === 'ended' || engine.phase === 'error') {
        goJoin();
        return true;
      }
      confirmLeave();
      return true;
    });
    return () => sub.remove();
  });

  /* ------------------------------ phases ------------------------------ */

  if (engine.phase === 'ended') {
    return (
      <Screen glow="coral">
        <TopBar title="Listening session" onBack={goJoin} />
        <EndedView reason={engine.endedReason} hostName={engine.hostName} onDone={goJoin} onRetry={engine.retry} />
      </Screen>
    );
  }

  if (engine.phase === 'error') {
    const errorTitle =
      engine.errorKind === 'unreachable'
        ? "Couldn't reach the host"
        : engine.errorKind === 'host'
          ? 'The host returned an error'
          : engine.errorKind === 'download'
            ? "Couldn't get the track ready"
            : "Couldn't join the room";
    return (
      <Screen glow="coral">
        <TopBar title="Listening session" onBack={goJoin} />
        <View style={styles.center}>
          <View style={[styles.stateBadge, { backgroundColor: colors.dangerSoft, borderColor: 'rgba(255,100,100,0.3)' }]}>
            <Ionicons name="unlink-outline" size={28} color={colors.danger} />
          </View>
          <Text style={type.h2}>{errorTitle}</Text>
          <Text style={styles.stateBody}>
            {engine.error ?? 'Make sure both phones are on the same Wi-Fi network and the host session is still open.'}
          </Text>
          {engine.errorDetail ? (
            <View style={styles.errorDetailsBox}>
              <Pressable
                onPress={() => setShowErrorDetails((open) => !open)}
                accessibilityRole="button"
                accessibilityLabel={showErrorDetails ? 'Hide error details' : 'Show error details'}
                style={styles.errorDetailsToggle}
              >
                <Text style={styles.errorDetailsToggleText}>
                  {showErrorDetails ? 'Hide details' : 'Show details'}
                </Text>
                <Ionicons
                  name={showErrorDetails ? 'chevron-up' : 'chevron-down'}
                  size={14}
                  color={colors.muted}
                />
              </Pressable>
              {showErrorDetails ? (
                <Text style={styles.errorDetails} selectable>
                  {engine.errorDetail}
                </Text>
              ) : null}
            </View>
          ) : null}
          <View style={styles.stateActions}>
            <Button label="Try again" icon="refresh-outline" onPress={engine.retry} fullWidth />
            <Button label="Find another room" variant="secondary" onPress={goJoin} fullWidth />
          </View>
        </View>
      </Screen>
    );
  }

  if (engine.phase === 'connecting') {
    return (
      <Screen glow="lime">
        <TopBar title="Joining" onBack={confirmLeave} />
        <View style={styles.center}>
          <View style={styles.stateBadge}>
            <Radar size={92} color={colors.lime} active />
          </View>
          <Text style={type.h2}>Joining {engine.hostName}&apos;s room</Text>
          <Text style={styles.stateBody}>Reaching the host over your local network…</Text>
          <Text style={styles.monoHint}>
            {host}:{port}
          </Text>
        </View>
      </Screen>
    );
  }

  if (engine.phase === 'downloading') {
    const track = engine.track;
    return (
      <Screen glow="lime">
        <TopBar title="Joining" onBack={confirmLeave} />
        <View style={styles.downloadWrap}>
          <View style={styles.downloadArt}>
            {track ? (
              <Artwork
                color={track.artworkColor}
                title={track.title}
                size={downloadArtSize}
                radiusSize={Math.max(24, Math.round(downloadArtSize * 0.14))}
                label="RECEIVING"
              />
            ) : (
              <ActivityIndicator color={colors.lime} />
            )}
          </View>
          <View style={{ alignItems: 'center', gap: 6 }}>
            <Text style={type.label}>Downloading from {engine.hostName}</Text>
            <Text style={[type.h2, { textAlign: 'center' }]} numberOfLines={2}>
              {track?.title ?? 'Getting the track ready'}
            </Text>
            {track ? (
              <Text style={styles.downloadArtist} numberOfLines={1}>
                {track.artist || 'Unknown artist'}
              </Text>
            ) : null}
          </View>
          <View style={styles.downloadProgress}>
            <ProgressBar progress={engine.downloadProgress} height={6} />
            <View style={styles.downloadMetaRow}>
              <Text style={styles.downloadMeta}>
                {track ? `${formatBytes(Math.round(track.sizeBytes * engine.downloadProgress))} of ${formatBytes(track.sizeBytes)}` : '—'}
              </Text>
              <Text style={styles.downloadPercent}>{Math.round(engine.downloadProgress * 100)}%</Text>
            </View>
          </View>
          <Text style={styles.downloadNote}>
            The audio comes straight from the host&apos;s phone over Wi-Fi, then plays locally on this
            one. Next: lining up playback with the room.
          </Text>
        </View>
      </Screen>
    );
  }

  /* ----------------------------- syncing / ready ----------------------------- */

  const track = engine.track;
  const duration = track?.durationMs && track.durationMs > 0 ? track.durationMs : Math.max(engine.positionMs, 1);
  const progress = Math.min(1, Math.max(0, engine.positionMs / duration));
  const queue = engine.queue;
  const suggestible = tracks.filter(
    (item) => item.id !== track?.id && !queue.some((queued) => queued.id === item.id),
  );

  return (
    <Screen glow="lime" edges={['top']}>
      <TopBar
        title="Now listening"
        caption={`With ${engine.hostName}`}
        onBack={confirmLeave}
        right={
          <Pressable
            onPress={() => {
              engine.clearSuggestResult();
              setSuggestOpen(true);
            }}
            style={({ pressed }) => [styles.suggestButton, pressed && { opacity: 0.75 }]}
            accessibilityRole="button"
            accessibilityLabel="Suggest a track"
          >
            <Ionicons name="add" size={20} color={colors.lime} />
          </Pressable>
        }
      />

      {engine.reconnecting ? (
        <View style={styles.reconnectStrip}>
          <ActivityIndicator size="small" color={colors.amber} />
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={styles.reconnectText}>Connection dropped — reconnecting to the host…</Text>
            {engine.error ? (
              <Text style={styles.reconnectDetail} numberOfLines={2}>
                {engine.error}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.section}>
          <SyncCard sync={engine.sync} phase={engine.phase} playing={engine.playing} onResync={engine.requestResync} />
        </View>

        {track ? (
          <View style={styles.nowPlaying}>
            <Artwork
              color={track.artworkColor}
              title={track.title}
              size={coverSize}
              radiusSize={Math.max(24, Math.round(coverSize * 0.126))}
              label="PLAYING IN SYNC"
              style={styles.cover}
            />
            <View style={styles.trackCopy}>
              <Text style={styles.trackTitle} numberOfLines={2}>
                {track.title}
              </Text>
              <Text style={styles.trackArtist} numberOfLines={1}>
                {track.artist || 'Unknown artist'}
              </Text>
            </View>
          </View>
        ) : (
          <View style={styles.noTrack}>
            <Ionicons name="hourglass-outline" size={22} color={colors.faint} />
            <Text style={styles.queueEmptyText}>Waiting for the host to pick a track…</Text>
          </View>
        )}

        {track ? (
          <View style={styles.playerBlock}>
            <View style={styles.waveWrap}>
              <Waveform seed={track.id} progress={progress} height={56} />
            </View>
            <View style={styles.timeRow}>
              <Text style={styles.timeNow}>{formatTime(engine.positionMs)}</Text>
              <Text style={styles.timeRemaining}>
                −{formatTime(Math.max(0, (track.durationMs || 0) - engine.positionMs))}
              </Text>
            </View>
            <View style={styles.guestStatusRow}>
              <Pill
                label={engine.playing ? 'Playing with the room' : 'Paused by the host'}
                tone={engine.playing ? 'lime' : 'neutral'}
                icon={engine.playing ? 'volume-high' : 'pause'}
              />
              <Pill label={formatBytes(track.sizeBytes)} tone="neutral" icon="phone-portrait-outline" />
            </View>
            <Text style={styles.guestHint}>
              Playback is controlled by {engine.hostName}. Your phone plays the local copy and keeps
              itself aligned to the host.
            </Text>
          </View>
        ) : null}

        {track ? (
          <View style={styles.delayCard}>
            <View style={styles.delayHead}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={styles.delayTitle}>Headphone delay</Text>
                <Text style={styles.delayBody}>
                  Positive values make this phone play ahead to make up for Bluetooth or headphone
                  lag. Clock sync stays unchanged.
                </Text>
              </View>
              <Pill label={delayLabel} tone={displayedDelay === 0 ? 'neutral' : 'blue'} />
            </View>
            <DelaySlider
              value={engine.outputDelayMs}
              min={OUTPUT_DELAY.minMs}
              max={OUTPUT_DELAY.maxMs}
              step={OUTPUT_DELAY.stepMs}
              onSlide={setDelayDraft}
              onCommit={(value) => {
                setDelayDraft(null);
                engine.setOutputDelayMs(value);
              }}
            />
            <View style={styles.delayFooter}>
              <Text style={styles.delayScale}>−500 ms · later</Text>
              <Button
                label="Reset"
                variant="secondary"
                size="sm"
                icon="refresh-outline"
                disabled={displayedDelay === 0}
                onPress={() => {
                  setDelayDraft(null);
                  engine.setOutputDelayMs(0);
                }}
              />
              <Text style={styles.delayScale}>+500 ms · sooner</Text>
            </View>
          </View>
        ) : null}

        <View style={styles.section}>
          <SectionTitle eyebrow="The room" title={`Listening · ${engine.guests.length + 1}`} />
          <View style={styles.people}>
            <View style={styles.person}>
              <Avatar name={engine.hostName} tone="lime" size={42} />
              <View style={{ flex: 1 }}>
                <Text style={styles.personName} numberOfLines={1}>
                  {engine.hostName}
                </Text>
                <Text style={styles.personRole}>Host · controls playback</Text>
              </View>
              <Pill label="Host" tone="lime" />
            </View>
            {engine.guests.map((guest, index) => {
              const isSelf = guest.id === engine.selfId;
              return (
                <View
                  key={guest.id}
                  style={[styles.person, isSelf && styles.selfPerson]}
                >
                  <Avatar
                    name={guest.displayName}
                    tone={isSelf ? 'coral' : index % 3 === 0 ? 'blue' : index % 3 === 1 ? 'amber' : 'blue'}
                    size={42}
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.personName} numberOfLines={1}>
                      {guest.displayName}
                    </Text>
                    <Text style={styles.personRole}>
                      {isSelf ? 'You · listening on this phone' : 'Guest · synced'}
                    </Text>
                  </View>
                  {isSelf ? (
                    <Pill label="You" tone="coral" />
                  ) : (
                    <Pill label="Here" tone="success" dot />
                  )}
                </View>
              );
            })}
          </View>
        </View>

        <View style={styles.section}>
          <SectionTitle
            eyebrow="Optional queue"
            title="Up next"
            action={
              <Button
                label="Suggest"
                variant="secondary"
                size="sm"
                icon="add"
                onPress={() => {
                  engine.clearSuggestResult();
                  setSuggestOpen(true);
                }}
                disabled={tracks.length === 0}
              />
            }
          />
          {queue.length === 0 ? (
            <View style={styles.queueEmpty}>
              <Ionicons name="list-outline" size={18} color={colors.faint} />
              <Text style={styles.queueEmptyText}>
                Nothing queued. The host picks what plays next, but you can suggest a track from
                your own library.
              </Text>
            </View>
          ) : (
            <View style={styles.queueList}>
              {queue.map((item, index) => {
                const readiness = engine.queueReadiness[item.id];
                const state = readiness?.state ?? 'queued';
                const progress = readiness?.progress ?? 0;
                const pill =
                  state === 'ready'
                    ? { label: 'Ready', tone: 'success' as const, icon: 'checkmark-circle' as const }
                    : state === 'downloading'
                      ? {
                          label: `${Math.round(progress * 100)}%`,
                          tone: 'blue' as const,
                          icon: 'arrow-down-circle-outline' as const,
                        }
                      : state === 'error'
                        ? { label: 'Failed', tone: 'coral' as const, icon: 'alert-circle-outline' as const }
                        : { label: 'Queued', tone: 'neutral' as const, icon: 'time-outline' as const };
                return (
                  <View key={item.id} style={styles.queueItem}>
                    <View style={styles.queueRow}>
                      <Text style={styles.queueIndex}>{String(index + 1).padStart(2, '0')}</Text>
                      <ArtworkTile color={item.artworkColor} size={44} />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.queueTitle} numberOfLines={1}>
                          {item.title}
                        </Text>
                        <Text style={styles.queueArtist} numberOfLines={1}>
                          {item.artist || 'Unknown artist'}
                          {item.durationMs > 0 ? ` · ${formatTimeLong(item.durationMs)}` : ''}
                        </Text>
                      </View>
                      <Pill label={pill.label} tone={pill.tone} icon={pill.icon} />
                    </View>
                    {state === 'downloading' ? (
                      <View style={styles.queueProgress}>
                        <ProgressBar progress={progress} height={3} />
                      </View>
                    ) : null}
                    {state === 'error' && readiness?.error ? (
                      <Text style={styles.queueError} numberOfLines={2}>
                        Will retry when it starts · {readiness.error}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
        </View>

        <Button
          label="Leave session"
          variant="secondary"
          icon="exit-outline"
          onPress={confirmLeave}
          fullWidth
        />
        <Text style={styles.endNote}>
          The room is ephemeral. If the host leaves, everyone is disconnected.
        </Text>
      </ScrollView>

      {suggestOpen ? (
        <SuggestModal
          visible
          onClose={() => setSuggestOpen(false)}
          engine={engine}
          tracks={suggestible}
          currentTitle={track?.title ?? null}
        />
      ) : null}
    </Screen>
  );
}

/* ------------------------------- pieces -------------------------------- */

function EndedView({
  reason,
  hostName,
  onDone,
  onRetry,
}: {
  reason: GuestEndedReason;
  hostName: string;
  onDone: () => void;
  onRetry: () => void;
}) {
  const copy =
    reason === 'host_left'
      ? {
          title: 'The host left the session',
          body: `${hostName} ended the room, so listening stopped on every phone. Nothing is left running in the background.`,
          icon: 'radio-outline' as const,
          retry: true,
        }
      : reason === 'left'
        ? {
            title: 'You left the session',
            body: 'Playback stopped on this phone. You can rejoin while the host is still live.',
            icon: 'exit-outline' as const,
            retry: true,
          }
        : {
            title: 'This session has ended',
            body: `${hostName}'s room is no longer open. Ask them to start a new one and join again.`,
            icon: 'time-outline' as const,
            retry: false,
          };

  return (
    <View style={styles.center}>
      <View style={styles.stateBadge}>
        <Ionicons name={copy.icon} size={30} color={colors.coral} />
      </View>
      <Text style={type.h2}>{copy.title}</Text>
      <Text style={styles.stateBody}>{copy.body}</Text>
      <View style={styles.stateActions}>
        {copy.retry ? <Button label="Rejoin" icon="refresh-outline" onPress={onRetry} fullWidth /> : null}
        <Button label="Find another room" variant="secondary" onPress={onDone} fullWidth />
      </View>
    </View>
  );
}

function SyncCard({
  sync,
  phase,
  playing,
  onResync,
}: {
  sync: SyncSnapshot;
  phase: string;
  playing: boolean;
  onResync: () => void;
}) {
  const view = describeSync(sync, phase, playing);
  return (
    <View style={styles.syncCard}>
      <View style={[styles.syncIcon, { backgroundColor: view.soft }]}>
        {view.spinner ? (
          <ActivityIndicator size="small" color={view.color} />
        ) : (
          <Ionicons name={view.icon} size={20} color={view.color} />
        )}
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <View style={styles.syncTitleRow}>
          <View style={[styles.syncDot, { backgroundColor: view.color }]} />
          <Text style={styles.syncTitle}>{view.title}</Text>
          {sync.driftMs !== 0 && view.showDrift ? (
            <Text style={styles.syncDrift}>
              {sync.driftMs > 0 ? '+' : ''}
              {Math.round(sync.driftMs)} ms
            </Text>
          ) : null}
        </View>
        <Text style={styles.syncBody}>{view.body}</Text>
      </View>
      <Pressable
        onPress={onResync}
        hitSlop={10}
        style={styles.resyncButton}
        accessibilityRole="button"
        accessibilityLabel="Resync with the host"
      >
        <Ionicons name="refresh" size={16} color={colors.muted} />
      </Pressable>
    </View>
  );
}

function describeSync(sync: SyncSnapshot, phase: string, playing: boolean) {
  const drift = `${Math.round(Math.abs(sync.driftMs))} ms`;
  if (phase === 'syncing' && sync.offsetMs === null) {
    return {
      title: 'Measuring the room clock',
      body: 'Sending a quick burst of pings to the host. This takes about a second.',
      color: colors.amber,
      soft: 'rgba(255,209,102,0.12)',
      icon: 'pulse-outline' as const,
      spinner: true,
      showDrift: false,
    };
  }
  switch (sync.status) {
    case 'locked':
      return {
        title: 'Locked in sync',
        body: playing
          ? `Within ${Math.round(sync.driftMs === 0 ? 0 : Math.abs(sync.driftMs))} ms of the host. Nothing to do — both phones just play.`
          : 'Waiting for the host to press play. You are lined up and ready.',
        color: colors.lime,
        soft: 'rgba(214,255,63,0.12)',
        icon: 'checkmark-circle' as const,
        spinner: false,
        showDrift: true,
      };
    case 'correcting':
      return {
        title: 'Nudging the tempo',
        body: `${drift} off. Temporarily bending playback speed by up to 3% until it lines back up.`,
        color: colors.amber,
        soft: 'rgba(255,209,102,0.12)',
        icon: 'speedometer-outline' as const,
        spinner: false,
        showDrift: true,
      };
    case 'resyncing':
      return {
        title: 'Lining up playback',
        body: 'Jumping to the host’s exact position so the room hears the same beat.',
        color: colors.blue,
        soft: 'rgba(125,167,255,0.12)',
        icon: 'sync-outline' as const,
        spinner: true,
        showDrift: false,
      };
    case 'syncing':
      return {
        title: 'Getting in position',
        body: 'The local copy is ready. Waiting for the host anchor and the next alignment.',
        color: colors.amber,
        soft: 'rgba(255,209,102,0.12)',
        icon: 'pulse-outline' as const,
        spinner: true,
        showDrift: false,
      };
    case 'unsynced':
      return {
        title: 'Not synced yet',
        body: 'Trying to re-establish the clock with the host. Tap resync to try immediately.',
        color: colors.coral,
        soft: 'rgba(255,107,87,0.12)',
        icon: 'warning-outline' as const,
        spinner: false,
        showDrift: false,
      };
    default:
      return {
        title: 'Waiting for the host',
        body: 'As soon as the host starts playback, this phone will follow.',
        color: colors.muted,
        soft: colors.surfaceRaised,
        icon: 'hourglass-outline' as const,
        spinner: false,
        showDrift: false,
      };
  }
}

function SuggestModal({
  visible,
  onClose,
  engine,
  tracks,
  currentTitle,
}: {
  visible: boolean;
  onClose: () => void;
  engine: GuestSessionEngine;
  tracks: ReturnType<typeof useApp>['tracks'];
  currentTitle: string | null;
}) {
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [lastSentId, setLastSentId] = useState<string | null>(null);
  const result = engine.suggestResult;
  const pendingId = result ? null : sendingId;
  const lastSent = tracks.find((item) => item.id === (result?.trackId ?? lastSentId));

  return (
    <Modal visible={visible} transparent animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <View style={styles.modalScrim}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={styles.sheet}>
          <View style={styles.sheetHandle} />
          <View style={styles.sheetHead}>
            <View style={{ flex: 1 }}>
              <Text style={type.label}>Suggest a track</Text>
              <Text style={type.h2}>From your library</Text>
            </View>
            <IconButton name="close" accessibilityLabel="Close suggestions" onPress={onClose} />
          </View>

          <Text style={styles.suggestNote}>
            Suggestions only work if {engine.hostName} also has the same file. It is added to the
            queue — the host still presses play.
          </Text>

          {result ? (
            <View
              style={[
                styles.suggestResult,
                {
                  backgroundColor: result.accepted ? 'rgba(214,255,63,0.1)' : 'rgba(255,107,87,0.1)',
                  borderColor: result.accepted ? 'rgba(214,255,63,0.3)' : 'rgba(255,107,87,0.3)',
                },
              ]}
            >
              <Ionicons
                name={result.accepted ? 'checkmark-circle' : 'close-circle'}
                size={18}
                color={result.accepted ? colors.lime : colors.coral}
              />
              <Text style={styles.suggestResultText}>
                {result.accepted
                  ? `“${lastSent?.title ?? 'Track'}” was added to the queue.`
                  : result.reason ?? 'The host does not have that track, so it could not be queued.'}
              </Text>
            </View>
          ) : null}

          <ScrollView style={{ maxHeight: 380 }} showsVerticalScrollIndicator={false}>
            {tracks.length === 0 ? (
              <Text style={styles.queueEmptyText}>
                {currentTitle
                  ? 'Every track in your library is already playing or queued. Import more in your library to suggest one.'
                  : 'Your library is empty. Import music on this phone to suggest a track.'}
              </Text>
            ) : (
              tracks.map((item) => (
                <Pressable
                  key={item.id}
                  style={styles.pickRow}
                  disabled={pendingId !== null}
                  onPress={() => {
                    setLastSentId(item.id);
                    setSendingId(item.id);
                    engine.suggest(item.id);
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
                  {pendingId === item.id ? (
                    <ActivityIndicator size="small" color={colors.lime} />
                  ) : (
                    <View style={styles.addCircle}>
                      <Ionicons name="add" size={18} color={colors.ink} />
                    </View>
                  )}
                </Pressable>
              ))
            )}
          </ScrollView>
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
  stateBadge: {
    width: 92,
    height: 92,
    borderRadius: 46,
    backgroundColor: 'rgba(214,255,63,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(214,255,63,0.2)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: space.sm,
  },
  stateBody: {
    ...type.body,
    color: colors.muted,
    textAlign: 'center',
    maxWidth: 310,
    lineHeight: 22,
  },
  errorDetailsBox: {
    alignItems: 'center',
    alignSelf: 'stretch',
    gap: 8,
  },
  errorDetailsToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 8,
  },
  errorDetailsToggleText: {
    fontFamily: fonts.semibold,
    fontSize: 12,
    color: colors.muted,
  },
  errorDetails: {
    fontFamily: fonts.mono,
    fontSize: 10,
    lineHeight: 15,
    color: colors.muted,
    textAlign: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: 10,
    alignSelf: 'stretch',
  },
  stateActions: {
    alignSelf: 'stretch',
    gap: space.md,
    marginTop: space.lg,
  },
  monoHint: {
    fontFamily: fonts.mono,
    fontSize: 12,
    color: colors.faint,
    marginTop: space.xs,
  },
  downloadWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space.xxl,
    gap: space.xl,
  },
  downloadArt: {
    ...shadow.floating,
    marginBottom: space.md,
  },
  downloadArtist: {
    ...type.body,
    color: colors.muted,
  },
  downloadProgress: {
    alignSelf: 'stretch',
    gap: 8,
    marginTop: space.sm,
  },
  downloadMetaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  downloadMeta: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.muted,
  },
  downloadPercent: {
    fontFamily: fonts.monoMedium,
    fontSize: 11,
    color: colors.lime,
  },
  downloadNote: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.faint,
    textAlign: 'center',
    maxWidth: 300,
  },
  suggestButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(214,255,63,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(214,255,63,0.25)',
  },
  reconnectStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: space.xl,
    marginBottom: space.sm,
    backgroundColor: 'rgba(255,209,102,0.1)',
    borderWidth: 1,
    borderColor: 'rgba(255,209,102,0.3)',
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  reconnectText: {
    fontFamily: fonts.semibold,
    fontSize: 12,
    color: colors.amber,
  },
  reconnectDetail: {
    fontFamily: fonts.mono,
    fontSize: 10,
    lineHeight: 14,
    color: colors.muted,
  },
  content: {
    paddingHorizontal: space.xl,
    paddingBottom: space.giant,
    gap: space.xxl,
  },
  section: {
    gap: space.md,
  },
  syncCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    padding: 12,
    paddingRight: 8,
  },
  syncIcon: {
    width: 42,
    height: 42,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  syncTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  syncDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  syncTitle: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  syncDrift: {
    fontFamily: fonts.mono,
    fontSize: 11,
    color: colors.muted,
    marginLeft: 2,
  },
  syncBody: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 17,
    color: colors.muted,
  },
  resyncButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceRaised,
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
  noTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.bgSoft,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: 16,
  },
  playerBlock: {
    gap: space.xs,
    marginTop: -space.sm,
  },
  waveWrap: {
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
  guestStatusRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: space.md,
  },
  guestHint: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.faint,
    marginTop: space.md,
    textAlign: 'center',
  },
  delayCard: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    padding: 14,
    gap: 6,
  },
  delayHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  delayTitle: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.text,
  },
  delayBody: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 17,
    color: colors.muted,
  },
  delayFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  delayScale: {
    fontFamily: fonts.mono,
    fontSize: 10,
    color: colors.faint,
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
  selfPerson: {
    borderColor: 'rgba(255,107,87,0.35)',
    backgroundColor: 'rgba(255,107,87,0.06)',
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
    lineHeight: 19,
    color: colors.muted,
    flex: 1,
  },
  queueList: {
    gap: 8,
  },
  queueItem: {
    gap: 6,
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
  },
  queueProgress: {
    paddingHorizontal: 12,
    marginTop: -4,
  },
  queueError: {
    fontFamily: fonts.medium,
    fontSize: 11,
    lineHeight: 16,
    color: colors.coral,
    paddingHorizontal: 12,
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
  suggestNote: {
    fontFamily: fonts.medium,
    fontSize: 12,
    lineHeight: 18,
    color: colors.muted,
  },
  suggestResult: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: radius.md,
    padding: 10,
  },
  suggestResultText: {
    flex: 1,
    fontFamily: fonts.semibold,
    fontSize: 12,
    lineHeight: 17,
    color: colors.text,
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
});

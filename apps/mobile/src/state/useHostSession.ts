import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import * as Crypto from 'expo-crypto';
import { useAudioPlayer, useAudioPlayerStatus, type AudioPlayer } from 'expo-audio';

import {
  HostPlayback,
  PROTOCOL_VERSION,
  buildLibraryManifest,
  makeId,
  reconcileHostPlayer,
  type Guest,
  type HostChangeReason,
  type PlaybackState,
  type SessionSummary,
} from '@jamsync/core';

import { attachLockScreen, detachLockScreen } from '@/lib/audio';
import { logDiagnostic } from '@/lib/diagnostics';
import { createSessionAdvertiser, type SessionAdvertiser } from '@/lib/discovery';
import { getHostIpAddressAsync } from '@/lib/localIp';
import { formatTransferMetrics } from '@/lib/transferMetrics';
import type { StoredTrack } from '@/lib/db';
import { JamSyncServer, type HostedTrack } from '@/lib/server/jamsyncServer';
import { toPublicTrack } from '@/lib/track';

export type HostStatus = 'starting' | 'live' | 'error' | 'ended';

export interface HostViewState {
  positionMs: number;
  playing: boolean;
  trackId: string | null;
}

export interface HostSessionEngine {
  status: HostStatus;
  error: string | null;
  sessionId: string;
  hostName: string;
  port: number | null;
  ip: string | null;
  token: string;
  joinUrl: string | null;
  guests: Guest[];
  queue: StoredTrack[];
  currentTrack: StoredTrack | null;
  view: HostViewState;
  play: () => void;
  pause: () => void;
  toggle: () => void;
  seek: (positionMs: number) => void;
  skipTo: (trackId: string) => void;
  next: () => void;
  addToQueue: (track: StoredTrack) => void;
  removeFromQueue: (trackId: string) => void;
  endSession: (reason?: 'host_left' | 'ended') => Promise<void>;
  rebroadcast: () => void;
  retryIp: () => void;
}

const SUGGEST_REFRESH_MS = 200;

function initialUpcomingTracks(
  initialTrack: StoredTrack,
  initialQueue: StoredTrack[] | undefined,
): StoredTrack[] {
  const source = initialQueue && initialQueue.length > 0 ? initialQueue : [];
  const seen = new Set<string>([initialTrack.id]);
  const upcoming: StoredTrack[] = [];
  for (const item of source) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    upcoming.push(item);
  }
  return upcoming;
}

/**
 * Owns the host's HTTP/WS server, mDNS advertisement and native audio player.
 * All timing flows through HostPlayback's anchor so every state broadcast is
 * consistent even if the JS timer is delayed by a backgrounded screen.
 */
export function useHostSession({
  initialTrack,
  initialQueue,
  hostName,
  library,
}: {
  initialTrack: StoredTrack;
  /** Ordered session queue including the initial track; later entries autoplay next. */
  initialQueue?: StoredTrack[];
  hostName: string;
  library: StoredTrack[];
}): HostSessionEngine {
  const player = useAudioPlayer(null, { updateInterval: 100 });
  const playerStatus = useAudioPlayerStatus(player);

  const playbackRef = useRef<HostPlayback>(new HostPlayback());
  const currentTrackRef = useRef<StoredTrack | null>(initialTrack);
  const libraryRef = useRef<StoredTrack[]>(library);
  const hostNameRef = useRef(hostName);
  const [initialUpcoming] = useState<StoredTrack[]>(() =>
    initialUpcomingTracks(initialTrack, initialQueue),
  );
  const initialUpcomingRef = useRef<StoredTrack[]>(initialUpcoming);
  const [sessionId] = useState(() => makeId('s'));
  const [token] = useState(() => Crypto.randomUUID().replaceAll('-', '').slice(0, 12));
  const [startedAt] = useState(() => Date.now());

  useEffect(() => {
    libraryRef.current = library;
  }, [library]);

  useEffect(() => {
    hostNameRef.current = hostName;
  }, [hostName]);
  const serverRef = useRef<JamSyncServer | null>(null);
  const advertiserRef = useRef<SessionAdvertiser | null>(null);
  const lastCommandAtRef = useRef(0);
  const finishHandledRef = useRef(false);
  const endedRef = useRef(false);
  const mountedRef = useRef(true);
  const lastPlayerErrorRef = useRef<string | null>(null);

  const [status, setStatus] = useState<HostStatus>('starting');
  const [error, setError] = useState<string | null>(null);
  const [ip, setIp] = useState<string | null>(null);
  const [port, setPort] = useState<number | null>(null);
  const [guests, setGuests] = useState<Guest[]>([]);
  const [queue, setQueue] = useState<StoredTrack[]>(initialUpcoming);
  const [currentTrack, setCurrentTrack] = useState<StoredTrack | null>(initialTrack);
  const [view, setView] = useState<HostViewState>({
    positionMs: 0,
    playing: false,
    trackId: initialTrack.id,
  });

  const getSummary = useCallback((): SessionSummary => {
    const current = currentTrackRef.current;
    const server = serverRef.current;
    return {
      v: PROTOCOL_VERSION,
      id: sessionId,
      hostName: hostNameRef.current || 'Host',
      port: server?.port ?? 0,
      track: current ? toPublicTrack(current) : null,
      startedAt: startedAt,
      guestCount: server?.guestCount ?? 0,
      token: token,
    };
  }, [sessionId, startedAt, token]);

  const getHostedTrack = useCallback((trackId: string): HostedTrack | null => {
    const stored = libraryRef.current.find((item) => item.id === trackId);
    return stored ? { track: toPublicTrack(stored), uri: stored.uri } : null;
  }, []);

  const syncQueueState = useCallback(() => {
    const ids = playbackRef.current.currentQueue.map((item) => item.id);
    const stored = ids
      .map((id) => libraryRef.current.find((item) => item.id === id) ?? null)
      .filter((item): item is StoredTrack => item !== null);
    setQueue(stored);
    serverRef.current?.broadcastQueue();
  }, []);

  const advertise = useCallback((trackTitle?: string) => {
    const server = serverRef.current;
    if (!server?.port) return;
    const advertiser = advertiserRef.current ?? createSessionAdvertiser();
    advertiserRef.current = advertiser;
    void advertiser.advertise({
      sessionId: sessionId,
      hostName: hostNameRef.current || 'Host',
      token: token,
      trackTitle: trackTitle ?? currentTrackRef.current?.title ?? '',
      port: server.port,
    });
  }, [sessionId, token]);

  const refreshIp = useCallback(async () => {
    try {
      const address = await getHostIpAddressAsync();
      if (mountedRef.current) setIp(address);
      return address;
    } catch {
      if (mountedRef.current) setIp(null);
      return null;
    }
  }, []);

  const broadcast = useCallback((reason: HostChangeReason) => {
    serverRef.current?.broadcastState(reason);
  }, []);

  const retryIp = useCallback(() => {
    void refreshIp().then((address) => {
      if (address) broadcast('tick');
    });
  }, [broadcast, refreshIp]);

  const markCommand = useCallback(() => {
    lastCommandAtRef.current = Date.now();
  }, []);

  const loadIntoPlayer = useCallback(
    (stored: StoredTrack, autoplay: boolean, startAtMs = 0) => {
      markCommand();
      const pub = toPublicTrack(stored);
      currentTrackRef.current = stored;
      setCurrentTrack(stored);
      const queueBefore = playbackRef.current.currentQueue.map((item) => ({ ...item }));
      playbackRef.current.load(pub, { autoplay, queue: queueBefore });
      playbackRef.current.seek(startAtMs);
      try {
        player.replace({ uri: stored.uri });
        attachLockScreen(player, pub);
        void player.seekTo(startAtMs / 1000).catch(() => undefined);
        if (autoplay) player.play();
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not open the audio file');
      }
      finishHandledRef.current = false;
      advertise(stored.title);
      setView({
        positionMs: startAtMs,
        playing: autoplay,
        trackId: stored.id,
      });
    },
    [advertise, markCommand, player],
  );

  // Native open/decode failures can arrive asynchronously after replace().
  useEffect(() => {
    const message = playerStatus.error;
    if (!message) {
      const hadError = lastPlayerErrorRef.current !== null;
      lastPlayerErrorRef.current = null;
      if (hadError && status === 'live') setError(null);
      return;
    }
    if (lastPlayerErrorRef.current === message) return;
    if (status !== 'live' || endedRef.current) return;
    lastPlayerErrorRef.current = message;
    const title = currentTrackRef.current?.title;
    setError(
      title
        ? `Couldn't play "${title}" on this phone: ${message}`
        : `Couldn't play audio on this phone: ${message}`,
    );
    if (playbackRef.current.playing) {
      markCommand();
      playbackRef.current.pause();
      broadcast('pause');
    }
  }, [broadcast, markCommand, playerStatus.error, status]);

  /* --------------------------- lifecycle ---------------------------- */

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    const initial = initialTrack;

    const boot = async () => {
      try {
        if (serverRef.current) return;
        const server = new JamSyncServer({
          getSummary,
          getPlayback: () => {
            const current = currentTrackRef.current;
            return {
              track: current ? toPublicTrack(current) : null,
              state: playbackRef.current.state(),
              queue: [...playbackRef.current.currentQueue],
            };
          },
          getTrack: getHostedTrack,
          getManifest: () =>
            buildLibraryManifest(
              sessionId,
              libraryRef.current.map((stored) => toPublicTrack(stored)),
            ),
          onSuggest: (_guestId, trackId) => {
            const stored = libraryRef.current.find((item) => item.id === trackId);
            if (!stored || stored.id === currentTrackRef.current?.id) return false;
            playbackRef.current.addToQueue(toPublicTrack(stored));
            syncQueueState();
            return true;
          },
          onGuestsChanged: (next) => {
            if (mountedRef.current) setGuests(next);
          },
          onTransferMetrics: (report) =>
            logDiagnostic('transfer', formatTransferMetrics(report)),
          onError: (message) => console.warn('JamSync server:', message),
        });
        serverRef.current = server;
        const boundPort = await server.start();
        if (cancelled) {
          await server.stop();
          return;
        }
        if (mountedRef.current) setPort(boundPort);
        await refreshIp();

        // Load the initial track and the ordered selection queue before
        // advertising so a fast joiner gets the same track and upcoming order.
        const pub = toPublicTrack(initial);
        const upcoming = initialUpcomingRef.current;
        playbackRef.current.load(pub, {
          autoplay: false,
          queue: upcoming.map(toPublicTrack),
        });
        currentTrackRef.current = initial;
        if (mountedRef.current) setQueue(upcoming);
        setCurrentTrack(initial);
        try {
          player.replace({ uri: initial.uri });
          attachLockScreen(player, pub);
          void player.seekTo(0).catch(() => undefined);
          setError(null);
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Could not open the audio file');
        }
        advertise(initial.title);
        if (mountedRef.current) setStatus('live');
      } catch (e) {
        if (!mountedRef.current) return;
        setError(e instanceof Error ? e.message : 'Could not start the session');
        setStatus('error');
      }
    };

    void boot();

    return () => {
      mountedRef.current = false;
      cancelled = true;
      endedRef.current = true;
      const advertiser = advertiserRef.current;
      advertiserRef.current = null;
      if (advertiser) void advertiser.stop();
      detachLockScreen(player);
      const server = serverRef.current;
      serverRef.current = null;
      if (server) void server.stop('host_left');
    };
    // The engine runs once per mounted session; track changes go through skipTo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* --------------------------- UI snapshot --------------------------- */

  useEffect(() => {
    const timer = setInterval(() => {
      const snapshot = playbackRef.current.snapshot();
      setView({
        positionMs: snapshot.state?.positionMs ?? 0,
        playing: snapshot.state?.playing ?? false,
        trackId: snapshot.track?.id ?? null,
      });
    }, SUGGEST_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  /* ------------------------- transport controls ---------------------- */

  const play = useCallback(() => {
    const playback = playbackRef.current;
    if (!playback.currentTrack) return;
    markCommand();
    if (playback.currentPosition() >= playback.currentTrack.durationMs - 80) {
      playback.seek(0);
      void player.seekTo(0).catch(() => undefined);
    }
    playback.play();
    player.play();
    finishHandledRef.current = false;
    broadcast('play');
  }, [broadcast, markCommand, player]);

  const pause = useCallback(() => {
    markCommand();
    playbackRef.current.pause();
    player.pause();
    broadcast('pause');
  }, [broadcast, markCommand, player]);

  const toggle = useCallback(() => {
    if (playbackRef.current.playing) pause();
    else play();
  }, [pause, play]);

  const seek = useCallback(
    (positionMs: number) => {
      const playback = playbackRef.current;
      const track = playback.currentTrack;
      if (!track) return;
      const clamped = Math.max(0, Math.min(track.durationMs, positionMs));
      markCommand();
      playback.seek(clamped);
      void player.seekTo(clamped / 1000).catch(() => undefined);
      finishHandledRef.current = false;
      broadcast('seek');
    },
    [broadcast, markCommand, player],
  );

  const next = useCallback(() => {
    const playback = playbackRef.current;
    const wasPlaying = playback.playing;
    const snapshot = playback.next({ autoplay: wasPlaying });
    if (!snapshot.track) {
      markCommand();
      player.pause();
      broadcast('pause');
      finishHandledRef.current = true;
      return;
    }
    const stored = libraryRef.current.find((item) => item.id === snapshot.track?.id);
    if (!stored) {
      markCommand();
      player.pause();
      broadcast('pause');
      return;
    }
    markCommand();
    currentTrackRef.current = stored;
    setCurrentTrack(stored);
    try {
      player.replace({ uri: stored.uri });
      attachLockScreen(player, snapshot.track);
      void player.seekTo(0).catch(() => undefined);
      if (wasPlaying) player.play();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open the next track');
    }
    finishHandledRef.current = false;
    advertise(stored.title);
    broadcast('track');
    syncQueueState();
    setView({ positionMs: 0, playing: wasPlaying, trackId: stored.id });
  }, [advertise, broadcast, markCommand, player, syncQueueState]);

  const skipTo = useCallback(
    (trackId: string) => {
      const playback = playbackRef.current;
      if (trackId === currentTrackRef.current?.id) {
        seek(0);
        return;
      }
      const stored = libraryRef.current.find((item) => item.id === trackId);
      if (!stored) return;
      const wasPlaying = playback.playing;
      playback.removeFromQueue(trackId);
      loadIntoPlayer(stored, wasPlaying, 0);
      broadcast('track');
      syncQueueState();
    },
    [broadcast, loadIntoPlayer, seek, syncQueueState],
  );

  const addToQueue = useCallback(
    (stored: StoredTrack) => {
      if (stored.id === currentTrackRef.current?.id) return;
      playbackRef.current.addToQueue(toPublicTrack(stored));
      syncQueueState();
    },
    [syncQueueState],
  );

  const removeFromQueue = useCallback(
    (trackId: string) => {
      playbackRef.current.removeFromQueue(trackId);
      syncQueueState();
    },
    [syncQueueState],
  );

  const endSession = useCallback(async (reason: 'host_left' | 'ended' = 'host_left') => {
    if (endedRef.current) return;
    endedRef.current = true;
    markCommand();
    try {
      player.pause();
    } catch {
      // Ignore.
    }
    const advertiser = advertiserRef.current;
    advertiserRef.current = null;
    if (advertiser) await advertiser.stop();
    const server = serverRef.current;
    serverRef.current = null;
    if (server) await server.stop(reason);
    if (mountedRef.current) setStatus('ended');
  }, [markCommand, player]);

  /* ------------------ reconcile lock-screen commands ------------------ */

  useEffect(() => {
    const playback = playbackRef.current;
    const track = playback.currentTrack;
    if (!track || status !== 'live') return;

    const action = reconcileHostPlayer({
      playerPlaying: playerStatus.playing,
      didJustFinish: playerStatus.didJustFinish,
      playerLoaded: playerStatus.isLoaded,
      currentTimeMs: playerStatus.currentTime * 1000,
      hostPlaying: playback.playing,
      hostPositionMs: playback.currentPosition(),
      hasNext: playback.currentQueue.length > 0,
      finishHandled: finishHandledRef.current,
      recentlyCommanded: Date.now() - lastCommandAtRef.current < 500,
    });

    switch (action.type) {
      case 'next':
        finishHandledRef.current = true;
        next();
        break;
      case 'stop':
        finishHandledRef.current = true;
        playback.pause();
        broadcast('pause');
        break;
      case 'play':
        playback.seek(action.positionMs);
        playback.play();
        broadcast('play');
        break;
      case 'pause':
        playback.pause();
        broadcast('pause');
        break;
      case 'seek':
        playback.seek(action.positionMs);
        broadcast('seek');
        break;
      case 'none':
        break;
    }
  }, [playerStatus, status, broadcast, next]);

  /* ------------------------ foreground / network ---------------------- */

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'active' && status === 'live') {
        broadcast('tick');
      }
    });
    return () => sub.remove();
  }, [broadcast, status]);

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      if (!state.isConnected || status !== 'live') return;
      void refreshIp().then(() => broadcast('tick'));
    });
    return () => unsubscribe();
  }, [broadcast, refreshIp, status]);

  const joinUrl = useMemo(() => {
    if (!ip || !port) return null;
    const params = new URLSearchParams({
      session: sessionId,
      token: token,
      name: hostName,
    });
    return `jamsync://${ip}:${port}?${params.toString()}`;
  }, [hostName, ip, port, sessionId, token]);

  return {
    status,
    error,
    sessionId: sessionId,
    hostName,
    port,
    ip,
    token: token,
    joinUrl,
    guests,
    queue,
    currentTrack,
    view,
    play,
    pause,
    toggle,
    seek,
    skipTo,
    next,
    addToQueue,
    removeFromQueue,
    endSession,
    rebroadcast: () => broadcast('tick'),
    retryIp,
  };
}

export type { AudioPlayer, PlaybackState };

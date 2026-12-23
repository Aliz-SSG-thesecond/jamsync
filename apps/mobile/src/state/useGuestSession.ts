import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import * as Crypto from 'expo-crypto';
import { useAudioPlayer } from 'expo-audio';

import {
  ClockSynchronizer,
  PROTOCOL_VERSION,
  SyncController,
  makeId,
  parseServerMessage,
  positionAtHostTime,
  sessionDescriptorSchema,
  type ClientMessage,
  type Guest,
  type HostChangeReason,
  type PlaybackState,
  type ResyncReason,
  type ServerMessage,
  type SyncSnapshot,
  type Track,
} from '@jamsync/core';

import { attachLockScreen, detachLockScreen } from '@/lib/audio';
import { getDisplayName, recordJoin, type StoredTrack } from '@/lib/db';
import { ensureTrackDownloaded, getOrCreateGuestId } from '@/lib/library';
import { bindGuestTrafficToWifiAsync, releaseGuestTrafficBindingAsync } from '@/lib/localIp';
import { trackEndpoint } from '@/lib/track';

export type GuestPhase =
  | 'connecting'
  | 'downloading'
  | 'syncing'
  | 'ready'
  | 'ended'
  | 'error';

export type GuestEndedReason = 'host_left' | 'ended' | 'left' | null;

export interface GuestSessionParams {
  host: string;
  port: number;
  sessionId?: string;
  token?: string;
  hostName?: string;
}

export interface GuestSessionEngine {
  phase: GuestPhase;
  reconnecting: boolean;
  error: string | null;
  endedReason: GuestEndedReason;
  hostName: string;
  selfId: string;
  sessionId: string;
  track: Track | null;
  localTrack: StoredTrack | null;
  hostState: PlaybackState | null;
  queue: Track[];
  guests: Guest[];
  sync: SyncSnapshot;
  downloadProgress: number;
  positionMs: number;
  playing: boolean;
  suggestResult: SuggestResult | null;
  leave: () => void;
  retry: () => void;
  requestResync: () => void;
  suggest: (trackId: string) => void;
  clearSuggestResult: () => void;
}

export interface SuggestResult {
  trackId: string;
  accepted: boolean;
  reason?: string;
}

interface PendingPing {
  t0: number;
  burst: boolean;
  gen: number;
}

interface PendingApply {
  state: PlaybackState;
  reason: ResyncReason;
}

const BURST_SIZE = 8;
const BURST_SPACING_MS = 130;
const BURST_GRACE_MS = 900;
const ONGOING_PING_MS = 12_000;
const MAX_RECONNECT_ATTEMPTS = 5;
const TICK_MS = 1_000;

const INITIAL_SYNC: SyncSnapshot = {
  status: 'idle',
  driftMs: 0,
  targetPositionMs: 0,
  offsetMs: null,
  rttMs: null,
  lastResyncReason: null,
  lastActionAt: null,
};

/**
 * Guest-side session: fetch the room over HTTP, download the track locally,
 * join the WebSocket control channel, estimate the host clock, then keep the
 * local native player lined up with the host's anchor.
 */
export function useGuestSession(params: GuestSessionParams): GuestSessionEngine {
  const { host, port, token: routeToken, hostName: routeHostName, sessionId: routeSessionId } = params;
  const baseUrl = `http://${host}:${port}`;
  const player = useAudioPlayer(null, { updateInterval: 100 });

  const [phase, setPhase] = useState<GuestPhase>('connecting');
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [endedReason, setEndedReason] = useState<GuestEndedReason>(null);
  const [hostName, setHostName] = useState(routeHostName ?? 'Host');
  const [sessionId, setSessionId] = useState(routeSessionId ?? '');
  const [track, setTrack] = useState<Track | null>(null);
  const [localTrack, setLocalTrack] = useState<StoredTrack | null>(null);
  const [hostState, setHostState] = useState<PlaybackState | null>(null);
  const [queue, setQueue] = useState<Track[]>([]);
  const [guests, setGuests] = useState<Guest[]>([]);
  const [sync, setSync] = useState<SyncSnapshot>(INITIAL_SYNC);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [positionMs, setPositionMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [suggestResult, setSuggestResult] = useState<SuggestResult | null>(null);

  /* ------------------------------- refs ------------------------------- */

  const mountedRef = useRef(true);
  const wsRef = useRef<WebSocket | null>(null);
  const wsOpenRef = useRef(false);
  const connGenRef = useRef(0);
  const endedRef = useRef(false);
  const fatalRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const everSyncedRef = useRef(false);

  const sessionIdRef = useRef(routeSessionId ?? '');
  const tokenRef = useRef(routeToken ?? '');
  const hostNameRef = useRef(routeHostName ?? 'Host');
  const displayNameRef = useRef('Music lover');
  const guestIdRef = useRef<string>('');
  const recordedJoinRef = useRef(false);

  const trackRef = useRef<Track | null>(null);
  const localTrackRef = useRef<StoredTrack | null>(null);
  const loadedTrackIdRef = useRef<string | null>(null);
  const hostStateRef = useRef<PlaybackState | null>(null);
  const loadSeqRef = useRef(0);

  const clockRef = useRef(new ClockSynchronizer(BURST_SIZE));
  const pendingPingsRef = useRef(new Map<string, PendingPing>());
  const burstSentRef = useRef(0);
  const burstReceivedRef = useRef(0);
  const burstTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const burstGraceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const burstFinishedRef = useRef(false);
  const burstReasonRef = useRef<ResyncReason | null>(null);
  const ongoingPingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const tickTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pendingApplyRef = useRef<PendingApply | null>(null);

  const applySeekRef = useRef<(positionMs: number) => void>(() => undefined);
  const applyRateRef = useRef<(rate: number) => void>(() => undefined);
  const [controller] = useState(
    () =>
      new SyncController({
        durationMs: 1,
        onSeek: (target) => applySeekRef.current(target),
        onRate: (rate) => applyRateRef.current(rate),
        onChange: (snapshot) => {
          if (mountedRef.current) setSync(snapshot);
        },
      }),
  );
  const startBurstRef = useRef<(gen: number, afterReason?: ResyncReason | null) => void>(
    () => undefined,
  );
  const seekWaitRef = useRef<ReturnType<typeof setInterval> | null>(null);

  /* ------------------------- sync controller -------------------------- */

  applySeekRef.current = useCallback(
    (targetMs: number) => {
      const duration = trackRef.current?.durationMs ?? Number.MAX_SAFE_INTEGER;
      const clamped = Math.max(0, Math.min(duration, targetMs));
      const perform = () => {
        const hostRate = hostStateRef.current?.rate ?? 1;
        try {
          player.setPlaybackRate(hostRate, 'medium');
        } catch {
          // Rate changes can fail before a source is loaded.
        }
        void player
          .seekTo(clamped / 1000)
          .then(() => {
            if (!mountedRef.current || endedRef.current) return;
            const stillPlaying = hostStateRef.current?.playing ?? false;
            if (stillPlaying) player.play();
            else player.pause();
          })
          .catch(() => undefined);
      };

      if (seekWaitRef.current) {
        clearInterval(seekWaitRef.current);
        seekWaitRef.current = null;
      }
      if (player.isLoaded) {
        perform();
        return;
      }
      // The source may still be opening. Seek as soon as it is ready, but
      // never wait forever on a file the decoder refuses.
      let tries = 0;
      seekWaitRef.current = setInterval(() => {
        tries += 1;
        if (player.isLoaded || tries > 80) {
          if (seekWaitRef.current) clearInterval(seekWaitRef.current);
          seekWaitRef.current = null;
          perform();
        }
      }, 50);
    },
    [player],
  );

  applyRateRef.current = useCallback(
    (rate: number) => {
      try {
        player.setPlaybackRate(rate, 'medium');
      } catch {
        // Ignore; the next tick will retry.
      }
    },
    [player],
  );

  /* --------------------------- small helpers -------------------------- */

  const clearBurstTimers = useCallback(() => {
    if (burstTimerRef.current) {
      clearTimeout(burstTimerRef.current);
      burstTimerRef.current = null;
    }
    if (burstGraceRef.current) {
      clearTimeout(burstGraceRef.current);
      burstGraceRef.current = null;
    }
  }, []);

  const clearSessionTimers = useCallback(() => {
    clearBurstTimers();
    if (ongoingPingRef.current) {
      clearInterval(ongoingPingRef.current);
      ongoingPingRef.current = null;
    }
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, [clearBurstTimers]);

  const send = useCallback((message: ClientMessage): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }, []);

  const flushPending = useCallback(() => {
    const pending = pendingApplyRef.current;
    const host = hostStateRef.current;
    if (!pending || !host) return;
    if (!burstFinishedRef.current) return;
    if (!loadedTrackIdRef.current || loadedTrackIdRef.current !== host.trackId) return;
    if (controller.getOffsetMs() === null) return;
    pendingApplyRef.current = null;
    const actual = player.currentTime * 1000;
    controller.forceResync(pending.reason, actual, Date.now());
    everSyncedRef.current = true;
    setPhase('ready');
  }, [controller, player]);

  const sendPing = useCallback(
    (burst: boolean) => {
      const id = makeId('p');
      const t0 = Date.now();
      pendingPingsRef.current.set(id, { t0, burst, gen: connGenRef.current });
      const sent = send({ v: PROTOCOL_VERSION, type: 'ping', id, t0 });
      if (!sent) pendingPingsRef.current.delete(id);
    },
    [send],
  );

  const finishBurst = useCallback(
    (gen: number) => {
      if (gen !== connGenRef.current || burstFinishedRef.current) return;
      burstFinishedRef.current = true;
      clearBurstTimers();
      if (controller.getOffsetMs() === null) {
        // Every ping failed; try another burst rather than play unsynced.
        burstFinishedRef.current = false;
        if (gen === connGenRef.current && wsOpenRef.current) {
          const reason = burstReasonRef.current;
          burstTimerRef.current = setTimeout(() => {
            if (gen === connGenRef.current && wsOpenRef.current) {
              startBurstRef.current(gen, reason);
            }
          }, 700);
        }
        return;
      }
      if (!ongoingPingRef.current) {
        ongoingPingRef.current = setInterval(() => {
          if (wsOpenRef.current) sendPing(false);
        }, ONGOING_PING_MS);
      }
      if (pendingApplyRef.current) {
        flushPending();
        return;
      }
      const reason = burstReasonRef.current;
      burstReasonRef.current = null;
      if (reason && hostStateRef.current && loadedTrackIdRef.current === hostStateRef.current.trackId) {
        controller.forceResync(reason, player.currentTime * 1000, Date.now());
        everSyncedRef.current = true;
        setPhase('ready');
      }
    },
    [clearBurstTimers, controller, flushPending, player, sendPing],
  );

  const startBurst = useCallback(
    (gen: number, afterReason: ResyncReason | null = null) => {
      clearBurstTimers();
      if (ongoingPingRef.current) {
        clearInterval(ongoingPingRef.current);
        ongoingPingRef.current = null;
      }
      clockRef.current.reset();
      pendingPingsRef.current.clear();
      burstSentRef.current = 0;
      burstReceivedRef.current = 0;
      burstFinishedRef.current = false;
      burstReasonRef.current = afterReason;

      const sendNext = () => {
        if (gen !== connGenRef.current || !wsOpenRef.current || burstFinishedRef.current) return;
        sendPing(true);
        burstSentRef.current += 1;
        if (burstSentRef.current < BURST_SIZE) {
          burstTimerRef.current = setTimeout(sendNext, BURST_SPACING_MS);
        } else {
          if (burstGraceRef.current) clearTimeout(burstGraceRef.current);
          burstGraceRef.current = setTimeout(() => finishBurst(gen), BURST_GRACE_MS);
        }
      };
      // Never let a silent socket hold the session hostage.
      burstGraceRef.current = setTimeout(
        () => finishBurst(gen),
        BURST_SPACING_MS * BURST_SIZE + BURST_GRACE_MS + 600,
      );
      sendNext();
    },
    [clearBurstTimers, finishBurst, sendPing],
  );
  startBurstRef.current = startBurst;

  /* ----------------------------- playback ----------------------------- */

  const loadTrack = useCallback(
    async (nextTrack: Track) => {
      const seq = (loadSeqRef.current += 1);
      // An incoming host state may have queued a resync for this new track
      // right before loadTrack started. Keep it across the download.
      const pendingBefore = pendingApplyRef.current;
      pendingApplyRef.current = null;
      loadedTrackIdRef.current = null;
      if (seekWaitRef.current) {
        clearInterval(seekWaitRef.current);
        seekWaitRef.current = null;
      }
      try {
        // Stop the previous track right away; the new one may take a moment
        // to transfer over Wi-Fi.
        player.pause();
      } catch {
        // Ignore pause errors while a previous load is in flight.
      }
      localTrackRef.current = null;
      setLocalTrack(null);
      setDownloadProgress(0);
      setPhase('downloading');
      try {
        const local = await ensureTrackDownloaded(
          nextTrack,
          baseUrl,
          trackEndpoint(nextTrack.id),
          (progress) => {
            if (seq === loadSeqRef.current && mountedRef.current) {
              setDownloadProgress(progress.ratio);
            }
          },
        );
        if (seq !== loadSeqRef.current || !mountedRef.current || endedRef.current) return;
        try {
          player.pause();
          player.replace({ uri: local.uri });
          attachLockScreen(player, nextTrack);
          player.setPlaybackRate(1, 'medium');
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Could not open the downloaded track');
          setPhase('error');
          fatalRef.current = true;
          return;
        }
        loadedTrackIdRef.current = nextTrack.id;
        localTrackRef.current = local;
        setLocalTrack(local);
        controller.setDurationMs(nextTrack.durationMs || 1);
        const pending = pendingApplyRef.current ?? pendingBefore;
        if (pending) {
          pendingApplyRef.current = pending;
          setPhase('syncing');
          flushPending();
        } else if (hostStateRef.current && burstFinishedRef.current) {
          // State arrived without a track change notification; line up now.
          pendingApplyRef.current = {
            state: hostStateRef.current,
            reason: everSyncedRef.current ? 'reconnect' : 'start',
          };
          flushPending();
        } else {
          setPhase('syncing');
        }
      } catch (e) {
        if (seq !== loadSeqRef.current || !mountedRef.current) return;
        setError(
          e instanceof Error
            ? `Couldn't download the track: ${e.message}`
            : "Couldn't download the track from the host.",
        );
        setPhase('error');
      }
    },
    [baseUrl, controller, flushPending, player],
  );

  const reasonForHostChange = useCallback((reason: HostChangeReason | 'welcome'): ResyncReason => {
    switch (reason) {
      case 'seek':
        return 'manual';
      case 'resync':
        return 'manual';
      case 'tick':
      case 'queue':
        return 'drift';
      default:
        return 'start';
    }
  }, []);

  const applyIncoming = useCallback(
    (incomingTrack: Track | null, state: PlaybackState | null, reason: HostChangeReason | 'welcome') => {
      const currentTrack = trackRef.current;

      if (incomingTrack && currentTrack?.id !== incomingTrack.id) {
        trackRef.current = incomingTrack;
        setTrack(incomingTrack);
        if (state) {
          hostStateRef.current = state;
          setHostState(state);
          controller.setHostState(state);
          pendingApplyRef.current = {
            state,
            reason: reason === 'welcome' ? (everSyncedRef.current ? 'reconnect' : 'start') : 'start',
          };
        }
        void loadTrack(incomingTrack);
        return;
      }

      if (!state) {
        hostStateRef.current = null;
        setHostState(null);
        controller.clearHostState();
        try {
          player.pause();
        } catch {
          // Ignore.
        }
        return;
      }

      hostStateRef.current = state;
      setHostState(state);
      if (reason === 'tick' || reason === 'queue') {
        // Soft refresh: slide the anchor without disturbing a correction in
        // progress. The 1s loop still decides whether to act on any drift.
        controller.setAnchor(state);
        return;
      }
      controller.setHostState(state);

      const resyncReason =
        reason === 'welcome' && everSyncedRef.current
          ? 'reconnect'
          : reasonForHostChange(reason);
      const canApplyNow =
        burstFinishedRef.current &&
        loadedTrackIdRef.current === state.trackId &&
        controller.getOffsetMs() !== null;

      if (canApplyNow) {
        pendingApplyRef.current = null;
        controller.forceResync(resyncReason, player.currentTime * 1000, Date.now());
        everSyncedRef.current = true;
        setPhase('ready');
      } else {
        pendingApplyRef.current = { state, reason: resyncReason };
      }
    },
    [controller, loadTrack, player, reasonForHostChange],
  );

  /* ------------------------------ network ----------------------------- */

  const handleServerMessage = useCallback(
    (message: ServerMessage, gen: number) => {
      switch (message.type) {
        case 'welcome': {
          reconnectAttemptRef.current = 0;
          setReconnecting(false);
          setError(null);
          sessionIdRef.current = message.sessionId;
          setSessionId(message.sessionId);
          hostNameRef.current = message.hostName;
          setHostName(message.hostName);
          setGuests(message.guests);
          setQueue([]);
          // Kick off the clock burst first so pongs can land while the track loads.
          startBurst(gen, null);
          if (message.track) {
            const changed = trackRef.current?.id !== message.track.id;
            if (changed) {
              trackRef.current = message.track;
              setTrack(message.track);
              if (message.state) {
                hostStateRef.current = message.state;
                setHostState(message.state);
                controller.setHostState(message.state);
                pendingApplyRef.current = {
                  state: message.state,
                  reason: everSyncedRef.current ? 'reconnect' : 'start',
                };
              }
              void loadTrack(message.track);
            } else {
              applyIncoming(message.track, message.state, 'welcome');
            }
          } else {
            trackRef.current = null;
            setTrack(null);
            hostStateRef.current = null;
            setHostState(null);
            setPhase('ready');
          }
          break;
        }
        case 'state': {
          applyIncoming(message.track, message.state, message.reason);
          break;
        }
        case 'queue': {
          setQueue(message.tracks);
          break;
        }
        case 'guests': {
          setGuests(message.guests);
          break;
        }
        case 'pong': {
          const pending = pendingPingsRef.current.get(message.id);
          if (!pending || pending.gen !== gen) break;
          pendingPingsRef.current.delete(message.id);
          const t3 = Date.now();
          const estimate = clockRef.current.add({
            t0: pending.t0,
            t1: message.t1,
            t2: message.t2,
            t3,
          });
          if (estimate) {
            controller.setClock(estimate.offsetMs, estimate.rttMs);
          }
          if (pending.burst) {
            burstReceivedRef.current += 1;
            if (burstReceivedRef.current >= BURST_SIZE) {
              finishBurst(gen);
            } else if (burstSentRef.current >= BURST_SIZE) {
              // All pings are out; if the rest arrive soon we finish early,
              // otherwise the grace timer already handles it.
            }
          }
          break;
        }
        case 'session_end': {
          endedRef.current = true;
          setEndedReason(message.reason);
          setPhase('ended');
          setReconnecting(false);
          clearSessionTimers();
          void releaseGuestTrafficBindingAsync();
          try {
            player.pause();
          } catch {
            // Ignore.
          }
          try {
            wsRef.current?.close();
          } catch {
            // Ignore.
          }
          break;
        }
        case 'error': {
          if (message.code === 'unauthorized' || message.code === 'wrong_session') {
            endedRef.current = true;
            fatalRef.current = true;
            setError(message.message);
            setPhase('error');
            setReconnecting(false);
            clearSessionTimers();
            void releaseGuestTrafficBindingAsync();
          } else {
            setError(message.message);
          }
          break;
        }
        case 'suggest_ack': {
          setSuggestResult({
            trackId: message.trackId,
            accepted: message.accepted,
            ...(message.reason ? { reason: message.reason } : {}),
          });
          break;
        }
      }
    },
    [applyIncoming, clearSessionTimers, controller, finishBurst, loadTrack, player, startBurst],
  );

  const scheduleReconnect = useCallback(
    (gen: number) => {
      if (endedRef.current || fatalRef.current || gen !== connGenRef.current) return;
      const attempt = reconnectAttemptRef.current;
      if (attempt >= MAX_RECONNECT_ATTEMPTS) {
        setReconnecting(false);
        setPhase('error');
        setError('Lost the connection to the host. They may have ended the session.');
        void releaseGuestTrafficBindingAsync();
        return;
      }
      reconnectAttemptRef.current = attempt + 1;
      setReconnecting(true);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      const delay = Math.min(4_000, 500 * 2 ** attempt);
      reconnectTimerRef.current = setTimeout(() => {
        if (endedRef.current || fatalRef.current) return;
        void connectRef.current(true);
      }, delay);
    },
    [],
  );

  const openSocket = useCallback(
    (gen: number) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(`ws://${host}:${port}/ws`);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not open the control channel');
        setPhase('error');
        return;
      }
      wsRef.current = ws;
      wsOpenRef.current = false;

      ws.onopen = () => {
        if (gen !== connGenRef.current || wsRef.current !== ws) {
          try {
            ws.close();
          } catch {
            // Ignore.
          }
          return;
        }
        wsOpenRef.current = true;
        const hello: ClientMessage = {
          v: PROTOCOL_VERSION,
          type: 'hello',
          sessionId: sessionIdRef.current,
          guestId: guestIdRef.current,
          displayName: displayNameRef.current,
          ...(tokenRef.current ? { token: tokenRef.current } : {}),
        };
        try {
          ws.send(JSON.stringify(hello));
        } catch {
          // onclose will retry.
        }
      };

      ws.onmessage = (event) => {
        if (gen !== connGenRef.current || wsRef.current !== ws) return;
        if (typeof event.data !== 'string') return;
        let raw: unknown;
        try {
          raw = JSON.parse(event.data);
        } catch {
          return;
        }
        const parsed = parseServer(raw);
        if (parsed) handleServerMessage(parsed, gen);
      };

      ws.onerror = () => {
        // The close handler owns retry logic.
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
          wsOpenRef.current = false;
        }
        if (gen !== connGenRef.current) return;
        if (ongoingPingRef.current) {
          clearInterval(ongoingPingRef.current);
          ongoingPingRef.current = null;
        }
        clearBurstTimers();
        if (endedRef.current || fatalRef.current) return;
        scheduleReconnect(gen);
      };
    },
    [clearBurstTimers, handleServerMessage, host, port, scheduleReconnect],
  );

  const fetchSession = useCallback(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(`${baseUrl}/session`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error(`Host answered ${response.status}`);
      // The HTTP descriptor is wire data too; validate it before trusting it.
      const parsed = sessionDescriptorSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error('Unexpected response from host');
      return parsed.data;
    } finally {
      clearTimeout(timer);
    }
  }, [baseUrl]);

  const connect = useCallback(
    async (isReconnect: boolean) => {
      const gen = (connGenRef.current += 1);
      if (!isReconnect) {
        setPhase('connecting');
        setError(null);
      }
      try {
        // On Android, pin guest traffic to Wi-Fi instead of letting the OS
        // prefer mobile data while the host hotspot has no internet.
        await bindGuestTrafficToWifiAsync();
        if (gen !== connGenRef.current || endedRef.current) return;
        const info = await fetchSession();
        if (gen !== connGenRef.current || endedRef.current) return;
        if (routeSessionId && info.id !== routeSessionId) {
          endedRef.current = true;
          setEndedReason('ended');
          setPhase('ended');
          return;
        }
        sessionIdRef.current = info.id;
        setSessionId(info.id);
        tokenRef.current = info.token || routeToken || '';
        hostNameRef.current = info.hostName || routeHostName || 'Host';
        setHostName(hostNameRef.current);
        if (!recordedJoinRef.current) {
          recordedJoinRef.current = true;
          void recordJoin({
            id: Crypto.randomUUID(),
            hostName: hostNameRef.current,
            host,
            port,
            sessionId: info.id,
            trackTitle: info.track?.title ?? null,
          }).catch(() => undefined);
        }
        openSocket(gen);
      } catch (e) {
        if (gen !== connGenRef.current || endedRef.current) return;
        if (isReconnect) {
          scheduleReconnect(gen);
        } else {
          setPhase('error');
          setError(
            e instanceof Error && e.name === 'AbortError'
              ? 'The host took too long to answer.'
              : "Couldn't reach the host. Check that you're on the same Wi-Fi and the session is still open.",
          );
        }
      }
    },
    [fetchSession, host, openSocket, port, routeHostName, routeSessionId, routeToken, scheduleReconnect],
  );

  const connectRef = useRef(connect);
  connectRef.current = connect;

  /* --------------------------- lifecycle boot ------------------------- */

  useEffect(() => {
    mountedRef.current = true;
    endedRef.current = false;
    fatalRef.current = false;
    everSyncedRef.current = false;
    reconnectAttemptRef.current = 0;
    let alive = true;
    const pendingPings = pendingPingsRef.current;

    const boot = async () => {
      try {
        const [guestId, name] = await Promise.all([
          getOrCreateGuestId(),
          getDisplayName(),
        ]);
        if (!alive) return;
        guestIdRef.current = guestId;
        displayNameRef.current = name.trim() || 'Music lover';
        await connect(false);
      } catch (e) {
        if (!alive) return;
        setError(e instanceof Error ? e.message : 'Could not start the session');
        setPhase('error');
      }
    };
    void boot();

    tickTimerRef.current = setInterval(() => {
      if (endedRef.current || !mountedRef.current) return;
      const playback = hostStateRef.current;
      if (!playback) {
        setPositionMs(0);
        setPlaying(false);
        return;
      }
      if (playback.trackId !== loadedTrackIdRef.current) return;
      const now = Date.now();
      const offset = controller.getOffsetMs();
      if (offset !== null && offset !== undefined) {
        const hostNow = now + offset;
        const target = Math.min(
          trackRef.current?.durationMs ?? Number.MAX_SAFE_INTEGER,
          positionAtHostTime(playback, hostNow),
        );
        setPositionMs(target);
      } else {
        setPositionMs(playback.positionMs);
      }
      setPlaying(playback.playing);
      controller.tick(player.currentTime * 1000, now);
    }, TICK_MS);

    return () => {
      alive = false;
      mountedRef.current = false;
      endedRef.current = true;
      clearSessionTimers();
      void releaseGuestTrafficBindingAsync();
      if (tickTimerRef.current) {
        clearInterval(tickTimerRef.current);
        tickTimerRef.current = null;
      }
      pendingPings.clear();
      if (seekWaitRef.current) {
        clearInterval(seekWaitRef.current);
        seekWaitRef.current = null;
      }
      try {
        player.pause();
      } catch {
        // Ignore.
      }
      detachLockScreen(player);
      const ws = wsRef.current;
      wsRef.current = null;
      wsOpenRef.current = false;
      try {
        ws?.close();
      } catch {
        // Ignore.
      }
    };
    // Boot once per mounted guest session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ------------------------ foreground / network ---------------------- */

  const resyncNow = useCallback(
    (reason: ResyncReason) => {
      if (endedRef.current || fatalRef.current) return;
      if (!wsOpenRef.current) {
        reconnectAttemptRef.current = 0;
        void connect(true);
        return;
      }
      const gen = connGenRef.current;
      // Hard seek immediately with the last good clock, ask for fresh state,
      // then hard seek again once the new ping burst lands.
      if (hostStateRef.current && loadedTrackIdRef.current === hostStateRef.current.trackId) {
        controller.forceResync(reason, player.currentTime * 1000, Date.now());
      }
      send({ v: PROTOCOL_VERSION, type: 'resync', reason });
      startBurst(gen, reason);
    },
    [connect, controller, player, send, startBurst],
  );

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'active') resyncNow('foreground');
    });
    return () => sub.remove();
  }, [resyncNow]);

  const wasConnectedRef = useRef(true);
  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      const connected = state.isConnected !== false;
      if (connected && !wasConnectedRef.current) {
        resyncNow('network');
      }
      wasConnectedRef.current = connected;
    });
    return () => unsubscribe();
  }, [resyncNow]);

  /* ------------------------------ actions ----------------------------- */

  const leave = useCallback(() => {
    if (endedRef.current && endedReason === 'left') return;
    endedRef.current = true;
    fatalRef.current = true;
    clearSessionTimers();
    void releaseGuestTrafficBindingAsync();
    send({ v: PROTOCOL_VERSION, type: 'leave' });
    const ws = wsRef.current;
    wsRef.current = null;
    wsOpenRef.current = false;
    try {
      ws?.close(1000, 'left');
    } catch {
      // Ignore.
    }
    try {
      player.pause();
    } catch {
      // Ignore.
    }
    detachLockScreen(player);
    setEndedReason('left');
    setPhase('ended');
    setReconnecting(false);
  }, [clearSessionTimers, endedReason, player, send]);

  const retry = useCallback(() => {
    endedRef.current = false;
    fatalRef.current = false;
    reconnectAttemptRef.current = 0;
    setError(null);
    setEndedReason(null);
    setReconnecting(false);
    const current = trackRef.current;
    if (current && localTrackRef.current?.id !== current.id) {
      // The previous failure happened while fetching or opening the track.
      void loadTrack(current);
    } else {
      setPhase('connecting');
    }
    connectRef.current(false);
  }, [loadTrack]);

  const requestResync = useCallback(() => {
    resyncNow('manual');
  }, [resyncNow]);

  const suggest = useCallback(
    (trackId: string) => {
      if (endedRef.current) return;
      setSuggestResult(null);
      const sent = send({ v: PROTOCOL_VERSION, type: 'suggest', trackId });
      if (!sent) {
        setSuggestResult({
          trackId,
          accepted: false,
          reason: 'Not connected to the host right now.',
        });
      }
    },
    [send],
  );

  const clearSuggestResult = useCallback(() => setSuggestResult(null), []);

  const effectivePosition = hostState && !hostState.playing ? hostState.positionMs : positionMs;
  const effectivePlaying = hostState?.playing ?? playing;

  return {
    phase,
    reconnecting,
    error,
    endedReason,
    hostName,
    selfId: guestIdRef.current,
    sessionId,
    track,
    localTrack,
    hostState,
    queue,
    guests,
    sync,
    downloadProgress,
    positionMs: effectivePosition,
    playing: effectivePlaying,
    suggestResult,
    leave,
    retry,
    requestResync,
    suggest,
    clearSuggestResult,
  };
}

/* -------------------------------------------------------------------------- */
/* Module helpers                                                             */
/* -------------------------------------------------------------------------- */

function parseServer(raw: unknown): ServerMessage | null {
  const parsed = parseServerMessage(raw);
  return parsed.ok ? parsed.value : null;
}

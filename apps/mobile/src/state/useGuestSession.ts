import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import * as Crypto from 'expo-crypto';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';

import {
  ClockSynchronizer,
  OUTPUT_DELAY,
  PROTOCOL_VERSION,
  SyncController,
  libraryManifestSchema,
  makeId,
  parseServerMessage,
  positionAtHostTimeWithOutputDelay,
  quantizeOutputDelayMs,
  sessionDescriptorSchema,
  type ClientMessage,
  type Guest,
  type HostChangeReason,
  type LibraryManifest,
  type PlaybackState,
  type ResyncReason,
  type ServerMessage,
  type SessionDescriptor,
  type SyncSnapshot,
  type Track,
} from '@jamsync/core';

import { attachLockScreen, detachLockScreen } from '@/lib/audio';
import { getDisplayName, getSetting, getTrackBySha, recordJoin, setSetting, type StoredTrack } from '@/lib/db';
import { describeError, logDiagnostic } from '@/lib/diagnostics';
import { fileMatchesSize } from '@/lib/files';
import {
  ensureTrackDownloaded,
  getOrCreateGuestId,
  invalidateCorruptCachedTrack,
} from '@/lib/library';
import { bindGuestTrafficToWifiAsync, releaseGuestTrafficBindingAsync } from '@/lib/localIp';
import { formatTransferMetrics } from '@/lib/transferMetrics';
import {
  DEFAULT_PREFETCH_POLICY,
  PREFETCH_CONCURRENCY,
  normalizePrefetchPolicy,
  planLibraryTransfer,
  type PrefetchPolicy,
} from '@/lib/manifestSync';
import { trackEndpoint } from '@/lib/track';

export type GuestPhase =
  | 'connecting'
  | 'downloading'
  | 'syncing'
  | 'ready'
  | 'ended'
  | 'error';

export type GuestEndedReason = 'host_left' | 'ended' | 'left' | null;

export type GuestErrorKind = 'unreachable' | 'host' | 'download' | 'other';

export interface GuestSessionParams {
  host: string;
  port: number;
  sessionId?: string;
  token?: string;
  hostName?: string;
  /** Additional resolved IPv4 addresses for the same host (mDNS A records). */
  hosts?: string[];
  /** Queue prefetch policy; when omitted the saved preference is read at boot. */
  prefetchPolicy?: PrefetchPolicy;
}

export interface QueueTrackReadiness {
  state: 'queued' | 'downloading' | 'ready' | 'error';
  progress: number;
  error?: string;
}

export interface GuestSessionEngine {
  phase: GuestPhase;
  reconnecting: boolean;
  error: string | null;
  errorKind: GuestErrorKind | null;
  errorDetail: string | null;
  endedReason: GuestEndedReason;
  hostName: string;
  selfId: string;
  sessionId: string;
  track: Track | null;
  localTrack: StoredTrack | null;
  hostState: PlaybackState | null;
  queue: Track[];
  queueReadiness: Record<string, QueueTrackReadiness>;
  guests: Guest[];
  sync: SyncSnapshot;
  downloadProgress: number;
  /** User audio-output compensation in ms; separate from the clock offset. */
  outputDelayMs: number;
  positionMs: number;
  playing: boolean;
  suggestResult: SuggestResult | null;
  leave: () => void;
  retry: () => void;
  requestResync: () => void;
  suggest: (trackId: string) => void;
  clearSuggestResult: () => void;
  setOutputDelayMs: (delayMs: number) => void;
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
const SESSION_FETCH_TIMEOUT_MS = 5_000;

const INITIAL_SYNC: SyncSnapshot = {
  status: 'idle',
  driftMs: 0,
  targetPositionMs: 0,
  offsetMs: null,
  rttMs: null,
  lastResyncReason: null,
  lastActionAt: null,
};

class GuestConnectFailure extends Error {
  constructor(
    readonly kind: 'unreachable' | 'host',
    readonly status: number | null,
    readonly detail: string,
  ) {
    super(detail);
  }
}

class ConnectBridge {
  private handler: (isReconnect: boolean) => void = () => undefined;

  call(isReconnect: boolean): void {
    this.handler(isReconnect);
  }

  update(handler: (isReconnect: boolean) => void): void {
    this.handler = handler;
  }
}

class SyncControllerHandlers {
  private seekHandler: (positionMs: number) => void = () => undefined;
  private rateHandler: (rate: number) => void = () => undefined;
  private changeHandler: (snapshot: SyncSnapshot) => void = () => undefined;

  readonly onSeek = (positionMs: number): void => {
    this.seekHandler(positionMs);
  };

  readonly onRate = (rate: number): void => {
    this.rateHandler(rate);
  };

  readonly onChange = (snapshot: SyncSnapshot): void => {
    this.changeHandler(snapshot);
  };

  update(handlers: {
    seek?: (positionMs: number) => void;
    rate?: (rate: number) => void;
    change?: (snapshot: SyncSnapshot) => void;
  }): void {
    if (handlers.seek) this.seekHandler = handlers.seek;
    if (handlers.rate) this.rateHandler = handlers.rate;
    if (handlers.change) this.changeHandler = handlers.change;
  }
}

/**
 * Guest-side session: fetch the room over HTTP, download the track locally,
 * join the WebSocket control channel, estimate the host clock, then keep the
 * local native player lined up with the host's anchor.
 */
export function useGuestSession(params: GuestSessionParams): GuestSessionEngine {
  const {
    host,
    port,
    token: routeToken,
    hostName: routeHostName,
    sessionId: routeSessionId,
    hosts,
    prefetchPolicy: routePrefetchPolicy,
  } = params;
  const fallbackBaseUrl = `http://${host}:${port}`;
  const origins = useMemo(() => buildOrigins(host, port, hosts), [host, port, hosts]);
  const originsRef = useRef(origins);
  useEffect(() => {
    originsRef.current = origins;
  }, [origins]);
  // The last origin that actually answered /session. Downloads and the
  // WebSocket use this exact address rather than the first mDNS candidate.
  const originRef = useRef(origins[0] ?? fallbackBaseUrl);
  const player = useAudioPlayer(null, { updateInterval: 100 });
  const playerStatus = useAudioPlayerStatus(player);

  const [phase, setPhase] = useState<GuestPhase>('connecting');
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<GuestErrorKind | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [endedReason, setEndedReason] = useState<GuestEndedReason>(null);
  const [selfId, setSelfId] = useState('');
  const [hostName, setHostName] = useState(routeHostName ?? 'Host');
  const [sessionId, setSessionId] = useState(routeSessionId ?? '');
  const [track, setTrack] = useState<Track | null>(null);
  const [localTrack, setLocalTrack] = useState<StoredTrack | null>(null);
  const [hostState, setHostState] = useState<PlaybackState | null>(null);
  const [queue, setQueue] = useState<Track[]>([]);
  const [queueReadiness, setQueueReadiness] = useState<Record<string, QueueTrackReadiness>>({});
  const [guests, setGuests] = useState<Guest[]>([]);
  const [sync, setSync] = useState<SyncSnapshot>(INITIAL_SYNC);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [outputDelayMs, setOutputDelayMsState] = useState<number>(OUTPUT_DELAY.defaultMs);
  const [positionMs, setPositionMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [suggestResult, setSuggestResult] = useState<SuggestResult | null>(null);

  const clearError = useCallback(() => {
    setError(null);
    setErrorKind(null);
    setErrorDetail(null);
  }, []);

  const reportError = useCallback(
    (kind: GuestErrorKind, message: string, detail: string | null = null) => {
      setErrorKind(kind);
      setError(message);
      setErrorDetail(detail);
    },
    [],
  );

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
  const lastSocketErrorRef = useRef('');
  const lastSocketCloseRef = useRef('');

  const sessionIdRef = useRef(routeSessionId ?? '');
  const tokenRef = useRef(routeToken ?? '');
  const hostNameRef = useRef(routeHostName ?? 'Host');
  const displayNameRef = useRef('Music lover');
  const guestIdRef = useRef<string>('');
  const recordedJoinRef = useRef(false);

  const trackRef = useRef<Track | null>(null);
  const localTrackRef = useRef<StoredTrack | null>(null);
  const loadedTrackIdRef = useRef<string | null>(null);
  const loadTrackRef = useRef<(track: Track) => void>(() => undefined);
  const playbackFailureRef = useRef<string | null>(null);
  const lastHandledPlayerErrorRef = useRef<string | null>(null);
  const hostStateRef = useRef<PlaybackState | null>(null);
  const loadSeqRef = useRef(0);
  const currentLoadingRef = useRef(false);
  const currentLoadAbortRef = useRef<AbortController | null>(null);
  const prefetchControllersRef = useRef(new Map<string, AbortController>());
  const prefetchRunRef = useRef<Promise<void> | null>(null);
  const prefetchGenRef = useRef(0);
  const prefetchPolicyRef = useRef<PrefetchPolicy>(
    normalizePrefetchPolicy(routePrefetchPolicy ?? DEFAULT_PREFETCH_POLICY),
  );
  const manifestRef = useRef<LibraryManifest | null>(null);
  const manifestAbortRef = useRef<AbortController | null>(null);
  const queueRef = useRef<Track[]>([]);
  const readyIdsRef = useRef(new Set<string>());
  const failedIdsRef = useRef(new Set<string>());
  const outputDelayMsRef = useRef<number>(OUTPUT_DELAY.defaultMs);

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

  const [controllerHandlers] = useState(() => new SyncControllerHandlers());
  const [connectBridge] = useState(() => new ConnectBridge());
  const [controller] = useState(
    () =>
      new SyncController({
        durationMs: 1,
        onSeek: controllerHandlers.onSeek,
        onRate: controllerHandlers.onRate,
        onChange: controllerHandlers.onChange,
      }),
  );
  const startBurstRef = useRef<(gen: number, afterReason?: ResyncReason | null) => void>(
    () => undefined,
  );
  const seekWaitRef = useRef<ReturnType<typeof setInterval> | null>(null);

  /* ------------------------- sync controller -------------------------- */

  const applySeek = useCallback(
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

  useEffect(() => {
    controllerHandlers.update({ seek: applySeek });
  }, [applySeek, controllerHandlers]);

  const applyRate = useCallback(
    (rate: number) => {
      try {
        player.setPlaybackRate(rate, 'medium');
      } catch {
        // Ignore; the next tick will retry.
      }
    },
    [player],
  );

  useEffect(() => {
    controllerHandlers.update({ rate: applyRate });
  }, [applyRate, controllerHandlers]);

  useEffect(() => {
    controllerHandlers.update({
      change: (snapshot: SyncSnapshot) => {
        if (mountedRef.current) setSync(snapshot);
      },
    });
  }, [controllerHandlers]);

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
  useEffect(() => {
    startBurstRef.current = startBurst;
  }, [startBurst]);

  /* ---------------------- background queue downloads ------------------ */

  const updateReadiness = useCallback(
    (trackId: string, readiness: QueueTrackReadiness | null) => {
      if (!mountedRef.current) return;
      setQueueReadiness((prev) => {
        if (readiness === null) {
          if (!(trackId in prev)) return prev;
          const next = { ...prev };
          delete next[trackId];
          return next;
        }
        return { ...prev, [trackId]: readiness };
      });
    },
    [],
  );

  /** Abort every background prefetch socket and optionally reset UI state. */
  const abortPrefetchControllers = useCallback(
    (resetReadiness: boolean) => {
      const ids = [...prefetchControllersRef.current.keys()];
      for (const controller of prefetchControllersRef.current.values()) {
        try {
          controller.abort();
        } catch {
          // Ignore abort races.
        }
      }
      prefetchControllersRef.current.clear();
      if (resetReadiness) {
        for (const id of ids) {
          if (!readyIdsRef.current.has(id) && !failedIdsRef.current.has(id)) {
            updateReadiness(id, { state: 'queued', progress: 0 });
          }
        }
      }
    },
    [updateReadiness],
  );

  /**
   * Stop background prefetches and wait until their aborted fetches release
   * the connection. The current track's download always takes priority so
   * transfers never compete with playback startup on a weak hotspot link.
   */
  const cancelPrefetchAsync = useCallback(async () => {
    prefetchGenRef.current += 1;
    abortPrefetchControllers(true);
    const running = prefetchRunRef.current;
    if (running) await running.catch(() => undefined);
  }, [abortPrefetchControllers]);

  /**
   * Reconcile the host manifest/local library by SHA-256 and run the selected
   * prefetch policy with at most two bounded background workers. The current
   * track is never prefetched here: loadTrack fetches it first, then calls
   * this. Queue edits, policy changes and manifest refreshes bump the
   * generation and abort stale transfers (partial `.part` files survive).
   */
  const beginPrefetch = useCallback(() => {
    if (!mountedRef.current || endedRef.current) return;
    const previousRun = prefetchRunRef.current;
    prefetchGenRef.current += 1;
    const gen = prefetchGenRef.current;
    abortPrefetchControllers(true);
    const policy = prefetchPolicyRef.current;
    if (policy === 'disabled') return;

    const run = (async () => {
      // Never overlap with a previous generation still unwinding its abort.
      if (previousRun) await previousRun.catch(() => undefined);
      if (gen !== prefetchGenRef.current || !mountedRef.current || endedRef.current) return;
      // Confirm local matches against the actual file, not just the DB row.
      const confirmedLocalShas: string[] = [];
      for (const item of queueRef.current) {
        if (gen !== prefetchGenRef.current || !mountedRef.current || endedRef.current) return;
        const stored = await getTrackBySha(item.sha256).catch(() => null);
        if (stored && (await fileMatchesSize(stored.uri, item.sizeBytes))) {
          confirmedLocalShas.push(item.sha256);
          if (!readyIdsRef.current.has(item.id)) {
            readyIdsRef.current.add(item.id);
            updateReadiness(item.id, { state: 'ready', progress: 1 });
          }
        }
      }
      if (gen !== prefetchGenRef.current || !mountedRef.current || endedRef.current) return;
      if (currentLoadingRef.current) return;

      const plan = planLibraryTransfer({
        manifest: manifestRef.current,
        localSha256: confirmedLocalShas,
        currentTrack: trackRef.current,
        queue: queueRef.current,
        policy,
      });
      for (const issue of plan.issues) {
        if (!readyIdsRef.current.has(issue.trackId) && !failedIdsRef.current.has(issue.trackId)) {
          logDiagnostic('download', `Manifest comparison: ${issue.message}`, issue.trackId);
          updateReadiness(issue.trackId, {
            state: 'error',
            progress: 0,
            error: issue.message,
          });
        }
      }

      const eligible = plan.prefetch.filter(
        (item) => !readyIdsRef.current.has(item.id) && !failedIdsRef.current.has(item.id),
      );
      if (eligible.length === 0 || currentLoadingRef.current) return;

      let cursor = 0;
      const worker = async () => {
        while (gen === prefetchGenRef.current && mountedRef.current && !endedRef.current) {
          if (currentLoadingRef.current) return;
          const next = eligible[cursor];
          cursor += 1;
          if (!next) return;
          if (readyIdsRef.current.has(next.id) || failedIdsRef.current.has(next.id)) continue;

          const controller = new AbortController();
          prefetchControllersRef.current.set(next.id, controller);
          updateReadiness(next.id, { state: 'downloading', progress: 0 });
          logDiagnostic('download', `Background download for "${next.title}"`);
          try {
            await ensureTrackDownloaded(
              next,
              originRef.current,
              trackEndpoint(next.id),
              (progress) => {
                if (gen !== prefetchGenRef.current || controller.signal.aborted) return;
                updateReadiness(next.id, {
                  state: 'downloading',
                  progress: Math.max(0, Math.min(1, progress.ratio)),
                });
              },
              controller.signal,
              {
                traceId: next.sha256,
                onComplete: (report) =>
                  logDiagnostic('transfer', formatTransferMetrics(report)),
              },
            );
            if (controller.signal.aborted || gen !== prefetchGenRef.current) return;
            readyIdsRef.current.add(next.id);
            failedIdsRef.current.delete(next.id);
            updateReadiness(next.id, { state: 'ready', progress: 1 });
            logDiagnostic('download', `Background download ready "${next.title}"`);
          } catch (e) {
            if (controller.signal.aborted || gen !== prefetchGenRef.current) return;
            const detail = describeError(e);
            logDiagnostic('download', `Background download failed for "${next.title}"`, detail);
            failedIdsRef.current.add(next.id);
            updateReadiness(next.id, { state: 'error', progress: 0, error: detail });
          } finally {
            if (prefetchControllersRef.current.get(next.id) === controller) {
              prefetchControllersRef.current.delete(next.id);
            }
          }
        }
      };

      const workerCount = Math.min(PREFETCH_CONCURRENCY, eligible.length);
      const workers: Promise<void>[] = [];
      for (let index = 0; index < workerCount; index += 1) workers.push(worker());
      // `workerCount` is bounded (PREFETCH_CONCURRENCY = 2).
      await Promise.allSettled(workers);
    })();

    prefetchRunRef.current = run;
    const clearRun = () => {
      if (prefetchRunRef.current === run) prefetchRunRef.current = null;
    };
    void run.then(clearRun, clearRun);
  }, [abortPrefetchControllers, updateReadiness]);

  useEffect(() => {
    if (routePrefetchPolicy === undefined) return;
    const normalized = normalizePrefetchPolicy(routePrefetchPolicy);
    if (prefetchPolicyRef.current === normalized) return;
    prefetchPolicyRef.current = normalized;
    logDiagnostic('download', `Prefetch policy set to ${normalized}`);
    beginPrefetch();
  }, [routePrefetchPolicy, beginPrefetch]);

  /**
   * Fetch the host's lightweight SHA-256 manifest (`GET /manifest`). Hosts
   * that pre-date the endpoint return 404; matching then falls back to queue
   * metadata while still refusing filename-based transfers. A valid manifest
   * is authoritative: upcoming entries absent from it are not prefetched.
   */
  const refreshManifest = useCallback(async () => {
    manifestAbortRef.current?.abort();
    const controller = new AbortController();
    manifestAbortRef.current = controller;
    const origin = originRef.current;
    const timer = setTimeout(() => controller.abort(), SESSION_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(`${origin}/manifest`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return;
      const raw = (await response.json()) as unknown;
      const parsed = libraryManifestSchema.safeParse(raw);
      if (!parsed.success) {
        logDiagnostic('download', 'Host manifest was not valid JSON/protocol', origin);
        return;
      }
      if (sessionIdRef.current && parsed.data.sessionId !== sessionIdRef.current) return;
      manifestRef.current = parsed.data;
      logDiagnostic('download', `Host manifest loaded (${parsed.data.tracks.length} tracks)`);
      beginPrefetch();
    } catch {
      // Manifest is an optimization; the session continues with queue metadata.
    } finally {
      clearTimeout(timer);
      if (manifestAbortRef.current === controller) manifestAbortRef.current = null;
    }
  }, [beginPrefetch]);

  const updateQueue = useCallback(
    (tracks: Track[]) => {
      queueRef.current = tracks;
      setQueue(tracks);
      const ids = new Set(tracks.map((item) => item.id));
      for (const id of [...readyIdsRef.current]) {
        if (!ids.has(id)) readyIdsRef.current.delete(id);
      }
      for (const id of [...failedIdsRef.current]) {
        if (!ids.has(id)) failedIdsRef.current.delete(id);
      }
      setQueueReadiness((prev) => {
        const next: Record<string, QueueTrackReadiness> = {};
        for (const item of tracks) {
          if (readyIdsRef.current.has(item.id)) {
            next[item.id] = { state: 'ready', progress: 1 };
          } else if (failedIdsRef.current.has(item.id)) {
            next[item.id] =
              prev[item.id]?.state === 'error'
                ? prev[item.id]!
                : { state: 'error', progress: 0 };
          } else {
            next[item.id] = { state: 'queued', progress: 0 };
          }
        }
        return next;
      });
      // Queue edits restart from the new first-needed track, cancelling any
      // transfer for a track that was removed or is no longer next.
      beginPrefetch();
    },
    [beginPrefetch],
  );

  /* ----------------------------- playback ----------------------------- */

  /**
   * The load fast path trusts the cached file's byte size, so an audio decode
   * or open failure triggers a one-time SHA-256 verification. Only a cached
   * file that is actually corrupt is removed and refetched; a valid file that
   * this phone cannot decode is surfaced as a playback error instead.
   */
  const handlePlaybackFailure = useCallback(
    async (failedTrack: Track, failedUri: string, detail: string) => {
      if (!mountedRef.current || endedRef.current) return;
      const key = `${failedTrack.id}:${failedUri}`;
      if (playbackFailureRef.current === key) return;
      playbackFailureRef.current = key;
      logDiagnostic(
        'download',
        `Playback failed for "${failedTrack.title}"`,
        `${failedUri}: ${detail}`,
      );
      loadedTrackIdRef.current = null;
      localTrackRef.current = null;
      setLocalTrack(null);
      try {
        player.pause();
      } catch {
        // Ignore pause errors while the source is failing.
      }
      let removed = false;
      try {
        removed = await invalidateCorruptCachedTrack(failedTrack);
      } catch (e) {
        logDiagnostic(
          'download',
          `Could not verify cached file for "${failedTrack.title}"`,
          describeError(e),
        );
      }
      if (!mountedRef.current || endedRef.current) return;
      if (removed) {
        playbackFailureRef.current = null;
        logDiagnostic(
          'download',
          `Cached file was corrupt; downloading "${failedTrack.title}" again`,
        );
        loadTrackRef.current(failedTrack);
        return;
      }
      reportError(
        'download',
        `Couldn't play "${failedTrack.title}" on this phone.`,
        `${failedUri}: ${detail}`,
      );
      setPhase('error');
    },
    [player, reportError],
  );

  const loadTrack = useCallback(
    async (nextTrack: Track) => {
      const seq = (loadSeqRef.current += 1);
      // An incoming host state may have queued a resync for this new track
      // right before loadTrack started. Keep it across the download.
      const pendingBefore = pendingApplyRef.current;
      pendingApplyRef.current = null;
      loadedTrackIdRef.current = null;
      currentLoadingRef.current = true;
      currentLoadAbortRef.current?.abort();
      const trackAbort = new AbortController();
      currentLoadAbortRef.current = trackAbort;
      if (seekWaitRef.current) {
        clearInterval(seekWaitRef.current);
        seekWaitRef.current = null;
      }
      try {
        // Stop the previous track right away; the new one may take a moment
        // to transfer over Wi-Fi.
        try {
          player.pause();
        } catch {
          // Ignore pause errors while a previous load is in flight.
        }
        localTrackRef.current = null;
        setLocalTrack(null);
        setDownloadProgress(0);
        setPhase('downloading');
        // The current track outranks queue prefetching; stop the background
        // transfer and wait until its sockets are released.
        await cancelPrefetchAsync();
        if (seq !== loadSeqRef.current || !mountedRef.current || endedRef.current) return;
        const origin = originRef.current;
        const trackUrl = `${origin}${trackEndpoint(nextTrack.id)}`;
        logDiagnostic('download', `Downloading "${nextTrack.title}"`, trackUrl);
        try {
          const local = await ensureTrackDownloaded(
            nextTrack,
            origin,
            trackEndpoint(nextTrack.id),
            (progress) => {
              if (seq === loadSeqRef.current && mountedRef.current && !trackAbort.signal.aborted) {
                setDownloadProgress(progress.ratio);
              }
            },
            trackAbort.signal,
            {
              traceId: nextTrack.sha256,
              onComplete: (report) =>
                logDiagnostic('transfer', formatTransferMetrics(report)),
            },
          );
          if (
            seq !== loadSeqRef.current ||
            !mountedRef.current ||
            endedRef.current ||
            trackAbort.signal.aborted
          ) {
            return;
          }
          logDiagnostic('download', `Ready "${nextTrack.title}"`, local.uri);
          try {
            player.pause();
            player.replace({ uri: local.uri });
            attachLockScreen(player, nextTrack);
            player.setPlaybackRate(1, 'medium');
          } catch (e) {
            void handlePlaybackFailure(nextTrack, local.uri, describeError(e));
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
          if (seq !== loadSeqRef.current || !mountedRef.current || trackAbort.signal.aborted) {
            return;
          }
          const detail = describeError(e);
          logDiagnostic('download', `Download failed for "${nextTrack.title}"`, `${trackUrl}: ${detail}`);
          reportError(
            'download',
            `Couldn't download "${nextTrack.title}" from the host.`,
            `${trackUrl}: ${detail}`,
          );
          setPhase('error');
        }
      } finally {
        if (currentLoadAbortRef.current === trackAbort) currentLoadAbortRef.current = null;
        if (seq === loadSeqRef.current) {
          currentLoadingRef.current = false;
          // Once the current track is ready, prefetch the upcoming queue.
          beginPrefetch();
        }
      }
    },
    [
      beginPrefetch,
      cancelPrefetchAsync,
      controller,
      flushPending,
      handlePlaybackFailure,
      player,
      reportError,
    ],
  );

  useEffect(() => {
    loadTrackRef.current = (track) => {
      void loadTrack(track);
    };
  }, [loadTrack]);

  // Native open/decode failures arrive asynchronously on AudioStatus.error.
  useEffect(() => {
    const message = playerStatus.error;
    if (!message) {
      lastHandledPlayerErrorRef.current = null;
      return;
    }
    if (lastHandledPlayerErrorRef.current === message) return;
    const current = trackRef.current;
    const local = localTrackRef.current;
    if (!current || !local || loadedTrackIdRef.current !== current.id) return;
    lastHandledPlayerErrorRef.current = message;
    void handlePlaybackFailure(current, local.uri, message);
  }, [handlePlaybackFailure, playerStatus.error]);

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
          clearError();
          sessionIdRef.current = message.sessionId;
          setSessionId(message.sessionId);
          hostNameRef.current = message.hostName;
          setHostName(message.hostName);
          setGuests(message.guests);
          updateQueue([]);
          // Kick off the clock burst first so pongs can land while the track loads.
          startBurst(gen, null);
          if (message.track) {
            const changed = trackRef.current?.id !== message.track.id;
            const loaded = loadedTrackIdRef.current === message.track.id;
            if (changed || (!loaded && !currentLoadingRef.current)) {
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
          updateQueue(message.tracks);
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
          logDiagnostic('socket', `Host error (${message.code})`, message.message);
          if (message.code === 'unauthorized' || message.code === 'wrong_session') {
            endedRef.current = true;
            fatalRef.current = true;
            reportError(
              'host',
              'The host rejected this session.',
              `${message.message} (${message.code})`,
            );
            setPhase('error');
            setReconnecting(false);
            clearSessionTimers();
            void releaseGuestTrafficBindingAsync();
          } else {
            reportError('host', message.message, message.message);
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
    [
      applyIncoming,
      clearError,
      clearSessionTimers,
      controller,
      finishBurst,
      loadTrack,
      player,
      reportError,
      startBurst,
      updateQueue,
    ],
  );

  const scheduleReconnect = useCallback(
    (gen: number) => {
      if (endedRef.current || fatalRef.current || gen !== connGenRef.current) return;
      const attempt = reconnectAttemptRef.current;
      const closeInfo = lastSocketCloseRef.current;
      const socketError = lastSocketErrorRef.current;
      const detail = [closeInfo ? `WebSocket closed (${closeInfo})` : '', socketError]
        .filter(Boolean)
        .join('; ');
      if (detail) reportError('unreachable', 'Connection dropped — reconnecting to the host…', detail);
      if (attempt === MAX_RECONNECT_ATTEMPTS) {
        logDiagnostic(
          'socket',
          'Still cannot reach the host; will keep retrying (walk back into range or unlock)',
          detail || 'no socket detail',
        );
      }
      reconnectAttemptRef.current = attempt + 1;
      setReconnecting(true);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      // Keep retrying for as long as the session is alive: a guest can be out
      // of Wi-Fi range for a minute or more and must rejoin automatically.
      const delay = Math.min(4_000, 500 * 2 ** Math.min(attempt, 3));
      reconnectTimerRef.current = setTimeout(() => {
        if (endedRef.current || fatalRef.current) return;
        connectBridge.call(true);
      }, delay);
    },
    [connectBridge, reportError],
  );

  const openSocket = useCallback(
    (gen: number) => {
      const wsUrl = `${originRef.current.replace(/^http/, 'ws')}/ws`;
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch (e) {
        const detail = describeError(e);
        logDiagnostic('socket', `Could not open ${wsUrl}`, detail);
        reportError('unreachable', "Couldn't reach the host.", `Could not open ${wsUrl}: ${detail}`);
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
        lastSocketErrorRef.current = '';
        lastSocketCloseRef.current = '';
        logDiagnostic('socket', 'Control channel open', wsUrl);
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

      ws.onerror = (event) => {
        const detail = (event as { message?: string } | undefined)?.message;
        const message =
          detail || (ws.readyState === 3 ? 'connection failed' : `readyState ${ws.readyState}`);
        lastSocketErrorRef.current = message;
        logDiagnostic('socket', 'WebSocket error', `${wsUrl}: ${message}`);
        // The close handler owns retry logic.
      };

      ws.onclose = (event) => {
        const closeEvent = event as { code?: number; reason?: string; wasClean?: boolean } | undefined;
        const code = typeof closeEvent?.code === 'number' ? closeEvent.code : 0;
        const reason = typeof closeEvent?.reason === 'string' ? closeEvent.reason : '';
        const closeInfo = `code ${code}${reason ? `: ${reason}` : ''}${
          closeEvent?.wasClean === false ? ' (abnormal)' : ''
        }`;
        lastSocketCloseRef.current = closeInfo;
        logDiagnostic(
          'socket',
          `WebSocket closed (${closeInfo})`,
          lastSocketErrorRef.current || wsUrl,
        );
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
    [clearBurstTimers, handleServerMessage, reportError, scheduleReconnect],
  );

  const fetchSessionAt = useCallback(
    async (origin: string, controller: AbortController): Promise<SessionDescriptor> => {
      const timer = setTimeout(() => controller.abort(), SESSION_FETCH_TIMEOUT_MS);
      try {
        let response: Response;
        try {
          response = await fetch(`${origin}/session`, {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
          });
        } catch (e) {
          if ((e as { name?: string } | null)?.name === 'AbortError') {
            throw new GuestConnectFailure(
              'unreachable',
              null,
              `${origin}/session: no answer within ${SESSION_FETCH_TIMEOUT_MS / 1000}s`,
            );
          }
          throw new GuestConnectFailure(
            'unreachable',
            null,
            `${origin}/session: ${describeError(e)}`,
          );
        }
        const text = await response.text();
        if (!response.ok) {
          const snippet = text.trim().replace(/\s+/g, ' ').slice(0, 120);
          throw new GuestConnectFailure(
            'host',
            response.status,
            `${origin}/session: HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
          );
        }
        let raw: unknown;
        try {
          raw = JSON.parse(text) as unknown;
        } catch {
          throw new GuestConnectFailure(
            'host',
            null,
            `${origin}/session: response was not valid JSON`,
          );
        }
        // The HTTP descriptor is wire data too; validate it before trusting it.
        const parsed = sessionDescriptorSchema.safeParse(raw);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          throw new GuestConnectFailure(
            'host',
            null,
            `${origin}/session: unexpected response${issue ? ` (${issue.path.join('.') || 'root'}: ${issue.message})` : ''}`,
          );
        }
        return parsed.data;
      } finally {
        clearTimeout(timer);
      }
    },
    [],
  );

  const resolveSession = useCallback(async (): Promise<{ origin: string; info: SessionDescriptor }> => {
    const all = originsRef.current.length > 0 ? originsRef.current : [fallbackBaseUrl];
    const current = originRef.current;
    const ordered = all.includes(current) ? [current, ...all.filter((origin) => origin !== current)] : all;
    return new Promise((resolve, reject) => {
      const controllers = ordered.map(() => new AbortController());
      const failures: (GuestConnectFailure | undefined)[] = [];
      let pending = ordered.length;
      let settled = false;
      ordered.forEach((origin, index) => {
        void fetchSessionAt(origin, controllers[index] as AbortController)
          .then((info) => {
            if (settled) return;
            settled = true;
            for (const controller of controllers) {
              try {
                controller.abort();
              } catch {
                // Ignore.
              }
            }
            originRef.current = origin;
            resolve({ origin, info });
          })
          .catch((error: unknown) => {
            failures[index] =
              error instanceof GuestConnectFailure
                ? error
                : new GuestConnectFailure(
                    'unreachable',
                    null,
                    `${origin}/session: ${describeError(error)}`,
                  );
            pending -= 1;
            if (settled || pending > 0) return;
            settled = true;
            const list = failures.filter(
              (item): item is GuestConnectFailure => item !== undefined,
            );
            const chosen = list.find((item) => item.kind === 'host') ?? list[0];
            reject(
              new GuestConnectFailure(
                chosen?.kind ?? 'unreachable',
                chosen?.status ?? null,
                list.map((item) => item.detail).join('; '),
              ),
            );
          });
      });
    });
  }, [fallbackBaseUrl, fetchSessionAt]);

  const connect = useCallback(
    async (isReconnect: boolean) => {
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const gen = (connGenRef.current += 1);
      if (!isReconnect) {
        setPhase('connecting');
        clearError();
        setReconnecting(false);
      }
      try {
        const hostCandidates = originsRef.current.map(originHost);
        // On Android, pin guest traffic to the Wi-Fi network matching the host
        // instead of letting the OS prefer mobile data while the hotspot has
        // no internet. Failure is non-fatal.
        await bindGuestTrafficToWifiAsync(hostCandidates);
        if (gen !== connGenRef.current || endedRef.current) return;
        const { info } = await resolveSession();
        if (gen !== connGenRef.current || endedRef.current) return;
        if (routeSessionId && info.id !== routeSessionId) {
          logDiagnostic(
            'session',
            'Host is serving a different session than the link expected',
            `expected ${routeSessionId}, got ${info.id} from ${originRef.current}`,
          );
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
        void refreshManifest();
      } catch (e) {
        const failure =
          e instanceof GuestConnectFailure
            ? e
            : new GuestConnectFailure('unreachable', null, describeError(e));
        const detail = failure.detail;
        logDiagnostic(
          'session',
          isReconnect ? 'Reconnect could not reach the host' : 'Join could not reach the host',
          detail,
        );
        if (gen !== connGenRef.current || endedRef.current) return;
        if (isReconnect) {
          reportError('unreachable', 'Reconnecting could not reach the host.', detail);
          scheduleReconnect(gen);
        } else {
          setPhase('error');
          if (failure.kind === 'host') {
            reportError(
              'host',
              failure.status !== null
                ? `The host returned an error (HTTP ${failure.status}).`
                : 'The host returned a response JamSync could not read.',
              detail,
            );
          } else {
            reportError('unreachable', "Couldn't reach the host on this network.", detail);
          }
        }
      }
    },
    [
      clearError,
      host,
      openSocket,
      port,
      refreshManifest,
      reportError,
      resolveSession,
      routeHostName,
      routeSessionId,
      routeToken,
      scheduleReconnect,
    ],
  );

  useEffect(() => {
    connectBridge.update(connect);
  }, [connect, connectBridge]);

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
        const [guestId, name, savedDelay] = await Promise.all([
          getOrCreateGuestId(),
          getDisplayName(),
          getSetting('guestOutputDelayMs'),
        ]);
        if (!alive) return;
        guestIdRef.current = guestId;
        setSelfId(guestId);
        displayNameRef.current = name.trim() || 'Music lover';
        const delay = quantizeOutputDelayMs(
          savedDelay === null ? OUTPUT_DELAY.defaultMs : Number(savedDelay),
        );
        outputDelayMsRef.current = delay;
        setOutputDelayMsState(delay);
        controller.setOutputDelayMs(delay);
        await connect(false);
      } catch (e) {
        if (!alive) return;
        reportError('other', "Couldn't start the session.", describeError(e));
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
        const target = positionAtHostTimeWithOutputDelay(
          playback,
          hostNow,
          outputDelayMsRef.current,
          trackRef.current?.durationMs,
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
      prefetchGenRef.current += 1;
      abortPrefetchControllers(false);
      manifestAbortRef.current?.abort();
      manifestAbortRef.current = null;
      currentLoadAbortRef.current?.abort();
      currentLoadAbortRef.current = null;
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
        setReconnecting(true);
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
    playbackFailureRef.current = null;
    lastHandledPlayerErrorRef.current = null;
    clearError();
    setEndedReason(null);
    setReconnecting(false);
    const current = trackRef.current;
    if (current && localTrackRef.current?.id !== current.id) {
      // The previous failure happened while fetching or opening the track.
      void loadTrack(current);
    } else {
      setPhase('connecting');
    }
    connectBridge.call(false);
  }, [clearError, connectBridge, loadTrack]);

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

  const setOutputDelayMs = useCallback(
    (delayMs: number) => {
      const next = quantizeOutputDelayMs(delayMs);
      outputDelayMsRef.current = next;
      setOutputDelayMsState(next);
      controller.setOutputDelayMs(next);
      // Persisted as a device preference. expo-audio exposes no reliable
      // active-output/route identity, so we cannot key this per headset.
      void setSetting('guestOutputDelayMs', String(next)).catch(() => undefined);
      const playback = hostStateRef.current;
      if (
        playback &&
        loadedTrackIdRef.current === playback.trackId &&
        controller.getOffsetMs() !== null
      ) {
        // One correction to the new target; no host ping burst or reconnect.
        controller.forceResync('manual', player.currentTime * 1000, Date.now());
      }
    },
    [controller, player],
  );

  const effectivePosition = hostState && !hostState.playing ? hostState.positionMs : positionMs;
  const effectivePlaying = hostState?.playing ?? playing;

  return {
    phase,
    reconnecting,
    error,
    errorKind,
    errorDetail,
    endedReason,
    hostName,
    selfId,
    sessionId,
    track,
    localTrack,
    hostState,
    queue,
    queueReadiness,
    guests,
    sync,
    downloadProgress,
    outputDelayMs,
    positionMs: effectivePosition,
    playing: effectivePlaying,
    suggestResult,
    leave,
    retry,
    requestResync,
    suggest,
    clearSuggestResult,
    setOutputDelayMs,
  };
}

/* -------------------------------------------------------------------------- */
/* Module helpers                                                             */
/* -------------------------------------------------------------------------- */

function parseServer(raw: unknown): ServerMessage | null {
  const parsed = parseServerMessage(raw);
  return parsed.ok ? parsed.value : null;
}

function buildOrigins(host: string, port: number, hosts?: string[]): string[] {
  const names: string[] = [];
  for (const value of [...(hosts ?? []), host]) {
    const clean = value.trim();
    if (clean && !names.includes(clean)) names.push(clean);
  }
  return names.map((name) => `http://${name}:${port}`);
}

function originHost(origin: string): string {
  return origin.replace(/^https?:\/\//, '').replace(/:\d+$/, '');
}

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

import {
  clearJoinHistory,
  getDisplayName,
  getSetting,
  initDatabase,
  listJoinHistory,
  listTracks,
  setDisplayName as persistDisplayName,
  setSetting,
  type JoinHistoryEntry,
  type StoredTrack,
} from '@/lib/db';
import { configureAudio } from '@/lib/audio';
import { logDiagnostic } from '@/lib/diagnostics';
import { reconcileLibraryStorage } from '@/lib/files';
import {
  importTrackDetailed,
  removeTrack as removeStoredTrack,
  queueDurationProbe,
  subscribeLibraryUpdates,
  updateTrackMetadata,
} from '@/lib/library';
import {
  runImportBatch,
  type ImportBatchResult,
  type ImportProgressSnapshot,
  type ImportSource,
} from '@/lib/importQueue';
import {
  DEFAULT_PREFETCH_POLICY,
  normalizePrefetchPolicy,
  type PrefetchPolicy,
} from '@/lib/manifestSync';

interface AppContextValue {
  ready: boolean;
  displayName: string;
  setDisplayName: (name: string) => Promise<void>;
  tracks: StoredTrack[];
  recent: JoinHistoryEntry[];
  prefetchPolicy: PrefetchPolicy;
  setPrefetchPolicy: (policy: PrefetchPolicy) => Promise<void>;
  refresh: () => Promise<void>;
  refreshRecent: () => Promise<void>;
  importAudio: (uri: string, name?: string) => Promise<StoredTrack>;
  importFiles: (
    sources: readonly ImportSource[],
    options?: {
      concurrency?: number;
      signal?: AbortSignal;
      onProgress?: (snapshot: ImportProgressSnapshot) => void;
    },
  ) => Promise<ImportBatchResult<StoredTrack>>;
  removeAudio: (track: StoredTrack) => Promise<void>;
  editTrack: (id: string, patch: { title?: string; artist?: string }) => Promise<void>;
  clearRecent: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [displayName, setDisplayNameState] = useState('');
  const [tracks, setTracks] = useState<StoredTrack[]>([]);
  const [recent, setRecent] = useState<JoinHistoryEntry[]>([]);
  const [prefetchPolicy, setPrefetchPolicyState] = useState<PrefetchPolicy>(
    DEFAULT_PREFETCH_POLICY,
  );

  const refresh = useCallback(async () => {
    setTracks(await listTracks());
    setRecent(await listJoinHistory());
  }, []);

  const refreshRecent = useCallback(async () => {
    setRecent(await listJoinHistory());
  }, []);

  // Storage/background-probe/download updates are emitted as tracks change.
  useEffect(
    () =>
      subscribeLibraryUpdates((track) => {
        setTracks((previous) => {
          const index = previous.findIndex((item) => item.id === track.id);
          if (index >= 0) {
            const next = [...previous];
            next[index] = track;
            return next;
          }
          return [track, ...previous];
        });
      }),
    [],
  );

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        await initDatabase();
        await configureAudio();
        const [name, loadedTracks, loadedRecent, savedPrefetchPolicy] = await Promise.all([
          getDisplayName(),
          listTracks(),
          listJoinHistory(),
          getSetting('prefetchPolicy'),
        ]);
        const reconciliation = await reconcileLibraryStorage(
          loadedTracks.map((track) => track.uri),
        );
        if (
          reconciliation.restoredBackups > 0 ||
          reconciliation.unregisteredFiles.length > 0 ||
          reconciliation.unresolvedFiles.length > 0
        ) {
          logDiagnostic(
            'library',
            'Startup reconciliation completed with items needing attention',
            {
              restoredBackups: reconciliation.restoredBackups,
              unregisteredFiles: reconciliation.unregisteredFiles.length,
              unresolvedFiles: reconciliation.unresolvedFiles.length,
            },
          );
        }
        if (!alive) return;
        setDisplayNameState(name);
        setTracks(loadedTracks);
        setRecent(loadedRecent);
        setPrefetchPolicyState(normalizePrefetchPolicy(savedPrefetchPolicy));
        // Fill in durations for tracks imported by older builds or whose
        // background probe timed out, without blocking app startup.
        for (const track of loadedTracks) {
          if (track.durationMs <= 0) queueDurationProbe(track);
        }
      } catch (error) {
        console.warn('JamSync init failed', error);
      } finally {
        if (alive) setReady(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const setDisplayName = useCallback(async (name: string) => {
    const clean = name.trim().slice(0, 40);
    await persistDisplayName(clean);
    setDisplayNameState(clean);
  }, []);

  const setPrefetchPolicy = useCallback(async (policy: PrefetchPolicy) => {
    const normalized = normalizePrefetchPolicy(policy);
    await setSetting('prefetchPolicy', normalized);
    setPrefetchPolicyState(normalized);
  }, []);

  const importAudio = useCallback(async (uri: string, name?: string) => {
    const result = await importTrackDetailed(uri, name);
    return result.track;
  }, []);

  const importFiles = useCallback<
    AppContextValue['importFiles']
  >(async (sources, options = {}) => {
    const { concurrency, signal, onProgress } = options;
    const result = await runImportBatch<StoredTrack>(
      sources,
      (item, context) =>
        importTrackDetailed(item.uri, item.name, {
          ...(context.signal ? { signal: context.signal } : {}),
          onPhase: context.onPhase,
        }),
      {
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(signal ? { signal } : {}),
        ...(onProgress ? { onProgress } : {}),
      },
    );
    // One library read after the whole batch instead of one per imported file.
    setTracks(await listTracks());
    return result;
  }, []);

  const removeAudio = useCallback(async (track: StoredTrack) => {
    await removeStoredTrack(track);
    setTracks((previous) => previous.filter((item) => item.id !== track.id));
  }, []);

  const editTrack = useCallback(
    async (id: string, patch: { title?: string; artist?: string }) => {
      await updateTrackMetadata(id, patch);
    },
    [],
  );

  const clearRecent = useCallback(async () => {
    await clearJoinHistory();
    setRecent([]);
  }, []);

  const value = useMemo<AppContextValue>(
    () => ({
      ready,
      displayName,
      setDisplayName,
      tracks,
      recent,
      prefetchPolicy,
      setPrefetchPolicy,
      refresh,
      refreshRecent,
      importAudio,
      importFiles,
      removeAudio,
      editTrack,
      clearRecent,
    }),
    [
      ready,
      displayName,
      setDisplayName,
      tracks,
      recent,
      prefetchPolicy,
      setPrefetchPolicy,
      refresh,
      refreshRecent,
      importAudio,
      importFiles,
      removeAudio,
      editTrack,
      clearRecent,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp must be used inside AppProvider');
  return value;
}

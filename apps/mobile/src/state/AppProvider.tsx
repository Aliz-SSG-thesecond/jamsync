import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

import {
  clearJoinHistory,
  getDisplayName,
  initDatabase,
  listJoinHistory,
  listTracks,
  setDisplayName as persistDisplayName,
  updateTrack as persistTrackMetadata,
  type JoinHistoryEntry,
  type StoredTrack,
} from '@/lib/db';
import { configureAudio } from '@/lib/audio';
import { importTrack, removeTrack as removeStoredTrack } from '@/lib/library';

interface AppContextValue {
  ready: boolean;
  displayName: string;
  setDisplayName: (name: string) => Promise<void>;
  tracks: StoredTrack[];
  recent: JoinHistoryEntry[];
  refresh: () => Promise<void>;
  refreshRecent: () => Promise<void>;
  importAudio: (uri: string, name?: string) => Promise<StoredTrack>;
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

  const refresh = useCallback(async () => {
    setTracks(await listTracks());
    setRecent(await listJoinHistory());
  }, []);

  const refreshRecent = useCallback(async () => {
    setRecent(await listJoinHistory());
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        await initDatabase();
        await configureAudio();
        const [name, loadedTracks, loadedRecent] = await Promise.all([
          getDisplayName(),
          listTracks(),
          listJoinHistory(),
        ]);
        if (!alive) return;
        setDisplayNameState(name);
        setTracks(loadedTracks);
        setRecent(loadedRecent);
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

  const importAudio = useCallback(async (uri: string, name?: string) => {
    const stored = await importTrack(uri, name);
    setTracks(await listTracks());
    return stored;
  }, []);

  const removeAudio = useCallback(async (track: StoredTrack) => {
    await removeStoredTrack(track);
    setTracks(await listTracks());
  }, []);

  const editTrack = useCallback(
    async (id: string, patch: { title?: string; artist?: string }) => {
      await persistTrackMetadata(id, patch);
      setTracks(await listTracks());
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
      refresh,
      refreshRecent,
      importAudio,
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
      refresh,
      refreshRecent,
      importAudio,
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

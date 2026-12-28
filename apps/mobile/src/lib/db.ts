import * as SQLite from 'expo-sqlite';

import type { Track } from '@jamsync/core';

export interface StoredTrack extends Track {
  uri: string;
  source: 'import' | 'download';
}

type TrackRow = {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration_ms: number;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  artwork_color: string;
  added_at: number;
  uri: string;
  source: string;
};

let databasePromise: Promise<SQLite.SQLiteDatabase> | null = null;

interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Append-only schema history. Version 0 is the unreleased pre-migration
 * layout (which the first migration reproduces idempotently), so existing
 * installs upgrade in place without losing library rows.
 */
const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial library, settings and join history',
    sql: `
      CREATE TABLE IF NOT EXISTS tracks (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL DEFAULT '',
        album TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        mime_type TEXT NOT NULL DEFAULT 'audio/mpeg',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL,
        artwork_color TEXT NOT NULL DEFAULT '#D6FF3F',
        added_at INTEGER NOT NULL DEFAULT 0,
        uri TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'import'
      );
      CREATE INDEX IF NOT EXISTS tracks_sha ON tracks (sha256);
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS join_history (
        id TEXT PRIMARY KEY NOT NULL,
        host_name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        track_title TEXT
      );
    `,
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

/** Minimal database surface needed by migrations; mockable for tests. */
export interface MigrationDatabase {
  getFirstAsync<T>(source: string, ...params: (string | number | null)[]): Promise<T | null>;
  execAsync(source: string): Promise<void>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

export async function migrateDatabase(
  db: MigrationDatabase,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<void> {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  let current = row?.user_version ?? 0;
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    await db.withTransactionAsync(async () => {
      await db.execAsync(migration.sql);
      await db.execAsync(`PRAGMA user_version = ${migration.version}`);
    });
    current = migration.version;
  }
}

async function migrate(db: SQLite.SQLiteDatabase): Promise<void> {
  await migrateDatabase(db as unknown as MigrationDatabase);
}

async function open(): Promise<SQLite.SQLiteDatabase> {
  if (!databasePromise) {
    databasePromise = (async () => {
      const db = await SQLite.openDatabaseAsync('jamsync.db');
      await db.execAsync(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
      `);
      await migrate(db);
      return db;
    })().catch((error) => {
      databasePromise = null;
      throw error;
    });
  }
  return databasePromise;
}

export async function initDatabase(): Promise<void> {
  await open();
}

function rowToTrack(row: TrackRow): StoredTrack {
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    album: row.album,
    durationMs: row.duration_ms,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    artworkColor: row.artwork_color,
    addedAt: row.added_at,
    uri: row.uri,
    source: row.source === 'download' ? 'download' : 'import',
  };
}

export async function listTracks(): Promise<StoredTrack[]> {
  const db = await open();
  const rows = await db.getAllAsync<TrackRow>(
    'SELECT * FROM tracks ORDER BY added_at DESC, title COLLATE NOCASE ASC',
  );
  return rows.map(rowToTrack);
}

export async function getTrack(id: string): Promise<StoredTrack | null> {
  const db = await open();
  const row = await db.getFirstAsync<TrackRow>('SELECT * FROM tracks WHERE id = ?', id);
  return row ? rowToTrack(row) : null;
}

export async function getTrackBySha(sha256: string): Promise<StoredTrack | null> {
  const db = await open();
  const row = await db.getFirstAsync<TrackRow>(
    'SELECT * FROM tracks WHERE sha256 = ? ORDER BY added_at ASC LIMIT 1',
    sha256,
  );
  return row ? rowToTrack(row) : null;
}

export async function insertTrack(
  track: Track,
  uri: string,
  source: 'import' | 'download',
): Promise<StoredTrack> {
  const db = await open();
  const addedAt = track.addedAt || Date.now();
  await db.runAsync(
    `INSERT OR REPLACE INTO tracks
      (id, title, artist, album, duration_ms, mime_type, size_bytes, sha256, artwork_color, added_at, uri, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    track.id,
    track.title,
    track.artist,
    track.album,
    track.durationMs,
    track.mimeType,
    track.sizeBytes,
    track.sha256,
    track.artworkColor,
    addedAt,
    uri,
    source,
  );
  // The row values are known after the write; avoid a second bridge round-trip
  // to SELECT the track we just inserted.
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationMs: track.durationMs,
    mimeType: track.mimeType,
    sizeBytes: track.sizeBytes,
    sha256: track.sha256,
    artworkColor: track.artworkColor,
    addedAt,
    uri,
    source,
  };
}

export async function updateTrack(
  id: string,
  patch: { title?: string; artist?: string },
): Promise<void> {
  const db = await open();
  if (patch.title !== undefined) {
    await db.runAsync('UPDATE tracks SET title = ? WHERE id = ?', patch.title.trim(), id);
  }
  if (patch.artist !== undefined) {
    await db.runAsync('UPDATE tracks SET artist = ? WHERE id = ?', patch.artist.trim(), id);
  }
}

export async function updateTrackDuration(id: string, durationMs: number): Promise<void> {
  const db = await open();
  await db.runAsync(
    'UPDATE tracks SET duration_ms = ? WHERE id = ?',
    Math.max(0, Math.round(durationMs)),
    id,
  );
}

/** Lowercase SHA-256 digests of the local library, for manifest comparison. */
export async function listTrackSha256s(): Promise<string[]> {
  const db = await open();
  const rows = await db.getAllAsync<{ sha256: string }>('SELECT sha256 FROM tracks');
  return rows.map((row) => row.sha256.toLowerCase());
}

export async function removeTrack(id: string): Promise<void> {
  const db = await open();
  await db.runAsync('DELETE FROM tracks WHERE id = ?', id);
}

export async function getSetting(key: string): Promise<string | null> {
  const db = await open();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM settings WHERE key = ?',
    key,
  );
  return row?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const db = await open();
  await db.runAsync(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    value,
  );
}

export async function getDisplayName(): Promise<string> {
  return (await getSetting('displayName')) ?? '';
}

export async function setDisplayName(name: string): Promise<void> {
  await setSetting('displayName', name.trim().slice(0, 40));
}

export interface JoinHistoryEntry {
  id: string;
  hostName: string;
  host: string;
  port: number;
  sessionId: string;
  joinedAt: number;
  trackTitle: string | null;
}

export async function recordJoin(entry: Omit<JoinHistoryEntry, 'joinedAt'>): Promise<void> {
  const db = await open();
  await db.runAsync(
    `INSERT OR REPLACE INTO join_history (id, host_name, host, port, session_id, joined_at, track_title)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    entry.id,
    entry.hostName,
    entry.host,
    entry.port,
    entry.sessionId,
    Date.now(),
    entry.trackTitle,
  );
  await db.runAsync(
    `DELETE FROM join_history WHERE id NOT IN (SELECT id FROM join_history ORDER BY joined_at DESC LIMIT 8)`,
  );
}

export async function listJoinHistory(): Promise<JoinHistoryEntry[]> {
  const db = await open();
  const rows = await db.getAllAsync<{
    id: string;
    host_name: string;
    host: string;
    port: number;
    session_id: string;
    joined_at: number;
    track_title: string | null;
  }>('SELECT * FROM join_history ORDER BY joined_at DESC LIMIT 5');
  return rows.map((row) => ({
    id: row.id,
    hostName: row.host_name,
    host: row.host,
    port: row.port,
    sessionId: row.session_id,
    joinedAt: row.joined_at,
    trackTitle: row.track_title,
  }));
}

export async function clearJoinHistory(): Promise<void> {
  const db = await open();
  await db.runAsync('DELETE FROM join_history');
}

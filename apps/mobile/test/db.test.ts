import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-sqlite', () => ({
  openDatabaseAsync: vi.fn(),
}));

import { migrateDatabase, type MigrationDatabase } from '../src/lib/db';

function adapter(db: DatabaseSync): MigrationDatabase {
  return {
    async getFirstAsync<T>(
      source: string,
      ...params: (string | number | null)[]
    ): Promise<T | null> {
      const row = db.prepare(source).get(...params);
      return (row as T | undefined) ?? null;
    },
    async execAsync(source: string): Promise<void> {
      db.exec(source);
    },
    async withTransactionAsync(task: () => Promise<void>): Promise<void> {
      db.exec('BEGIN IMMEDIATE');
      try {
        await task();
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Preserve the migration error if rollback itself fails.
        }
        throw error;
      }
    },
  };
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  return row.user_version;
}

function schemaNames(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
}

const OLD_SCHEMA = `
  CREATE TABLE tracks (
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
  CREATE INDEX tracks_sha ON tracks (sha256);
  CREATE TABLE settings (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  );
  CREATE TABLE join_history (
    id TEXT PRIMARY KEY NOT NULL,
    host_name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    track_title TEXT
  );
`;

function seedOldDatabase(db: DatabaseSync): void {
  db.exec(OLD_SCHEMA);
  db.prepare(
    `INSERT INTO tracks
      (id, title, artist, album, duration_ms, mime_type, size_bytes, sha256, artwork_color, added_at, uri, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'old-track',
    'Old Song',
    'Old Artist',
    'Old Album',
    12345,
    'audio/mpeg',
    2048,
    'a'.repeat(64),
    '#123456',
    123,
    'file:///old.mp3',
    'download',
  );
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('displayName', 'Ari');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('guestOutputDelayMs', '40');
  db.prepare(
    `INSERT INTO join_history
      (id, host_name, host, port, session_id, joined_at, track_title)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run('j1', 'Host', '192.168.1.2', 41234, 's1', 456, 'Old Song');
}

describe('database migrations', () => {
  it('upgrades a populated old-schema database in place and keeps its data', async () => {
    const db = new DatabaseSync(':memory:');
    seedOldDatabase(db);
    expect(userVersion(db)).toBe(0);

    await migrateDatabase(adapter(db));

    expect(userVersion(db)).toBe(1);
    expect(schemaNames(db)).toEqual(
      expect.arrayContaining(['tracks', 'settings', 'join_history', 'tracks_sha']),
    );
    const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get('old-track') as Record<
      string,
      unknown
    >;
    expect(track).toMatchObject({
      title: 'Old Song',
      artist: 'Old Artist',
      album: 'Old Album',
      duration_ms: 12345,
      size_bytes: 2048,
      sha256: 'a'.repeat(64),
      artwork_color: '#123456',
      added_at: 123,
      uri: 'file:///old.mp3',
      source: 'download',
    });
    const settings = db
      .prepare('SELECT key, value FROM settings ORDER BY key')
      .all() as { key: string; value: string }[];
    expect(settings.map((row) => ({ ...row }))).toEqual([
      { key: 'displayName', value: 'Ari' },
      { key: 'guestOutputDelayMs', value: '40' },
    ]);
    const join = db.prepare('SELECT * FROM join_history WHERE id = ?').get('j1') as Record<
      string,
      unknown
    >;
    expect(join).toMatchObject({
      host_name: 'Host',
      host: '192.168.1.2',
      port: 41234,
      session_id: 's1',
      joined_at: 456,
      track_title: 'Old Song',
    });
    const indexes = db.prepare('PRAGMA index_list(tracks)').all() as { name: string }[];
    expect(indexes.map((index) => index.name)).toContain('tracks_sha');
  });

  it('is idempotent when run again on an up-to-date database', async () => {
    const db = new DatabaseSync(':memory:');
    seedOldDatabase(db);
    await migrateDatabase(adapter(db));
    await migrateDatabase(adapter(db));

    expect(userVersion(db)).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS count FROM tracks').get() as { count: number }).count).toBe(
      1,
    );
    expect(
      (db.prepare('SELECT COUNT(*) AS count FROM settings').get() as { count: number }).count,
    ).toBe(2);
    expect(
      (db.prepare('SELECT COUNT(*) AS count FROM join_history').get() as { count: number }).count,
    ).toBe(1);
  });

  it('rolls back a partially applied failed migration and can retry after fixing the conflict', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE tracks_sha (conflict TEXT)');

    await expect(migrateDatabase(adapter(db))).rejects.toThrow(/tracks_sha/);
    expect(userVersion(db)).toBe(0);
    const afterFailure = schemaNames(db);
    expect(afterFailure).not.toContain('tracks');
    expect(afterFailure).not.toContain('settings');
    expect(afterFailure).not.toContain('join_history');
    expect(afterFailure).toContain('tracks_sha');

    db.exec('DROP TABLE tracks_sha');
    await migrateDatabase(adapter(db));
    expect(userVersion(db)).toBe(1);
    expect(schemaNames(db)).toEqual(
      expect.arrayContaining(['tracks', 'settings', 'join_history', 'tracks_sha']),
    );
  });

  it('preserves rows from an old database when a failed upgrade is rolled back', async () => {
    const db = new DatabaseSync(':memory:');
    seedOldDatabase(db);
    db.exec('DROP INDEX tracks_sha');
    db.exec('CREATE TABLE tracks_sha (conflict TEXT)');

    await expect(migrateDatabase(adapter(db))).rejects.toThrow(/tracks_sha/);
    expect(userVersion(db)).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS count FROM tracks').get() as { count: number }).count).toBe(
      1,
    );
    expect(
      (db.prepare('SELECT value FROM settings WHERE key = ?').get('displayName') as {
        value: string;
      }).value,
    ).toBe('Ari');

    db.exec('DROP TABLE tracks_sha');
    await migrateDatabase(adapter(db));
    expect(userVersion(db)).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS count FROM tracks').get() as { count: number }).count).toBe(
      1,
    );
    const indexes = db.prepare('PRAGMA index_list(tracks)').all() as { name: string }[];
    expect(indexes.map((index) => index.name)).toContain('tracks_sha');
  });
});

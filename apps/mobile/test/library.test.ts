import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Track } from '@jamsync/core';

const dbState = vi.hoisted(() => ({
  tracks: new Map<string, unknown>(),
  inserts: [] as unknown[],
  events: [] as string[],
}));

type TestStoredTrack = Track & {
  uri: string;
  source: 'import' | 'download';
};

vi.mock('expo-audio', () => ({
  createAudioPlayer: vi.fn(() => {
    throw new Error('audio is unavailable in unit tests');
  }),
}));

vi.mock('expo-crypto', () => ({
  randomUUID: () => '00000000-0000-4000-8000-000000000000',
}));

vi.mock('expo/fetch', async () => {
  const helper = await import('./helpers/fakeExpoFileSystem');
  return {
    fetch: (...args: Parameters<typeof helper.expoFetchModule.fetch>) =>
      helper.expoFetchModule.fetch(...args),
  };
});

vi.mock('expo-file-system', async () => {
  const helper = await import('./helpers/fakeExpoFileSystem');
  return {
    File: helper.expoFileSystemModule.File,
    FileMode: helper.expoFileSystemModule.FileMode,
  };
});

vi.mock('expo-file-system/legacy', async () => {
  const helper = await import('./helpers/fakeExpoFileSystem');
  return helper.expoFileSystemLegacyModule;
});

vi.mock('expo', async () => {
  const helper = await import('./helpers/fakeExpoFileSystem');
  return {
    requireOptionalNativeModule: (name: string) =>
      helper.expoModule.requireOptionalNativeModule(name),
  };
});

vi.mock('../src/lib/db', () => ({
  getTrack: vi.fn(async (id: string) => dbState.tracks.get(id) ?? null),
  getTrackBySha: vi.fn(async (sha256: string) => {
    for (const value of dbState.tracks.values()) {
      const track = value as TestStoredTrack;
      if (track.sha256 === sha256) return track;
    }
    return null;
  }),
  insertTrack: vi.fn(
    async (track: Track, uri: string, source: 'import' | 'download'): Promise<TestStoredTrack> => {
      const stored: TestStoredTrack = { ...track, uri, source };
      dbState.tracks.set(track.id, stored);
      dbState.inserts.push(stored);
      dbState.events.push('insert');
      return stored;
    },
  ),
  listTracks: vi.fn(async () => [...dbState.tracks.values()]),
  removeTrack: vi.fn(async (id: string) => {
    dbState.tracks.delete(id);
  }),
  updateTrack: vi.fn(async () => undefined),
  updateTrackDuration: vi.fn(async () => undefined),
}));

import {
  ensureTrackDownloaded,
  importTrackDetailed,
  subscribeLibraryUpdates,
} from '../src/lib/library';
import type { TransferMetricsSnapshot } from '../src/lib/transferMetrics';
import { fakeFs, tracksDirectory } from './helpers/fakeExpoFileSystem';

const CHUNK = 1024 * 1024;

function bytes(length: number, offset = 17): Uint8Array {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = (index + offset) % 251;
  }
  return out;
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function expectBytes(actual: Uint8Array | null, expected: Uint8Array): void {
  expect(actual).not.toBeNull();
  expect(Buffer.from(actual as Uint8Array).equals(Buffer.from(expected))).toBe(true);
}

function streamResponse(options: {
  status?: number;
  headers?: Record<string, string>;
  chunks?: Uint8Array[];
}) {
  const chunks = options.chunks ?? [];
  let index = 0;
  return {
    status: options.status ?? 200,
    headers: {
      get(name: string) {
        const key = Object.keys(options.headers ?? {}).find(
          (candidate) => candidate.toLowerCase() === name.toLowerCase(),
        );
        return key ? (options.headers?.[key] ?? null) : null;
      },
    },
    body: {
      getReader: () => ({
        async read() {
          if (index < chunks.length) {
            return { done: false as const, value: chunks[index++] };
          }
          return { done: true as const };
        },
        async cancel() {},
        releaseLock() {},
      }),
      async cancel() {},
    },
  };
}

function hostTrack(data: Uint8Array, overrides: Partial<Track> = {}): Track {
  const digest = sha256(data);
  return {
    id: digest,
    title: 'Host Song',
    artist: 'Host Artist',
    album: '',
    durationMs: 180_000,
    mimeType: 'audio/mpeg',
    sizeBytes: data.byteLength,
    sha256: digest,
    artworkColor: '#D6FF3F',
    addedAt: 123,
    ...overrides,
  };
}

function makeStored(track: Track, uri: string, source: 'import' | 'download'): TestStoredTrack {
  return { ...track, uri, source };
}

beforeEach(() => {
  fakeFs.reset();
  dbState.tracks.clear();
  dbState.inserts.length = 0;
  dbState.events.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('import pipeline', () => {
  it('fingerprints and copies through single-pass staging, saves and cleans the picker cache copy', async () => {
    const data = bytes(CHUNK + 500_000, 5);
    const digest = sha256(data);
    const sourceUri = 'file:///cache/picked/Artist - Song.mp3';
    fakeFs.putFile(sourceUri, data);
    const phases: string[] = [];

    const result = await importTrackDetailed(sourceUri, 'Artist - Song.mp3', {
      onPhase: (phase) => phases.push(phase),
    });

    const destination = `${tracksDirectory}${digest}.mp3`;
    expect(result.duplicate).toBe(false);
    expect(result.track).toMatchObject({
      id: digest,
      title: 'Song',
      artist: 'Artist',
      uri: destination,
      source: 'import',
      sizeBytes: data.byteLength,
    });
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.getFile(sourceUri)).toBeNull();
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeWriteBytes).toBe(0);
    expect(dbState.inserts).toHaveLength(1);
    expect(phases).not.toContain('hashing');
    expect(phases).toContain('copying');
    expect(phases).toContain('saving');
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
  });

  it('streams a duplicate to temporary staging, verifies existing content and removes staging', async () => {
    const data = bytes(200_000, 11);
    const digest = sha256(data);
    const sourceUri = 'file:///cache/picked/dup.mp3';
    const destination = `${tracksDirectory}${digest}.mp3`;
    fakeFs.putFile(sourceUri, data);
    fakeFs.putFile(destination, data);
    const existing = makeStored(
      {
        id: digest,
        title: 'Existing',
        artist: 'Artist',
        album: 'Album',
        durationMs: 1234,
        mimeType: 'audio/mpeg',
        sizeBytes: data.byteLength,
        sha256: digest,
        artworkColor: '#7DA7FF',
        addedAt: 42,
      },
      destination,
      'import',
    );
    dbState.tracks.set(digest, existing);
    const phases: string[] = [];

    const result = await importTrackDetailed(sourceUri, 'dup.mp3', {
      onPhase: (phase) => phases.push(phase),
    });

    expect(result.duplicate).toBe(true);
    expect(result.track).toEqual(existing);
    expect(dbState.inserts).toHaveLength(0);
    expect(phases).toContain('copying');
    expect(fakeFs.getFile(sourceUri)).toBeNull();
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    // The source is copied/hashed once inside the native import module; the
    // existing library copy is verified with one native digest (no JS FileHandle
    // re-read), then JS deletes the staging copy.
    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeDigestCalls).toBe(1);
    expect(fakeFs.counters.nativeDigestBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeWriteBytes).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('repairs a same-size corrupted existing library file from the picked duplicate', async () => {
    const data = bytes(280_000, 61);
    const digest = sha256(data);
    const sourceUri = 'file:///cache/picked/corrupt-repair.mp3';
    const destination = `${tracksDirectory}${digest}.mp3`;
    fakeFs.putFile(sourceUri, data);
    const corrupted = new Uint8Array(data);
    corrupted[1234] = (corrupted[1234]! + 1) % 256;
    fakeFs.putFile(destination, corrupted);
    const existing = makeStored(
      {
        id: digest,
        title: 'Original Title',
        artist: 'Artist',
        album: '',
        durationMs: 900,
        mimeType: 'audio/mpeg',
        sizeBytes: data.byteLength,
        sha256: digest,
        artworkColor: '#5EEAD4',
        addedAt: 88,
      },
      destination,
      'import',
    );
    dbState.tracks.set(digest, existing);

    const result = await importTrackDetailed(sourceUri, 'corrupt-repair.mp3');

    expect(result.duplicate).toBe(true);
    expect(result.track).toMatchObject({
      id: digest,
      title: 'Original Title',
      addedAt: 88,
      uri: destination,
    });
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(dbState.inserts).toHaveLength(1);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('repairs a missing existing library file from the picked duplicate', async () => {
    const data = bytes(300_000, 29);
    const digest = sha256(data);
    const sourceUri = 'file:///cache/picked/repair.mp3';
    const destination = `${tracksDirectory}${digest}.mp3`;
    fakeFs.putFile(sourceUri, data);
    const existing = makeStored(
      {
        id: digest,
        title: 'Keep My Title',
        artist: 'Keep Artist',
        album: 'Keep Album',
        durationMs: 0,
        mimeType: 'audio/mpeg',
        sizeBytes: data.byteLength,
        sha256: digest,
        artworkColor: '#FF6B57',
        addedAt: 77,
      },
      destination,
      'import',
    );
    dbState.tracks.set(digest, existing);
    const phases: string[] = [];

    const result = await importTrackDetailed(sourceUri, 'repair.mp3', {
      onPhase: (phase) => phases.push(phase),
    });

    expect(result.duplicate).toBe(true);
    expect(result.track).toMatchObject({
      id: digest,
      title: 'Keep My Title',
      artist: 'Keep Artist',
      album: 'Keep Album',
      addedAt: 77,
      uri: destination,
      source: 'import',
    });
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.getFile(`${destination}.importing`)).toBeNull();
    expect(dbState.inserts).toHaveLength(1);
    expect(phases).toContain('copying');
    expect(fakeFs.getFile(sourceUri)).toBeNull();
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeWriteBytes).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('imports content provider files with a single native pass for unknown-size URIs', async () => {
    const data = bytes(600_000, 43);
    const digest = sha256(data);
    const sourceUri = 'content://com.example.provider/document/fallback-import';
    const destination = `${tracksDirectory}${digest}.mp3`;
    fakeFs.putFile(sourceUri, data);
    fakeFs.config.contentHandleEmpty = true;
    fakeFs.config.nativeImportUnknownSize = true;

    const result = await importTrackDetailed(sourceUri, 'fallback.mp3');

    expect(result.duplicate).toBe(false);
    expect(result.track.id).toBe(digest);
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeWriteBytes).toBe(0);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('reports an unavailable native import module without creating library rows', async () => {
    const data = bytes(120_000, 45);
    const sourceUri = 'file:///cache/picked/unavailable-native.mp3';
    fakeFs.putFile(sourceUri, data);
    fakeFs.config.nativeImportModuleAvailable = false;

    await expect(importTrackDetailed(sourceUri, 'unavailable-native.mp3')).rejects.toThrow(
      /native audio import is unavailable|JamSyncFiles/i,
    );

    expect(dbState.inserts).toHaveLength(0);
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
  });

  it('preserves the destination, removes staging and skips insertion when promotion fails', async () => {
    const data = bytes(260_000, 81);
    const sourceUri = 'file:///cache/picked/promotion-fail.mp3';
    const destination = `${tracksDirectory}${sha256(data)}.mp3`;
    const existingOrphan = bytes(100, 1);
    fakeFs.putFile(sourceUri, data);
    fakeFs.putFile(destination, existingOrphan);
    fakeFs.config.failNativeMove = true;
    fakeFs.config.failLegacyMove = true;

    await expect(importTrackDetailed(sourceUri, 'promotion-fail.mp3')).rejects.toThrow(
      /move failed/i,
    );

    expect(dbState.inserts).toHaveLength(0);
    expectBytes(fakeFs.getFile(destination), existingOrphan);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expectBytes(fakeFs.getFile(sourceUri), data);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('serializes concurrent imports of identical content and inserts only one row', async () => {
    const data = bytes(350_000, 47);
    const digest = sha256(data);
    const sourceA = 'file:///cache/picked/concurrent-a.mp3';
    const sourceB = 'file:///cache/picked/concurrent-b.mp3';
    const destination = `${tracksDirectory}${digest}.mp3`;
    fakeFs.putFile(sourceA, data);
    fakeFs.putFile(sourceB, data);

    const results = await Promise.all([
      importTrackDetailed(sourceA, 'concurrent-a.mp3'),
      importTrackDetailed(sourceB, 'concurrent-b.mp3'),
    ]);

    expect(results.map((result) => result.track.id)).toEqual([digest, digest]);
    expect(results.filter((result) => result.duplicate).length).toBe(1);
    expect(dbState.inserts).toHaveLength(1);
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('cleans up staging and skips insertion when cancelled mid single-pass import', async () => {
    const data = bytes(CHUNK + 200_000, 67);
    const sourceUri = 'file:///cache/picked/cancel-import.mp3';
    fakeFs.putFile(sourceUri, data);
    const controller = new AbortController();
    let chunks = 0;
    fakeFs.config.onNativeImportChunk = () => {
      chunks += 1;
      controller.abort();
    };

    await expect(
      importTrackDetailed(sourceUri, 'cancel.mp3', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(chunks).toBe(1);
    expect(fakeFs.counters.nativeImportCancelCalls).toBeGreaterThan(0);
    expect(dbState.inserts).toHaveLength(0);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.fileUris().some((uri) => uri.includes('jamsync/tracks/'))).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
  });
});

describe('guest download pipeline', () => {
  it('reports throttled real progress, verifies before completion and emits updates', async () => {
    const data = bytes(700_000, 21);
    const track = hostTrack(data);
    const destination = `${tracksDirectory}${track.sha256}.mp3`;
    const requests: Array<Record<string, string> | undefined> = [];
    fakeFs.config.fetchImpl = async (_url, init) => {
      requests.push(init.headers);
      return streamResponse({
        status: 200,
        chunks: [data.subarray(0, 350_000), data.subarray(350_000)],
      });
    };
    const progress: number[] = [];
    const updates: TestStoredTrack[] = [];
    const unsubscribe = subscribeLibraryUpdates((updated) => {
      updates.push(updated as TestStoredTrack);
    });

    const stored = await ensureTrackDownloaded(
      track,
      'http://192.168.1.5:8765',
      `/track/${track.id}`,
      (update) => {
        progress.push(update.ratio);
        dbState.events.push(`progress:${update.ratio}`);
      },
    );
    unsubscribe();

    expect(requests).toEqual([{}]);
    expect(stored).toMatchObject({
      id: track.id,
      title: track.title,
      uri: destination,
      source: 'download',
      sizeBytes: data.byteLength,
    });
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.getFile(`${destination}.part`)).toBeNull();
    expect(dbState.inserts).toHaveLength(1);
    expect(updates).toHaveLength(1);
    expect(dbState.events).toContain('insert');
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress[progress.length - 1]).toBe(1);
    expect(progress.slice(0, -1).every((ratio) => ratio < 1)).toBe(true);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(dbState.events.slice(-2)).toEqual(['insert', 'progress:1']);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('resumes a partial download and verifies from the incremental hash without re-reading the whole file', async () => {
    const data = bytes(400_000, 33);
    const track = hostTrack(data);
    const destination = `${tracksDirectory}${track.sha256}.mp3`;
    const partUri = `${destination}.part`;
    const half = 200_000;
    fakeFs.putFile(partUri, data.subarray(0, half));
    const ranges: Array<string | undefined> = [];
    fakeFs.config.fetchImpl = async (_url, init) => {
      ranges.push(init.headers?.Range);
      return streamResponse({
        status: 206,
        headers: {
          'Content-Range': `bytes ${half}-${data.byteLength - 1}/${data.byteLength}`,
        },
        chunks: [data.subarray(half, 300_000), data.subarray(300_000)],
      });
    };
    const progress: number[] = [];
    const reports: TransferMetricsSnapshot[] = [];

    const stored = await ensureTrackDownloaded(
      track,
      'http://192.168.1.5:8765',
      `/track/${track.id}`,
      (update) => progress.push(update.ratio),
      undefined,
      {
        traceId: 'resume-trace',
        onComplete: (report) => reports.push(report),
      },
    );

    expect(ranges).toEqual([`bytes=${half}-`]);
    expect(stored.uri).toBe(destination);
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.getFile(partUri)).toBeNull();
    expect(progress[progress.length - 1]).toBe(1);
    expect(progress.slice(0, -1).every((ratio) => ratio < 1)).toBe(true);
    // Native digest hashes the finished partial once: the resumed prefix is
    // never read back through FileHandle, no JS chunk hashing is done, and
    // only newly received bytes are written.
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeDigestCalls).toBe(1);
    expect(fakeFs.counters.nativeDigestBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeWriteBytes).toBe(data.byteLength - half);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      role: 'guest',
      traceId: 'resume-trace',
      transferredBytes: data.byteLength - half,
      chunks: 2,
    });
    expect(reports[0]!.stages.guestResumeRead).toBeUndefined();
    expect(reports[0]!.stages.guestSha256).toBeUndefined();
    expect(reports[0]!.stages.guestSha256Native).toMatchObject({
      count: 1,
      bytes: data.byteLength,
    });
    expect(reports[0]!.stages.guestSinkWrite).toMatchObject({
      bytes: data.byteLength - half,
    });
    expect(reports[0]!.stages.guestPromote).toMatchObject({
      count: 1,
      bytes: data.byteLength,
    });
    expect(reports[0]!.stages.guestSqliteInsert).toMatchObject({
      count: 1,
      bytes: data.byteLength,
    });
  });

  it('recovers a verified final file left without a SQLite row after a crash', async () => {
    const data = bytes(320_000, 41);
    const track = hostTrack(data);
    const destination = `${tracksDirectory}${track.sha256}.mp3`;
    fakeFs.putFile(destination, data);
    let fetches = 0;
    fakeFs.config.fetchImpl = async () => {
      fetches += 1;
      throw new Error('network must not be used for recovery');
    };

    const stored = await ensureTrackDownloaded(
      track,
      'http://192.168.1.5:8765',
      `/track/${track.id}`,
    );

    expect(fetches).toBe(0);
    expect(stored).toMatchObject({
      id: track.id,
      uri: destination,
      source: 'download',
      sizeBytes: data.byteLength,
    });
    expect(dbState.inserts).toHaveLength(1);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('does not let a throwing trace callback interrupt a completed download', async () => {
    const data = bytes(300_000, 49);
    const track = hostTrack(data);
    const destination = `${tracksDirectory}${track.sha256}.mp3`;
    fakeFs.config.fetchImpl = async () =>
      streamResponse({
        status: 200,
        headers: { 'Content-Length': String(data.byteLength) },
        chunks: [data],
      });

    const stored = await ensureTrackDownloaded(
      track,
      'http://192.168.1.5:8765',
      `/track/${track.id}`,
      () => undefined,
      undefined,
      {
        traceId: track.sha256,
        onComplete: () => {
          throw new Error('trace listener failed');
        },
      },
    );

    expect(stored.uri).toBe(destination);
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('reports guest receive, sink write, native digest, promote and SQLite stages', async () => {
    const data = bytes(700_000, 39);
    const track = hostTrack(data);
    const destination = `${tracksDirectory}${track.sha256}.mp3`;
    fakeFs.config.fetchImpl = async () =>
      streamResponse({
        status: 200,
        chunks: [
          data.subarray(0, 200_000),
          data.subarray(200_000, 600_000),
          data.subarray(600_000),
        ],
      });
    const reports: TransferMetricsSnapshot[] = [];

    await ensureTrackDownloaded(
      track,
      'http://192.168.1.5:8765',
      `/track/${track.id}`,
      () => undefined,
      undefined,
      {
        traceId: 'fresh-trace',
        onComplete: (report) => reports.push(report),
      },
    );

    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(report.role).toBe('guest');
    expect(report.traceId).toBe('fresh-trace');
    expect(report.transferredBytes).toBe(data.byteLength);
    expect(report.chunks).toBe(3);
    expect(report.firstChunkMs).toBeGreaterThanOrEqual(0);
    expect(report.maxChunkIntervalMs).toBeGreaterThanOrEqual(0);
    expect(report.stages.guestReceive).toMatchObject({
      count: 3,
      bytes: data.byteLength,
    });
    expect(report.stages.guestSinkWrite).toMatchObject({
      count: 2,
      bytes: data.byteLength,
    });
    expect(report.stages.guestSha256).toBeUndefined();
    expect(report.stages.guestSha256Native).toMatchObject({
      count: 1,
      bytes: data.byteLength,
    });
    expect(report.stages.guestResumeRead).toBeUndefined();
    expect(report.stages.guestPromote).toMatchObject({ count: 1, bytes: data.byteLength });
    expect(report.stages.guestSqliteInsert).toMatchObject({
      count: 1,
      bytes: data.byteLength,
    });
    expect(fakeFs.openHandles).toBe(0);
  });

  it('falls back to incremental JS hashing when native digest is unavailable', async () => {
    fakeFs.config.nativeDigestAvailable = false;
    const data = bytes(700_000, 43);
    const track = hostTrack(data);
    const destination = `${tracksDirectory}${track.sha256}.mp3`;
    fakeFs.config.fetchImpl = async () =>
      streamResponse({
        status: 200,
        chunks: [data.subarray(0, 200_000), data.subarray(200_000)],
      });
    const reports: TransferMetricsSnapshot[] = [];

    const stored = await ensureTrackDownloaded(
      track,
      'http://192.168.1.5:8765',
      `/track/${track.id}`,
      undefined,
      undefined,
      { traceId: 'fallback-trace', onComplete: (report) => reports.push(report) },
    );

    expect(stored.uri).toBe(destination);
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.counters.nativeDigestCalls).toBe(0);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(reports[0]!.stages.guestSha256).toMatchObject({
      count: 2,
      bytes: data.byteLength,
    });
    expect(reports[0]!.stages.guestSha256Native).toBeUndefined();
    expect(fakeFs.openHandles).toBe(0);
  });

  it('deletes a mismatched partial and never signals completion before verification', async () => {
    const data = bytes(150_000, 47);
    const track = hostTrack(data, { sha256: 'f'.repeat(64) });
    const destination = `${tracksDirectory}${track.sha256}.mp3`;
    const partUri = `${destination}.part`;
    fakeFs.config.fetchImpl = async () =>
      streamResponse({
        status: 200,
        chunks: [data.subarray(0, 75_000), data.subarray(75_000)],
      });
    const progress: number[] = [];

    await expect(
      ensureTrackDownloaded(
        track,
        'http://192.168.1.5:8765',
        `/track/${track.id}`,
        (update) => progress.push(update.ratio),
      ),
    ).rejects.toThrow(/did not match/i);

    expect(progress.every((ratio) => ratio < 1)).toBe(true);
    expect(progress[progress.length - 1]).toBeLessThanOrEqual(0.99);
    expect(fakeFs.getFile(partUri)).toBeNull();
    expect(fakeFs.getFile(destination)).toBeNull();
    expect(dbState.inserts).toHaveLength(0);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('keeps partial bytes on cancellation without inserting or completing progress', async () => {
    const data = bytes(200_000, 53);
    const track = hostTrack(data);
    const destination = `${tracksDirectory}${track.sha256}.mp3`;
    const partUri = `${destination}.part`;
    const controller = new AbortController();
    fakeFs.config.fetchImpl = async () =>
      streamResponse({
        status: 200,
        chunks: [data.subarray(0, 100_000), data.subarray(100_000)],
      });
    const progress: number[] = [];

    await expect(
      ensureTrackDownloaded(
        track,
        'http://192.168.1.5:8765',
        `/track/${track.id}`,
        (update) => {
          progress.push(update.ratio);
          controller.abort();
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(progress.every((ratio) => ratio < 1)).toBe(true);
    expectBytes(fakeFs.getFile(partUri), data.subarray(0, 100_000));
    expect(dbState.inserts).toHaveLength(0);
    expect(fakeFs.getFile(destination)).toBeNull();
    expect(fakeFs.openHandles).toBe(0);
  });
});

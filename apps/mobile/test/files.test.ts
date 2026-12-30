import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import {
  cleanupOrphanImportStagingFiles,
  downloadTrackFile,
  fingerprintFile,
  importAudioToLibrary,
  promoteDownloadedFile,
  promoteImportedAudio,
  reconcileLibraryStorage,
  releaseImportStagingLease,
  stageImportedAudio,
  stageImportedAudioWithHash,
  statFileSize,
  verifyTrackFile,
} from '../src/lib/files';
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

interface StreamResponseOptions {
  status?: number;
  headers?: Record<string, string>;
  chunks?: Uint8Array[];
  error?: Error;
}

function streamResponse(options: StreamResponseOptions = {}) {
  const chunks = options.chunks ?? [];
  let index = 0;
  let cancelled = false;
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
          if (cancelled) return { done: true as const };
          if (index < chunks.length) {
            return { done: false as const, value: chunks[index++] };
          }
          if (options.error) throw options.error;
          return { done: true as const };
        },
        async cancel() {
          cancelled = true;
        },
        releaseLock() {},
      }),
      async cancel() {
        cancelled = true;
      },
    },
  };
}

function setFetch(
  handler: (
    url: string,
    init: { headers?: Record<string, string>; signal?: AbortSignal },
  ) => Promise<ReturnType<typeof streamResponse>> | ReturnType<typeof streamResponse>,
): void {
  fakeFs.config.fetchImpl = async (url, init) => handler(url, init ?? {});
}

beforeEach(() => {
  fakeFs.reset();
});

describe('import staging recovery', () => {
  it('removes orphan .importing files but keeps partial downloads and library files', async () => {
    const dir = tracksDirectory;
    fakeFs.putFile(`${dir}abc.mp3`, bytes(10));
    fakeFs.putFile(`${dir}abc.mp3.importing`, bytes(10));
    fakeFs.putFile(`${dir}def.mp3.part`, bytes(10));
    fakeFs.putFile(`${dir}nested.importing`, bytes(10));

    const removed = await cleanupOrphanImportStagingFiles();

    expect(removed).toBe(2);
    expect(fakeFs.getFile(`${dir}abc.mp3.importing`)).toBeNull();
    expect(fakeFs.getFile(`${dir}nested.importing`)).toBeNull();
    expect(fakeFs.getFile(`${dir}abc.mp3`)).not.toBeNull();
    expect(fakeFs.getFile(`${dir}def.mp3.part`)).not.toBeNull();
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
  });
});

describe('library storage reconciliation', () => {
  it('preserves registered/unregistered/partial files, respects active staging and is idempotent', async () => {
    const registeredData = bytes(120, 1);
    const registeredUri = `${tracksDirectory}${sha256(registeredData)}.mp3`;
    const unregisteredData = bytes(220, 2);
    const unregisteredUri = `${tracksDirectory}${sha256(unregisteredData)}.mp3`;
    const partUri = `${tracksDirectory}${sha256(registeredData)}.mp3.part`;
    const staleStaging = `${tracksDirectory}.import-stale.importing`;
    const sourceUri = 'file:///cache/picked/active-reconcile.mp3';
    fakeFs.putFile(registeredUri, registeredData);
    fakeFs.putFile(unregisteredUri, unregisteredData);
    fakeFs.putFile(partUri, bytes(40, 3));
    fakeFs.putFile(staleStaging, bytes(10, 4));
    fakeFs.putFile(sourceUri, bytes(90, 5));

    const active = await stageImportedAudioWithHash(sourceUri, { retainActive: true });
    const first = await reconcileLibraryStorage([registeredUri]);

    expect(first.removedStaging).toBe(1);
    expect(first.skippedActiveStaging).toBe(1);
    expect(first.unregisteredFiles).toEqual([unregisteredUri]);
    expect(first.restoredBackups).toBe(0);
    expect(first.removedBackups).toBe(0);
    expect(fakeFs.getFile(staleStaging)).toBeNull();
    expectBytes(fakeFs.getFile(active.stagingUri), bytes(90, 5));
    expectBytes(fakeFs.getFile(registeredUri), registeredData);
    expectBytes(fakeFs.getFile(unregisteredUri), unregisteredData);
    expect(fakeFs.getFile(partUri)).not.toBeNull();

    releaseImportStagingLease(active.stagingUri);
    const second = await reconcileLibraryStorage([registeredUri]);
    expect(second.removedStaging).toBe(1);
    expect(second.unregisteredFiles).toEqual([unregisteredUri]);
    expect(fakeFs.getFile(active.stagingUri)).toBeNull();
    expectBytes(fakeFs.getFile(registeredUri), registeredData);
    expectBytes(fakeFs.getFile(unregisteredUri), unregisteredData);

    const third = await reconcileLibraryStorage([registeredUri]);
    expect(third.removedStaging).toBe(0);
    expect(third.unregisteredFiles).toEqual([unregisteredUri]);
    expectBytes(fakeFs.getFile(registeredUri), registeredData);
    expectBytes(fakeFs.getFile(unregisteredUri), unregisteredData);
  });

  it('restores a backup when the destination is missing after interruption', async () => {
    const data = bytes(140, 7);
    const destination = `${tracksDirectory}${sha256(data)}.mp3`;
    const backup = `${destination}.bak`;
    fakeFs.putFile(backup, data);

    const first = await reconcileLibraryStorage([]);
    expect(first.restoredBackups).toBe(1);
    expect(first.unregisteredFiles).toEqual([destination]);
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.getFile(backup)).toBeNull();

    const second = await reconcileLibraryStorage([destination]);
    expect(second.restoredBackups).toBe(0);
    expect(second.removedBackups).toBe(0);
    expectBytes(fakeFs.getFile(destination), data);
  });

  it('removes a backup when the promoted destination is valid', async () => {
    const data = bytes(160, 9);
    const destination = `${tracksDirectory}${sha256(data)}.mp3`;
    const backup = `${destination}.bak`;
    fakeFs.putFile(destination, data);
    fakeFs.putFile(backup, bytes(80, 11));

    const result = await reconcileLibraryStorage([destination]);
    expect(result.removedBackups).toBe(1);
    expect(result.unregisteredFiles).toEqual([]);
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.getFile(backup)).toBeNull();
  });

  it('restores a backup over an invalid partial destination', async () => {
    const data = bytes(180, 13);
    const destination = `${tracksDirectory}${sha256(data)}.mp3`;
    const backup = `${destination}.bak`;
    const previous = bytes(100, 15);
    fakeFs.putFile(destination, data.subarray(0, 40));
    fakeFs.putFile(backup, previous);

    const result = await reconcileLibraryStorage([destination]);
    expect(result.restoredBackups).toBe(1);
    expectBytes(fakeFs.getFile(destination), previous);
    expect(fakeFs.getFile(backup)).toBeNull();
  });
});

describe('fingerprinting and file measurement', () => {
  it('streams content URIs through native handles without Base64 reads', async () => {
    const data = bytes(1_100_000);
    const uri = 'content://com.example.provider/document/song%3A1';
    fakeFs.putFile(uri, data);

    const fingerprint = await fingerprintFile(uri);

    expect(fingerprint).toEqual({ sha256: sha256(data), sizeBytes: data.byteLength });
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.counters.nativeReadBytes).toBe(data.byteLength);
    expect(fakeFs.openHandles).toBe(0);
    expect(await statFileSize(uri)).toBe(data.byteLength);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('falls back to the legacy reader when a content provider exposes a zero-length handle', async () => {
    const data = bytes(1_100_000, 3);
    const uri = 'content://com.example.provider/document/unseekable';
    fakeFs.putFile(uri, data);
    fakeFs.config.contentHandleEmpty = true;

    const fingerprint = await fingerprintFile(uri);
    expect(fingerprint).toEqual({ sha256: sha256(data), sizeBytes: data.byteLength });
    expect(fakeFs.counters.nativeReadCalls).toBeGreaterThan(0);
    expect(fakeFs.counters.legacyReadCalls).toBeGreaterThan(0);
    expect(fakeFs.openHandles).toBe(0);

    expect(await statFileSize(uri)).toBe(data.byteLength);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('falls back when opening a native reader fails and still hashes the whole file', async () => {
    const uri = 'file:///doc/fallback.mp3';
    const data = bytes(CHUNK + 123, 9);
    fakeFs.putFile(uri, data);
    fakeFs.config.failNativeOpen = true;

    const fingerprint = await fingerprintFile(uri);

    expect(fingerprint).toEqual({ sha256: sha256(data), sizeBytes: data.byteLength });
    expect(fakeFs.counters.nativeReadCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(2);
    expect(fakeFs.counters.legacyReadBytes).toBe(data.byteLength);
  });

  it('reports monotonically increasing actual bytes and supports cancellation', async () => {
    const uri = 'file:///doc/large.mp3';
    const data = bytes(CHUNK * 2 + 5);
    fakeFs.putFile(uri, data);
    const controller = new AbortController();
    const progress: Array<[number, number]> = [];

    await expect(
      fingerprintFile(uri, {
        signal: controller.signal,
        onProgress: (read, total) => {
          progress.push([read, total]);
          controller.abort();
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(progress).toEqual([[CHUNK, data.byteLength]]);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('verifies an existing local file using native digest and falls back to handles', async () => {
    const uri = 'file:///doc/track.mp3';
    const data = bytes(400_000);
    fakeFs.putFile(uri, data);

    expect(await verifyTrackFile(uri, data.byteLength, sha256(data))).toBe(true);
    expect(await verifyTrackFile(uri, data.byteLength, '0'.repeat(64))).toBe(false);
    expect(await verifyTrackFile(uri, data.byteLength - 1, sha256(data))).toBe(false);
    expect(fakeFs.counters.nativeDigestCalls).toBe(2);
    expect(fakeFs.counters.nativeDigestBytes).toBe(data.byteLength * 2);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);

    // A native digest failure falls back to the sequential JS hash path.
    fakeFs.config.failNativeDigest = true;
    expect(await verifyTrackFile(uri, data.byteLength, sha256(data))).toBe(true);
    expect(fakeFs.counters.nativeDigestCalls).toBe(3);
    expect(fakeFs.counters.nativeReadBytes).toBe(data.byteLength);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);

    // Older platforms without File.digest use the handle reader directly.
    fakeFs.config.nativeDigestAvailable = false;
    fakeFs.config.failNativeDigest = false;
    expect(await verifyTrackFile(uri, data.byteLength, sha256(data))).toBe(true);
    expect(fakeFs.counters.nativeDigestCalls).toBe(3);
    expect(fakeFs.counters.nativeReadBytes).toBe(data.byteLength * 2);
    expect(fakeFs.openHandles).toBe(0);
  });
});

describe('single-pass import staging', () => {
  it('reads a file URI once in native code and copies it into a staging file', async () => {
    const source = 'file:///cache/picked/single-pass.mp3';
    const data = bytes(CHUNK + 500_000, 13);
    fakeFs.putFile(source, data);
    const progress: Array<[string, number]> = [];

    const staged = await stageImportedAudioWithHash(source, {
      onPhase: (phase, ratio) => progress.push([phase, ratio]),
    });

    expect(staged.sha256).toBe(sha256(data));
    expect(staged.sizeBytes).toBe(data.byteLength);
    expect(staged.stagingUri.endsWith('.importing')).toBe(true);
    expectBytes(fakeFs.getFile(staged.stagingUri), data);
    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
    // Audio bytes stay inside the native module; the JS-bridge file handles
    // and legacy copy/read paths are not used for import staging.
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeWriteBytes).toBe(0);
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
    expect(progress[0]).toEqual(['copying', 0]);
    expect(
      progress.some(([phase, ratio]) => phase === 'copying' && ratio > 0 && ratio < 1),
    ).toBe(true);
    expect(progress[progress.length - 1]).toEqual(['copying', 1]);

    const destination = `${tracksDirectory}single-pass-final.mp3`;
    await promoteImportedAudio(staged.stagingUri, destination);
    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.getFile(staged.stagingUri)).toBeNull();
    expect(fakeFs.counters.legacyMoveCalls).toBe(0);
  });

  it('imports content:// and SAF document URIs in a single native pass without a size hint', async () => {
    const uris = [
      'content://com.example.provider/document/import',
      'content://com.android.externalstorage.documents/document/primary%3AMusic%2Fsong.mp3',
    ];
    for (const source of uris) {
      fakeFs.reset();
      const data = bytes(1_200_000, 37);
      fakeFs.putFile(source, data);
      fakeFs.config.contentHandleEmpty = true;
      fakeFs.config.nativeImportUnknownSize = true;

      const staged = await stageImportedAudioWithHash(source);

      expect(staged.sha256).toBe(sha256(data));
      expect(staged.sizeBytes).toBe(data.byteLength);
      expectBytes(fakeFs.getFile(staged.stagingUri), data);
      expect(fakeFs.counters.nativeImportCalls).toBe(1);
      expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
      expect(fakeFs.counters.legacyCopyCalls).toBe(0);
      expect(fakeFs.counters.legacyReadCalls).toBe(0);
      expect(fakeFs.counters.nativeReadBytes).toBe(0);
      expect(fakeFs.counters.nativeWriteBytes).toBe(0);
      expect(fakeFs.openHandles).toBe(0);
      expect(fakeFs.nativeImportListenerCount).toBe(0);
    }
  });

  it('hashes large multi-chunk audio consistently', async () => {
    const source = 'file:///cache/picked/large.mp3';
    const data = bytes(3 * CHUNK + 123_457, 19);
    fakeFs.putFile(source, data);
    const detections: number[] = [];

    const staged = await stageImportedAudioWithHash(source, {
      onPhase: (phase, ratio) => {
        if (phase === 'copying') detections.push(ratio);
      },
    });

    expect(staged.sha256).toBe(sha256(data));
    expect(staged.sizeBytes).toBe(data.byteLength);
    expect(staged.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    expectBytes(fakeFs.getFile(staged.stagingUri), data);
    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.nativeImportReadCalls).toBeGreaterThan(1);
    expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeImportProgressEvents).toBeGreaterThan(1);
    expect(detections).toEqual([...detections].sort((a, b) => a - b));
    expect(detections[detections.length - 1]).toBe(1);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeWriteBytes).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('rejects an empty file and removes its staging file', async () => {
    const source = 'file:///cache/picked/empty.mp3';
    fakeFs.putFile(source, new Uint8Array(0));

    await expect(stageImportedAudioWithHash(source)).rejects.toThrow(/empty/i);

    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
  });

  it('deletes staging and cancels the native copy when aborted mid-pass', async () => {
    const source = 'file:///cache/picked/cancel-single.mp3';
    const data = bytes(CHUNK + 100_000, 71);
    fakeFs.putFile(source, data);
    const controller = new AbortController();
    let chunks = 0;
    fakeFs.config.onNativeImportChunk = () => {
      chunks += 1;
      controller.abort();
    };

    await expect(
      stageImportedAudioWithHash(source, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(chunks).toBe(1);
    expect(fakeFs.counters.nativeImportCancelCalls).toBeGreaterThan(0);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
  });

  it('removes partial staging and reports a native write failure', async () => {
    const source = 'file:///cache/picked/write-fail.mp3';
    const data = bytes(300_000, 73);
    fakeFs.putFile(source, data);
    fakeFs.config.nativeImportWriteError = new Error('Disk full');
    fakeFs.config.nativeImportWriteErrorAfterBytes = 100_000;

    await expect(stageImportedAudioWithHash(source)).rejects.toThrow(/write|disk full/i);

    expect(fakeFs.counters.nativeImportBytes).toBe(100_000);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
  });

  it('removes partial staging and reports a native read failure', async () => {
    const source = 'content://com.example.provider/document/interrupted';
    const data = bytes(CHUNK + 400_000, 79);
    fakeFs.putFile(source, data);
    fakeFs.config.nativeImportReadError = new Error('Provider I/O error');
    fakeFs.config.nativeImportReadErrorAfterBytes = 300_000;

    await expect(stageImportedAudioWithHash(source)).rejects.toThrow(/read|provider i\/o error/i);

    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
  });

  it('reports unsupported providers without falling back to copyAsync', async () => {
    const source = 'assets://songs/unsupported.mp3';
    fakeFs.putFile(source, bytes(1000));

    await expect(stageImportedAudioWithHash(source)).rejects.toThrow(/unsupported/i);

    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
  });

  it('reports a meaningful error when the native module is unavailable', async () => {
    const source = 'file:///cache/picked/no-native.mp3';
    fakeFs.putFile(source, bytes(1000));
    fakeFs.config.nativeImportModuleAvailable = false;

    await expect(stageImportedAudioWithHash(source)).rejects.toThrow(
      /native audio import is unavailable|JamSyncFiles/i,
    );

    expect(fakeFs.counters.nativeImportCalls).toBe(0);
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
  });

  it('importAudioToLibrary promotes the single-pass staging file without rehashing', async () => {
    const source = 'file:///cache/picked/oneshot.mp3';
    const data = bytes(300_000, 29);
    fakeFs.putFile(source, data);

    const imported = await importAudioToLibrary(source, 'Artist - Oneshot.mp3');

    expect(imported.sha256).toBe(sha256(data));
    expect(imported.sizeBytes).toBe(data.byteLength);
    expect(imported.title).toBe('Oneshot');
    expectBytes(fakeFs.getFile(imported.uri), data);
    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.fileUris().some((uri) => uri.endsWith('.importing'))).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
  });
});

describe('streaming import copy', () => {
  it('copies through the native single pass, verifies the size and atomically promotes', async () => {
    const source = 'file:///cache/picked.mp3';
    const destination = `${tracksDirectory}copy-test.mp3`;
    const data = bytes(CHUNK + 500_000);
    fakeFs.putFile(source, data);
    const progress: Array<[string, number]> = [];

    await stageImportedAudio(source, destination, data.byteLength, {
      onPhase: (phase, ratio) => progress.push([phase, ratio]),
    });

    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.getFile(`${destination}.importing`)).toBeNull();
    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeWriteBytes).toBe(0);
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
    expect(progress[0]).toEqual(['copying', 0]);
    expect(progress[progress.length - 1]).toEqual(['copying', 1]);
    expect(progress.some(([phase, ratio]) => phase === 'copying' && ratio < 1 && ratio > 0)).toBe(
      true,
    );
  });

  it('copies content URI sources in the native single pass without copyAsync', async () => {
    const source = 'content://com.example.provider/document/song';
    const destination = `${tracksDirectory}content-copy.mp3`;
    const data = bytes(1_300_000, 41);
    fakeFs.putFile(source, data);
    fakeFs.config.contentHandleEmpty = true;
    fakeFs.config.nativeImportUnknownSize = true;

    await stageImportedAudio(source, destination, data.byteLength);

    expectBytes(fakeFs.getFile(destination), data);
    expect(fakeFs.getFile(`${destination}.importing`)).toBeNull();
    expect(fakeFs.counters.nativeImportCalls).toBe(1);
    expect(fakeFs.counters.nativeImportBytes).toBe(data.byteLength);
    expect(fakeFs.counters.legacyCopyCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.counters.legacyReadBytes).toBe(0);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeWriteBytes).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('deletes the staging file and cancels the native copy on abort', async () => {
    const source = 'file:///cache/cancel.mp3';
    const destination = `${tracksDirectory}cancel-test.mp3`;
    const data = bytes(CHUNK + 20_000);
    fakeFs.putFile(source, data);
    const controller = new AbortController();
    let chunks = 0;
    fakeFs.config.onNativeImportChunk = () => {
      chunks += 1;
      if (chunks === 1) controller.abort();
    };

    await expect(
      stageImportedAudio(source, destination, data.byteLength, {
        signal: controller.signal,
        onPhase: () => undefined,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(chunks).toBe(1);
    expect(fakeFs.counters.nativeImportCancelCalls).toBeGreaterThan(0);
    expect(fakeFs.getFile(destination)).toBeNull();
    expect(fakeFs.getFile(`${destination}.importing`)).toBeNull();
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
  });

  it('cleans staging and preserves the destination when a native write fails', async () => {
    const source = 'file:///cache/write-fail-copy.mp3';
    const destination = `${tracksDirectory}write-fail-copy.mp3`;
    const data = bytes(CHUNK + 20_000);
    const existing = bytes(64, 3);
    fakeFs.putFile(source, data);
    fakeFs.putFile(destination, existing);
    fakeFs.config.nativeImportWriteError = new Error('Storage full');
    fakeFs.config.nativeImportWriteErrorAfterBytes = 80_000;

    await expect(stageImportedAudio(source, destination, data.byteLength)).rejects.toThrow(
      /write|storage full/i,
    );

    expectBytes(fakeFs.getFile(destination), existing);
    expect(fakeFs.getFile(`${destination}.importing`)).toBeNull();
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.nativeImportListenerCount).toBe(0);
  });

  it('fails and cleans staging when a native copy ends before the expected size', async () => {
    const source = 'file:///cache/truncated.mp3';
    const destination = `${tracksDirectory}truncated-test.mp3`;
    const data = bytes(CHUNK);
    fakeFs.putFile(source, data);

    await expect(
      stageImportedAudio(source, destination, data.byteLength + 10),
    ).rejects.toThrow(/incomplete/i);

    expect(fakeFs.getFile(destination)).toBeNull();
    expect(fakeFs.getFile(`${destination}.importing`)).toBeNull();
    expect(fakeFs.openHandles).toBe(0);
  });

  it('promotes a verified partial file with the native move', async () => {
    const from = `${tracksDirectory}promote.mp3.part`;
    const to = `${tracksDirectory}promote.mp3`;
    const data = bytes(128);
    fakeFs.putFile(from, data);
    fakeFs.putFile(to, bytes(12));

    await promoteDownloadedFile(from, to);

    expectBytes(fakeFs.getFile(to), data);
    expect(fakeFs.getFile(from)).toBeNull();
    expect(fakeFs.counters.legacyMoveCalls).toBe(0);
  });

  it('preserves an existing destination when promotion fails', async () => {
    const staging = `${tracksDirectory}promote-fail.mp3.importing`;
    const destination = `${tracksDirectory}promote-fail.mp3`;
    const stagedData = bytes(128, 3);
    const existing = bytes(64, 9);
    fakeFs.putFile(staging, stagedData);
    fakeFs.putFile(destination, existing);
    fakeFs.config.failNativeMove = true;
    fakeFs.config.failLegacyMove = true;

    await expect(promoteImportedAudio(staging, destination)).rejects.toThrow(/move failed/i);

    expectBytes(fakeFs.getFile(destination), existing);
    expectBytes(fakeFs.getFile(staging), stagedData);
  });

  it('overwrites the destination through the legacy move fallback', async () => {
    const staging = `${tracksDirectory}promote-legacy.mp3.importing`;
    const destination = `${tracksDirectory}promote-legacy.mp3`;
    const stagedData = bytes(128, 5);
    fakeFs.putFile(staging, stagedData);
    fakeFs.putFile(destination, bytes(64, 7));
    fakeFs.config.failNativeMove = true;

    await promoteImportedAudio(staging, destination);

    expectBytes(fakeFs.getFile(destination), stagedData);
    expect(fakeFs.getFile(staging)).toBeNull();
    expect(fakeFs.getFile(`${destination}.bak`)).toBeNull();
    // Existing destination is moved to backup, then staging replaces it.
    expect(fakeFs.counters.legacyMoveCalls).toBe(2);
  });

  it('does not touch backup files owned by an active promotion', async () => {
    const staging = `${tracksDirectory}active-promotion.mp3.part`;
    const destination = `${tracksDirectory}active-promotion.mp3`;
    const backup = `${destination}.bak`;
    const stagedData = bytes(128, 17);
    const existing = bytes(64, 19);
    fakeFs.putFile(staging, stagedData);
    fakeFs.putFile(destination, existing);
    let signalPaused!: () => void;
    const paused = new Promise<void>((resolve) => {
      signalPaused = resolve;
    });
    let releaseMove!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseMove = resolve;
    });
    let didPause = false;
    fakeFs.config.onNativeMove = async (_from, to) => {
      if (to === destination && !didPause) {
        didPause = true;
        signalPaused();
        await gate;
      }
    };

    const promotion = promoteImportedAudio(staging, destination);
    await paused;
    expectBytes(fakeFs.getFile(backup), existing);
    expectBytes(fakeFs.getFile(staging), stagedData);

    const reconciliation = await reconcileLibraryStorage([destination]);
    expect(reconciliation.skippedActivePromotions).toBeGreaterThanOrEqual(1);
    expectBytes(fakeFs.getFile(backup), existing);
    expectBytes(fakeFs.getFile(staging), stagedData);

    releaseMove();
    await promotion;
    expectBytes(fakeFs.getFile(destination), stagedData);
    expect(fakeFs.getFile(backup)).toBeNull();
    expect(fakeFs.getFile(staging)).toBeNull();
  });

  it('restores the previous destination when a promotion move fails partway', async () => {
    const staging = `${tracksDirectory}promote-midfail.mp3.importing`;
    const destination = `${tracksDirectory}promote-midfail.mp3`;
    const backup = `${destination}.bak`;
    const stagedData = bytes(128, 11);
    const existing = bytes(64, 13);
    fakeFs.putFile(staging, stagedData);
    fakeFs.putFile(destination, existing);
    const failPromotion = (from: string, to: string) => {
      if (to === destination && from !== backup) {
        throw new Error('promotion move failed');
      }
    };
    fakeFs.config.onNativeMove = failPromotion;
    fakeFs.config.onLegacyMove = failPromotion;

    await expect(promoteImportedAudio(staging, destination)).rejects.toThrow(
      /promotion move failed/i,
    );

    expectBytes(fakeFs.getFile(destination), existing);
    expectBytes(fakeFs.getFile(staging), stagedData);
    expect(fakeFs.getFile(backup)).toBeNull();
    expect(fakeFs.openHandles).toBe(0);
  });
});

describe('streaming download sink', () => {
  it('hashes buffered chunks incrementally and closes the native handle', async () => {
    const partUri = `${tracksDirectory}download-buffered.mp3.part`;
    const data = bytes(600_000, 5);
    const chunks = [
      data.subarray(0, 200_000),
      data.subarray(200_000, 400_000),
      data.subarray(400_000),
    ];
    setFetch(() => streamResponse({ chunks }));
    const progress: Array<{ bytesWritten: number; ratio: number }> = [];

    const result = await downloadTrackFile(
      'http://host/track/a',
      partUri,
      data.byteLength,
      (update) => progress.push(update),
    );

    expect(result.sha256).toBe(sha256(data));
    expect(result.bytesWritten).toBe(data.byteLength);
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.counters.nativeWriteBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeWriteCalls).toBe(2);
    expect(fakeFs.counters.nativeDigestCalls).toBe(1);
    expect(fakeFs.counters.nativeDigestBytes).toBe(data.byteLength);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
    expect(progress[progress.length - 1]).toMatchObject({
      bytesWritten: data.byteLength,
      ratio: 1,
    });
  });

  it('writes large chunks directly without an extra merge buffer', async () => {
    const partUri = `${tracksDirectory}download-large.mp3.part`;
    const data = bytes(1_200_000, 11);
    setFetch(() => streamResponse({ chunks: [data] }));

    const result = await downloadTrackFile('http://host/track/b', partUri, data.byteLength);

    expect(result.sha256).toBe(sha256(data));
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.counters.nativeWriteCalls).toBe(1);
    expect(fakeFs.counters.nativeWriteBytes).toBe(data.byteLength);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('resumes with Range and verifies the whole file with one native digest', async () => {
    const partUri = `${tracksDirectory}download-resume.mp3.part`;
    const data = bytes(400_000, 23);
    const half = 200_000;
    fakeFs.putFile(partUri, data.subarray(0, half));
    const ranges: Array<string | undefined> = [];
    setFetch((_url, init) => {
      ranges.push(init.headers?.Range);
      return streamResponse({
        status: 206,
        headers: {
          'Content-Range': `bytes ${half}-${data.byteLength - 1}/${data.byteLength}`,
        },
        chunks: [data.subarray(half, 300_000), data.subarray(300_000)],
      });
    });
    const progress: Array<{ ratio: number; resumedFrom?: number }> = [];

    const result = await downloadTrackFile(
      'http://host/track/c',
      partUri,
      data.byteLength,
      (update) => progress.push(update),
    );

    expect(ranges).toEqual([`bytes=${half}-`]);
    expect(result.sha256).toBe(sha256(data));
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.counters.nativeReadBytes).toBe(0);
    expect(fakeFs.counters.nativeDigestCalls).toBe(1);
    expect(fakeFs.counters.nativeDigestBytes).toBe(data.byteLength);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.counters.nativeWriteBytes).toBe(data.byteLength - half);
    expect(fakeFs.openHandles).toBe(0);
    expect(progress[progress.length - 1]).toMatchObject({
      bytesWritten: data.byteLength,
      ratio: 1,
      resumedFrom: half,
    });
  });

  it('reuses a complete partial without fetching and verifies it with native digest', async () => {
    const partUri = `${tracksDirectory}download-complete.mp3.part`;
    const data = bytes(300_000, 27);
    fakeFs.putFile(partUri, data);
    let fetchCalls = 0;
    setFetch(() => {
      fetchCalls += 1;
      return streamResponse({ chunks: [] });
    });

    const result = await downloadTrackFile(
      'http://host/track/complete',
      partUri,
      data.byteLength,
    );

    expect(fetchCalls).toBe(0);
    expect(result).toMatchObject({
      bytesWritten: data.byteLength,
      resumedFrom: data.byteLength,
      attempts: 1,
      sha256: sha256(data),
    });
    expect(fakeFs.counters.nativeWriteCalls).toBe(0);
    expect(fakeFs.counters.nativeDigestCalls).toBe(1);
    expect(fakeFs.counters.nativeDigestBytes).toBe(data.byteLength);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('hashes a resumed prefix and incoming chunks in JS when native digest is unavailable', async () => {
    fakeFs.config.nativeDigestAvailable = false;
    const partUri = `${tracksDirectory}download-resume-js.mp3.part`;
    const data = bytes(400_000, 29);
    const half = 200_000;
    fakeFs.putFile(partUri, data.subarray(0, half));
    setFetch(() =>
      streamResponse({
        status: 206,
        headers: {
          'Content-Range': `bytes ${half}-${data.byteLength - 1}/${data.byteLength}`,
        },
        chunks: [data.subarray(half, 300_000), data.subarray(300_000)],
      }),
    );

    const result = await downloadTrackFile(
      'http://host/track/resume-js',
      partUri,
      data.byteLength,
    );

    expect(result.sha256).toBe(sha256(data));
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.counters.nativeDigestCalls).toBe(0);
    expect(fakeFs.counters.nativeReadBytes).toBe(half);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.counters.nativeWriteBytes).toBe(data.byteLength - half);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('falls back to a JS streaming hash when native digest fails or returns junk', async () => {
    const partUri = `${tracksDirectory}download-digest-fallback.mp3.part`;
    const data = bytes(700_000, 31);
    setFetch(() => streamResponse({ chunks: [data.subarray(0, 300_000), data.subarray(300_000)] }));

    fakeFs.config.failNativeDigest = true;
    const failed = await downloadTrackFile('http://host/track/digest-fail', partUri, data.byteLength);
    expect(failed.sha256).toBe(sha256(data));
    expect(fakeFs.counters.nativeDigestCalls).toBe(1);
    expect(fakeFs.counters.nativeReadBytes).toBe(data.byteLength);
    expect(fakeFs.openHandles).toBe(0);

    fakeFs.config.failNativeDigest = false;
    fakeFs.config.nativeDigestOverride = 'not-a-sha256';
    const junk = await downloadTrackFile('http://host/track/digest-junk', partUri, data.byteLength);
    expect(junk.sha256).toBe(sha256(data));
    expect(fakeFs.counters.nativeDigestCalls).toBe(2);
    expect(fakeFs.counters.nativeReadBytes).toBe(data.byteLength * 2);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('cancels promptly while native digest is pending and preserves the partial file', async () => {
    const partUri = `${tracksDirectory}download-digest-abort.mp3.part`;
    const data = bytes(300_000, 37);
    const controller = new AbortController();
    setFetch(() => streamResponse({ chunks: [data] }));
    fakeFs.config.onNativeDigest = () => controller.abort();

    await expect(
      downloadTrackFile(
        'http://host/track/digest-abort',
        partUri,
        data.byteLength,
        undefined,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(fakeFs.counters.nativeDigestCalls).toBe(1);
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('resets the hash when the host ignores Range with HTTP 200', async () => {
    const partUri = `${tracksDirectory}download-restart.mp3.part`;
    const stale = bytes(40_000, 1);
    const data = bytes(100_000, 77);
    fakeFs.putFile(partUri, stale);
    const ranges: Array<string | undefined> = [];
    setFetch((_url, init) => {
      ranges.push(init.headers?.Range);
      return streamResponse({ status: 200, chunks: [data.subarray(0, 60_000), data.subarray(60_000)] });
    });

    const result = await downloadTrackFile('http://host/track/d', partUri, data.byteLength);

    expect(ranges).toEqual([`bytes=${stale.byteLength}-`]);
    expect(result.sha256).toBe(sha256(data));
    expect(result.resumedFrom).toBe(stale.byteLength);
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('discards a partial whose prefix cannot be hashed and downloads fresh', async () => {
    fakeFs.config.nativeDigestAvailable = false;
    const partUri = `${tracksDirectory}download-unreadable-partial.mp3.part`;
    const data = bytes(1_500_000, 97);
    fakeFs.putFile(partUri, data.subarray(0, 1_200_000));
    fakeFs.config.onNativeRead = (_uri, position) => {
      if (position >= CHUNK) throw new Error('partial read failed');
    };
    const ranges: Array<string | undefined> = [];
    setFetch((_url, init) => {
      ranges.push(init.headers?.Range);
      return streamResponse({
        status: 200,
        headers: { 'Content-Length': String(data.byteLength) },
        chunks: [data.subarray(0, 700_000), data.subarray(700_000)],
      });
    });

    const result = await downloadTrackFile(
      'http://host/track/unreadable-partial',
      partUri,
      data.byteLength,
    );

    expect(ranges).toEqual([undefined]);
    expect(result.attempts).toBe(1);
    expect(result.sha256).toBe(sha256(data));
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('does not rewrite buffered bytes after a partial native write failure', async () => {
    const partUri = `${tracksDirectory}download-partial-write.mp3.part`;
    const data = bytes(1_500_000, 91);
    const partialBytes = 100_000;
    const ranges: Array<string | undefined> = [];
    fakeFs.config.failNativeWriteAfterBytes = partialBytes;
    setFetch((_url, init) => {
      ranges.push(init.headers?.Range);
      const match = /^bytes=(\d+)-$/.exec(init.headers?.Range ?? '');
      if (match) {
        const start = Number(match[1]);
        return streamResponse({
          status: 206,
          headers: {
            'Content-Range': `bytes ${start}-${data.byteLength - 1}/${data.byteLength}`,
            'Content-Length': String(data.byteLength - start),
          },
          chunks: [data.subarray(start)],
        });
      }
      return streamResponse({
        status: 200,
        headers: { 'Content-Length': String(data.byteLength) },
        chunks: [
          data.subarray(0, 200_000),
          data.subarray(200_000, 600_000),
          data.subarray(600_000),
        ],
      });
    });

    const result = await downloadTrackFile(
      'http://host/track/partial-write',
      partUri,
      data.byteLength,
    );

    expect(ranges).toEqual([undefined, `bytes=${partialBytes}-`]);
    expect(result.attempts).toBe(2);
    expect(result.sha256).toBe(sha256(data));
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('flushes buffered bytes on cancellation and preserves the partial file', async () => {
    const partUri = `${tracksDirectory}download-abort.mp3.part`;
    const data = bytes(200, 3);
    const controller = new AbortController();
    setFetch(() =>
      streamResponse({
        chunks: [data.subarray(0, 100), data.subarray(100)],
      }),
    );

    await expect(
      downloadTrackFile(
        'http://host/track/e',
        partUri,
        data.byteLength,
        () => controller.abort(),
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expectBytes(fakeFs.getFile(partUri), data.subarray(0, 100));
    expect(fakeFs.openHandles).toBe(0);
  });

  it('flushes, retries an early-ending body and hashes the resumed attempt', async () => {
    const partUri = `${tracksDirectory}download-retry.mp3.part`;
    const data = bytes(300_000, 9);
    const split = 120_000;
    const ranges: Array<string | undefined> = [];
    let requests = 0;
    setFetch((_url, init) => {
      requests += 1;
      ranges.push(init.headers?.Range);
      if (requests === 1) {
        return streamResponse({
          status: 200,
          chunks: [data.subarray(0, split)],
        });
      }
      return streamResponse({
        status: 206,
        headers: {
          'Content-Range': `bytes ${split}-${data.byteLength - 1}/${data.byteLength}`,
        },
        chunks: [data.subarray(split, 220_000), data.subarray(220_000)],
      });
    });

    const result = await downloadTrackFile('http://host/track/f', partUri, data.byteLength);

    expect(requests).toBe(2);
    expect(ranges[0]).toBeUndefined();
    expect(ranges[1]).toBe(`bytes=${split}-`);
    expect(result.attempts).toBe(2);
    expect(result.sha256).toBe(sha256(data));
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('rejects an oversized body without writing beyond expected bytes', async () => {
    const partUri = `${tracksDirectory}download-oversized.mp3.part`;
    const data = bytes(10);
    setFetch(() => streamResponse({ chunks: [data, bytes(4)] }));

    await expect(
      downloadTrackFile('http://host/track/g', partUri, data.byteLength),
    ).rejects.toMatchObject({ name: 'DownloadCorruptError' });

    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('handles an incompatible 416 restart on retry with a fresh hash', async () => {
    const partUri = `${tracksDirectory}download-416.mp3.part`;
    const data = bytes(50_000, 13);
    fakeFs.putFile(partUri, bytes(5, 99));
    const ranges: Array<string | undefined> = [];
    let requests = 0;
    setFetch((_url, init) => {
      requests += 1;
      ranges.push(init.headers?.Range);
      if (requests === 1) {
        return streamResponse({
          status: 416,
          headers: { 'Content-Range': 'bytes */3' },
          chunks: [],
        });
      }
      return streamResponse({ status: 200, chunks: [data] });
    });

    const result = await downloadTrackFile('http://host/track/h', partUri, data.byteLength);

    expect(ranges).toEqual(['bytes=5-', undefined]);
    expect(result.attempts).toBe(2);
    expect(result.sha256).toBe(sha256(data));
    expectBytes(fakeFs.getFile(partUri), data);
    expect(fakeFs.openHandles).toBe(0);
  });
});

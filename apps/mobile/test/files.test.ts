import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  docDir: 'file:///doc/',
  existingDirs: new Set<string>(['file:///doc/jamsync/tracks/']),
  entries: [] as string[],
  deleted: [] as string[],
  readImpl: async (_uri: string, _options?: { position?: number; length?: number }) => '',
}));

vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('expo-file-system', () => ({
  File: class {},
  FileMode: { Append: 'append' },
}));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: state.docDir,
  cacheDirectory: 'file:///cache/',
  EncodingType: { Base64: 'base64' },
  getInfoAsync: vi.fn(async (uri: string) => ({
    exists: state.existingDirs.has(uri),
    isDirectory: uri.endsWith('/'),
  })),
  makeDirectoryAsync: vi.fn(async (uri: string) => {
    state.existingDirs.add(uri);
  }),
  readDirectoryAsync: vi.fn(async () => state.entries),
  deleteAsync: vi.fn(async (uri: string) => {
    state.deleted.push(uri);
  }),
  readAsStringAsync: vi.fn(async (uri: string, options?: { position?: number; length?: number }) =>
    state.readImpl(uri, options),
  ),
  copyAsync: vi.fn(),
  moveAsync: vi.fn(),
}));

import {
  cleanupOrphanImportStagingFiles,
  fingerprintFile,
  statFileSize,
} from '../src/lib/files';

function contentReader(data: Uint8Array) {
  return async (_uri: string, options?: { position?: number; length?: number }) => {
    const position = options?.position ?? 0;
    const length = options?.length ?? data.byteLength;
    return Buffer.from(data.subarray(position, position + length)).toString('base64');
  };
}

beforeEach(() => {
  state.entries = [];
  state.deleted = [];
});

describe('import staging recovery', () => {
  it('removes orphan .importing files but keeps partial downloads and library files', async () => {
    state.entries = [
      'abc.mp3',
      'abc.mp3.importing',
      'def.mp3.part',
      'nested.importing',
    ];

    const removed = await cleanupOrphanImportStagingFiles();

    expect(removed).toBe(2);
    expect([...state.deleted].sort()).toEqual([
      'file:///doc/jamsync/tracks/abc.mp3.importing',
      'file:///doc/jamsync/tracks/nested.importing',
    ]);
  });
});

describe('content URI fingerprinting', () => {
  it('reads content URIs past the first chunk and reports the measured size and hash', async () => {
    const data = Uint8Array.from({ length: 1_100_000 }, (_, index) => index % 251);
    const expected = createHash('sha256').update(data).digest('hex');
    state.readImpl = contentReader(data);
    const uri = 'content://com.example.provider/document/song%3A1';

    const fingerprint = await fingerprintFile(uri);

    expect(fingerprint.sizeBytes).toBe(data.byteLength);
    expect(fingerprint.sha256).toBe(expected);
    expect(await statFileSize(uri)).toBe(data.byteLength);
  });
});

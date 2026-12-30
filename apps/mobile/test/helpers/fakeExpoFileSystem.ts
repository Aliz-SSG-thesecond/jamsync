import { createHash } from 'node:crypto';

import type { DownloadFetch } from '../../src/lib/resumableDownload';

/**
 * In-memory stand-in for the expo-file-system File/FileHandle and legacy APIs.
 * Tests use it to assert sequential native IO, fallback behavior, byte counts,
 * handle cleanup and atomic staging without a device.
 *
 * It also provides a fake `JamSyncFiles` Expo module (`copyAndHashAsync`,
 * `cancelAsync`, throttled `importProgress` events) backed by the same
 * in-memory store so the real native-import contract can be exercised in Node.
 */

export interface FakeFsCounters {
  nativeOpenCalls: number;
  nativeReadCalls: number;
  nativeReadBytes: number;
  nativeDigestCalls: number;
  nativeDigestBytes: number;
  nativeWriteCalls: number;
  nativeWriteBytes: number;
  nativeImportCalls: number;
  nativeImportReadCalls: number;
  nativeImportWriteCalls: number;
  nativeImportBytes: number;
  nativeImportCancelCalls: number;
  nativeImportProgressEvents: number;
  legacyReadCalls: number;
  legacyReadBytes: number;
  legacyCopyCalls: number;
  legacyMoveCalls: number;
  legacyDeleteCalls: number;
}

export interface FakeFsConfig {
  /** Mimic an Android content provider whose native channel reports size 0. */
  contentHandleEmpty: boolean;
  failNativeOpen: boolean;
  /** When false, File objects do not expose digest() at all. */
  nativeDigestAvailable: boolean;
  /** Make digest() reject to exercise fallback hashing. */
  failNativeDigest: boolean;
  /** Override the returned digest for mismatch/fallback tests. */
  nativeDigestOverride: string | null;
  onNativeDigest: ((uri: string, algorithm: string) => void) | null;
  failNativeWrite: boolean;
  /** One-shot partial write: store this many bytes of the next write, then throw. */
  failNativeWriteAfterBytes: number | null;
  failNativeMove: boolean;
  failLegacyMove: boolean;
  legacyReadError: Error | null;
  onNativeRead: ((uri: string, position: number, bytes: number) => void) | null;
  onNativeWrite: ((uri: string, position: number, bytes: number) => void) | null;
  onNativeMove: ((from: string, to: string) => void | Promise<void>) | null;
  onLegacyMove: ((from: string, to: string) => void | Promise<void>) | null;
  fetchImpl: DownloadFetch | null;
  /** When false, `requireOptionalNativeModule('JamSyncFiles')` returns null. */
  nativeImportModuleAvailable: boolean;
  /** Simulate a provider that cannot expose a total size. */
  nativeImportUnknownSize: boolean;
  /** Fail native source reads once this many bytes have been copied. */
  nativeImportReadError: Error | null;
  nativeImportReadErrorAfterBytes: number;
  /** Fail native destination writes partway through, after this many bytes. */
  nativeImportWriteError: Error | null;
  nativeImportWriteErrorAfterBytes: number;
  onNativeImportChunk:
    | ((event: {
        sourceUri: string;
        destinationUri: string;
        operationId: string;
        offset: number;
        bytes: number;
      }) => void)
    | null;
}

interface FakeHandleContext {
  uri: string;
  mode: string;
  position: number;
  closed: boolean;
  emptyContentHandle: boolean;
}

function cloneBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

class FakeFileSystemStore {
  readonly files = new Map<string, Uint8Array>();
  readonly directories = new Set<string>(['file:///doc/', 'file:///doc/jamsync/tracks/']);
  readonly counters: FakeFsCounters = this.freshCounters();
  readonly config: FakeFsConfig = this.freshConfig();
  readonly importProgressListeners = new Set<
    (event: { operationId: string; bytesCopied: number; totalBytes: number }) => void
  >();
  readonly importCancellationFlags = new Map<string, boolean>();
  openHandles = 0;

  freshCounters(): FakeFsCounters {
    return {
      nativeOpenCalls: 0,
      nativeReadCalls: 0,
      nativeReadBytes: 0,
      nativeDigestCalls: 0,
      nativeDigestBytes: 0,
      nativeWriteCalls: 0,
      nativeWriteBytes: 0,
      nativeImportCalls: 0,
      nativeImportReadCalls: 0,
      nativeImportWriteCalls: 0,
      nativeImportBytes: 0,
      nativeImportCancelCalls: 0,
      nativeImportProgressEvents: 0,
      legacyReadCalls: 0,
      legacyReadBytes: 0,
      legacyCopyCalls: 0,
      legacyMoveCalls: 0,
      legacyDeleteCalls: 0,
    };
  }

  freshConfig(): FakeFsConfig {
    return {
      contentHandleEmpty: false,
      failNativeOpen: false,
      nativeDigestAvailable: true,
      failNativeDigest: false,
      nativeDigestOverride: null,
      onNativeDigest: null,
      failNativeWrite: false,
      failNativeWriteAfterBytes: null,
      failNativeMove: false,
      failLegacyMove: false,
      legacyReadError: null,
      onNativeRead: null,
      onNativeWrite: null,
      onNativeMove: null,
      onLegacyMove: null,
      fetchImpl: null,
      nativeImportModuleAvailable: true,
      nativeImportUnknownSize: false,
      nativeImportReadError: null,
      nativeImportReadErrorAfterBytes: 0,
      nativeImportWriteError: null,
      nativeImportWriteErrorAfterBytes: 0,
      onNativeImportChunk: null,
    };
  }

  reset(): void {
    this.files.clear();
    this.directories.clear();
    this.directories.add('file:///doc/');
    this.directories.add('file:///doc/jamsync/tracks/');
    Object.assign(this.counters, this.freshCounters());
    Object.assign(this.config, this.freshConfig());
    this.importProgressListeners.clear();
    this.importCancellationFlags.clear();
    this.openHandles = 0;
  }

  putFile(uri: string, bytes: Uint8Array): void {
    this.files.set(uri, cloneBytes(bytes));
  }

  getFile(uri: string): Uint8Array | null {
    const data = this.files.get(uri);
    return data ? cloneBytes(data) : null;
  }

  openHandle(uri: string, mode: string): FakeHandle {
    this.counters.nativeOpenCalls += 1;
    if (this.config.failNativeOpen) throw new Error('Native file open failed');
    const emptyContentHandle =
      this.config.contentHandleEmpty && /^content:/i.test(uri);
    if (mode === 'wa') {
      const data = this.files.get(uri);
      if (data) return new FakeHandle(this, { uri, mode, position: data.byteLength, closed: false, emptyContentHandle });
    } else if (mode === 'wt') {
      this.files.set(uri, new Uint8Array(0));
    }
    return new FakeHandle(this, { uri, mode, position: 0, closed: false, emptyContentHandle });
  }
}

class FakeHandle {
  private readonly store: FakeFileSystemStore;
  private readonly context: FakeHandleContext;

  constructor(store: FakeFileSystemStore, context: FakeHandleContext) {
    this.store = store;
    this.context = context;
    this.store.openHandles += 1;
  }

  get offset(): number | null {
    return this.context.closed ? null : this.context.position;
  }

  set offset(value: number | null) {
    if (this.context.closed) throw new Error('Handle is closed');
    if (value === null) return;
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid offset');
    if (this.context.emptyContentHandle) {
      // Some unseekable content provider descriptors accept no seek.
      this.context.position = 0;
      return;
    }
    this.context.position = value;
  }

  get size(): number | null {
    if (this.context.closed) return null;
    if (this.context.emptyContentHandle) return 0;
    return this.store.files.get(this.context.uri)?.byteLength ?? 0;
  }

  async readBytes(length: number): Promise<Uint8Array> {
    if (this.context.closed) throw new Error('Handle is closed');
    if (this.context.mode !== 'r' && this.context.mode !== 'rw') {
      throw new Error('Cannot read. File opened in write-only mode.');
    }
    this.store.counters.nativeReadCalls += 1;
    if (this.context.emptyContentHandle) return new Uint8Array(0);
    const data = this.store.files.get(this.context.uri);
    if (!data) throw new Error('ENOENT');
    const start = this.context.position;
    const end = Math.min(data.byteLength, start + length);
    if (end <= start) return new Uint8Array(0);
    const chunk = data.slice(start, end);
    this.context.position = end;
    this.store.counters.nativeReadBytes += chunk.byteLength;
    this.store.config.onNativeRead?.(this.context.uri, start, chunk.byteLength);
    return chunk;
  }

  async writeBytes(bytes: Uint8Array): Promise<void> {
    if (this.context.closed) throw new Error('Handle is closed');
    if (this.context.mode === 'r') {
      throw new Error('Cannot write. File opened in read-only mode.');
    }
    if (this.store.config.failNativeWrite) throw new Error('Native write failed');
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes as ArrayBuffer);
    const copy = cloneBytes(data);
    const failAfter = this.store.config.failNativeWriteAfterBytes;
    if (failAfter !== null) this.store.config.failNativeWriteAfterBytes = null;
    const written =
      failAfter === null
        ? copy
        : copy.subarray(0, Math.max(0, Math.min(copy.byteLength, failAfter)));
    let stored = this.store.files.get(this.context.uri) ?? new Uint8Array(0);
    if (this.context.mode === 'wa') {
      this.context.position = stored.byteLength;
    }
    const start = this.context.position;
    const end = start + written.byteLength;
    if (end > stored.byteLength) {
      const grown = new Uint8Array(end);
      grown.set(stored);
      stored = grown;
    }
    stored.set(written, start);
    this.store.files.set(this.context.uri, stored);
    this.context.position = end;
    this.store.counters.nativeWriteCalls += 1;
    this.store.counters.nativeWriteBytes += written.byteLength;
    if (failAfter !== null) {
      throw new Error('Native write failed partway');
    }
    this.store.config.onNativeWrite?.(this.context.uri, start, written.byteLength);
  }

  close(): void {
    if (this.context.closed) return;
    this.context.closed = true;
    this.store.openHandles -= 1;
  }
}

class FakeFile {
  readonly uri: string;
  readonly digest?: (algorithm: string) => Promise<string>;

  constructor(...parts: (string | { uri?: string })[]) {
    const normalized = parts.map((part) => {
      if (typeof part === 'string') return part;
      return part && typeof part.uri === 'string' ? part.uri : '';
    });
    this.uri = normalized.length === 1 ? normalized[0] ?? '' : normalized.join('/').replace(/\/+/g, '/');
    if (store.config.nativeDigestAvailable) {
      this.digest = async (algorithm: string) => {
        store.counters.nativeDigestCalls += 1;
        store.config.onNativeDigest?.(this.uri, algorithm);
        if (algorithm !== 'SHA-256') throw new Error(`Unsupported digest: ${algorithm}`);
        if (store.config.failNativeDigest) throw new Error('Native digest failed');
        const data = store.files.get(this.uri);
        if (!data) throw new Error('ENOENT');
        store.counters.nativeDigestBytes += data.byteLength;
        if (store.config.nativeDigestOverride !== null) {
          return store.config.nativeDigestOverride;
        }
        return createHash('sha256').update(data).digest('hex');
      };
    }
  }

  get exists(): boolean {
    return store.files.has(this.uri);
  }

  get size(): number {
    return store.files.get(this.uri)?.byteLength ?? 0;
  }

  create(options: { intermediates?: boolean; overwrite?: boolean } = {}): void {
    if (store.files.has(this.uri) && !options.overwrite) {
      throw new Error('Destination already exists');
    }
    if (store.files.has(this.uri) && options.overwrite) {
      store.files.delete(this.uri);
    }
    if (options.intermediates) {
      const slash = this.uri.lastIndexOf('/');
      if (slash > 0) store.directories.add(this.uri.slice(0, slash + 1));
    }
    store.files.set(this.uri, new Uint8Array(0));
  }

  open(mode: string = 'rw'): FakeHandle {
    return store.openHandle(this.uri, mode);
  }

  async move(destination: FakeFile | string, options: { overwrite?: boolean } = {}): Promise<void> {
    const target = typeof destination === 'string' ? destination : destination.uri;
    if (store.config.failNativeMove) throw new Error('Native move failed');
    await store.config.onNativeMove?.(this.uri, target);
    const data = store.files.get(this.uri);
    if (!data) throw new Error('Source does not exist');
    if (store.files.has(target) && !options.overwrite) {
      throw new Error('Destination already exists');
    }
    if (store.files.has(target) && options.overwrite) store.files.delete(target);
    store.files.set(target, data);
    store.files.delete(this.uri);
  }

  async copy(destination: FakeFile | string, options: { overwrite?: boolean } = {}): Promise<void> {
    const target = typeof destination === 'string' ? destination : destination.uri;
    const data = store.files.get(this.uri);
    if (!data) throw new Error('Source does not exist');
    if (store.files.has(target) && !options.overwrite) {
      throw new Error('Destination already exists');
    }
    store.files.set(target, cloneBytes(data));
  }
}

const store = new FakeFileSystemStore();

const NATIVE_IMPORT_CHUNK_BYTES = 256 * 1024;

function nativeImportError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function appendDestinationBytes(uri: string, chunk: Uint8Array): void {
  const existing = store.files.get(uri) ?? new Uint8Array(0);
  const next = new Uint8Array(existing.byteLength + chunk.byteLength);
  next.set(existing);
  next.set(chunk, existing.byteLength);
  store.files.set(uri, next);
}

function sourceScheme(uri: string): string | null {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(uri);
  if (match) return match[1]!.toLowerCase();
  return uri.startsWith('/') ? 'file' : null;
}

function emitImportProgress(operationId: string, bytesCopied: number, totalBytes: number): void {
  store.counters.nativeImportProgressEvents += 1;
  for (const listener of [...store.importProgressListeners]) {
    try {
      listener({ operationId, bytesCopied, totalBytes });
    } catch {
      // Native events are delivered out-of-band; listener errors must not
      // break the copy loop.
    }
  }
}

const fakeJamSyncFilesModule = {
  async copyAndHashAsync(
    sourceUri: string,
    destinationUri: string,
    operationId: string,
    _progressIntervalMs: number,
  ): Promise<{ sha256: string; sizeBytes: number }> {
    store.counters.nativeImportCalls += 1;
    let destinationCreated = false;
    const cancelled = () => store.importCancellationFlags.get(operationId) === true;
    const cancelledError = () => nativeImportError('ERR_IMPORT_CANCELLED', 'Import cancelled');

    try {
      if (cancelled()) throw cancelledError();
      const scheme = sourceScheme(sourceUri);
      if (scheme !== 'file' && scheme !== 'content') {
        throw nativeImportError(
          'ERR_IMPORT_UNSUPPORTED_SOURCE',
          `Unsupported import source URI: ${sourceUri}`,
        );
      }
      const destinationScheme = destinationUri.startsWith('/')
        ? 'file'
        : /^file:/i.test(destinationUri)
          ? 'file'
          : null;
      if (destinationScheme !== 'file') {
        throw nativeImportError(
          'ERR_IMPORT_DESTINATION',
          `Unable to write import destination: Unsupported destination URI: ${destinationUri}`,
        );
      }

      const data = store.files.get(sourceUri);
      if (!data) {
        throw nativeImportError(
          'ERR_IMPORT_SOURCE',
          `Unable to read import source: File not found: ${sourceUri}`,
        );
      }

      store.files.set(destinationUri, new Uint8Array(0));
      destinationCreated = true;
      const hash = createHash('sha256');
      const totalBytes = store.config.nativeImportUnknownSize ? -1 : data.byteLength;
      let offset = 0;

      while (offset < data.byteLength) {
        if (cancelled()) throw cancelledError();
        if (
          store.config.nativeImportReadError &&
          offset >= store.config.nativeImportReadErrorAfterBytes
        ) {
          throw nativeImportError(
            'ERR_IMPORT_SOURCE',
            `Unable to read import source: ${store.config.nativeImportReadError.message}`,
          );
        }
        const chunk = data.subarray(
          offset,
          Math.min(data.byteLength, offset + NATIVE_IMPORT_CHUNK_BYTES),
        );
        store.counters.nativeImportReadCalls += 1;

        if (
          store.config.nativeImportWriteError &&
          offset + chunk.byteLength > store.config.nativeImportWriteErrorAfterBytes
        ) {
          const allowed = Math.max(
            0,
            Math.min(
              chunk.byteLength,
              store.config.nativeImportWriteErrorAfterBytes - offset,
            ),
          );
          if (allowed > 0) {
            appendDestinationBytes(destinationUri, chunk.subarray(0, allowed));
            store.counters.nativeImportWriteCalls += 1;
            store.counters.nativeImportBytes += allowed;
          }
          throw nativeImportError(
            'ERR_IMPORT_DESTINATION',
            `Unable to write import destination: ${store.config.nativeImportWriteError.message}`,
          );
        }

        appendDestinationBytes(destinationUri, chunk);
        store.counters.nativeImportWriteCalls += 1;
        store.counters.nativeImportBytes += chunk.byteLength;
        hash.update(chunk);
        offset += chunk.byteLength;
        store.config.onNativeImportChunk?.({
          sourceUri,
          destinationUri,
          operationId,
          offset,
          bytes: chunk.byteLength,
        });
        if (cancelled()) throw cancelledError();
        emitImportProgress(operationId, offset, totalBytes);
        if (cancelled()) throw cancelledError();
      }

      return { sha256: hash.digest('hex'), sizeBytes: offset };
    } catch (error) {
      if (destinationCreated) store.files.delete(destinationUri);
      throw error;
    } finally {
      store.importCancellationFlags.delete(operationId);
    }
  },

  async cancelAsync(operationId: string): Promise<void> {
    store.counters.nativeImportCancelCalls += 1;
    store.importCancellationFlags.set(operationId, true);
  },

  addListener(
    eventName: string,
    listener: (event: { operationId: string; bytesCopied: number; totalBytes: number }) => void,
  ): { remove(): void } {
    if (eventName !== 'importProgress') {
      return { remove: () => undefined };
    }
    store.importProgressListeners.add(listener);
    return {
      remove: () => {
        store.importProgressListeners.delete(listener);
      },
    };
  },
};

export const expoModule = {
  requireOptionalNativeModule(name: string) {
    if (name !== 'JamSyncFiles') return null;
    return store.config.nativeImportModuleAvailable ? fakeJamSyncFilesModule : null;
  },
};

export const fakeFs = {
  get files() {
    return store.files;
  },
  get directories() {
    return store.directories;
  },
  get counters() {
    return store.counters;
  },
  get config() {
    return store.config;
  },
  get openHandles() {
    return store.openHandles;
  },
  get nativeImportListenerCount() {
    return store.importProgressListeners.size;
  },
  reset: () => store.reset(),
  putFile: (uri: string, bytes: Uint8Array) => store.putFile(uri, bytes),
  getFile: (uri: string) => store.getFile(uri),
  filesCount: () => store.files.size,
  fileUris: () => [...store.files.keys()],
};

export const documentDirectory = 'file:///doc/';
export const cacheDirectory = 'file:///cache/';
export const tracksDirectory = 'file:///doc/jamsync/tracks/';

export const expoFileSystemModule = {
  File: FakeFile,
  FileMode: {
    ReadWrite: 'rw',
    ReadOnly: 'r',
    WriteOnly: 'w',
    Append: 'wa',
    Truncate: 'wt',
  },
};

export const expoFileSystemLegacyModule = {
  documentDirectory,
  cacheDirectory,
  EncodingType: { Base64: 'base64' },
  getInfoAsync: async (uri: string) => {
    if (store.directories.has(uri) || uri.endsWith('/')) {
      return { exists: store.directories.has(uri), isDirectory: true };
    }
    const data = store.files.get(uri);
    if (!data) return { exists: false, isDirectory: false };
    return { exists: true, isDirectory: false, size: data.byteLength };
  },
  makeDirectoryAsync: async (uri: string) => {
    store.directories.add(uri.endsWith('/') ? uri : `${uri}/`);
  },
  readDirectoryAsync: async (uri: string) => {
    const prefix = uri.endsWith('/') ? uri : `${uri}/`;
    const entries: string[] = [];
    for (const fileUri of store.files.keys()) {
      if (fileUri.startsWith(prefix)) {
        const rest = fileUri.slice(prefix.length);
        if (!rest.includes('/')) entries.push(rest);
      }
    }
    return entries;
  },
  deleteAsync: async (uri: string, options?: { idempotent?: boolean }) => {
    store.counters.legacyDeleteCalls += 1;
    if (!store.files.delete(uri) && !options?.idempotent) {
      throw new Error('File does not exist');
    }
  },
  readAsStringAsync: async (
    uri: string,
    options?: { position?: number; length?: number; encoding?: string },
  ) => {
    if (store.config.legacyReadError) throw store.config.legacyReadError;
    const data = store.files.get(uri);
    if (!data) throw new Error('ENOENT');
    const position = options?.position ?? 0;
    const length = options?.length ?? data.byteLength;
    const slice = data.subarray(position, Math.min(data.byteLength, position + length));
    store.counters.legacyReadCalls += 1;
    store.counters.legacyReadBytes += slice.byteLength;
    return Buffer.from(slice).toString('base64');
  },
  copyAsync: async ({ from, to }: { from: string; to: string }) => {
    store.counters.legacyCopyCalls += 1;
    const data = store.files.get(from);
    if (!data) throw new Error('ENOENT');
    store.files.set(to, cloneBytes(data));
  },
  moveAsync: async ({ from, to }: { from: string; to: string }) => {
    store.counters.legacyMoveCalls += 1;
    if (store.config.failLegacyMove) throw new Error('Legacy move failed');
    await store.config.onLegacyMove?.(from, to);
    const data = store.files.get(from);
    if (!data) throw new Error('ENOENT');
    store.files.set(to, data);
    store.files.delete(from);
  },
};

export const expoFetchModule = {
  fetch: async (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
    const impl = store.config.fetchImpl ?? (globalThis.fetch as unknown as DownloadFetch);
    return impl(url, init ?? {});
  },
};

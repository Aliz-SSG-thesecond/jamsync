import { Buffer } from 'buffer';
import { File, FileMode, type FileHandle } from 'expo-file-system';
import * as FileSystem from 'expo-file-system/legacy';
import { fetch as expoFetch } from 'expo/fetch';
import { sha256 } from 'js-sha256';

import {
  downloadWithResume,
  type DownloadFetch,
  type DownloadResponseLike,
  type DownloadSink,
  type ResumableProgress,
} from './resumableDownload';
import type { TransferMetrics } from './transferMetrics';

const CHUNK_BYTES = 1024 * 1024;
const WRITE_CHUNK_BYTES = 512 * 1024;
const TRACKS_DIR = `${FileSystem.documentDirectory ?? ''}jamsync/tracks/`;
const PROMOTION_BACKUP_SUFFIX = '.bak';
const MANAGED_FILE_PATTERN = /^([a-f0-9]{64})\.([a-z0-9]{1,5})$/i;
const MANAGED_BACKUP_PATTERN = /^([a-f0-9]{64})\.([a-z0-9]{1,5})\.bak$/i;

/**
 * Paths currently owned by in-process operations. Startup reconciliation must
 * never remove or rewrite these files even if it runs while an import or
 * promotion is active.
 */
const activeImportStagingUris = new Set<string>();
const activePromotionUris = new Set<string>();

const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  'mp3',
  'm4a',
  'aac',
  'wav',
  'flac',
  'ogg',
  'oga',
  'opus',
  'aiff',
  'aif',
]);

const ARTWORK_PALETTE = [
  '#D6FF3F',
  '#FF6B57',
  '#7DA7FF',
  '#F5B8FF',
  '#FFD166',
  '#5EEAD4',
  '#FF9F68',
  '#B8F2E6',
] as const;

let tracksDirectoryReady = false;

export function tracksDirectory(): string {
  return TRACKS_DIR;
}

export async function ensureTracksDirectory(): Promise<void> {
  if (tracksDirectoryReady) return;
  const info = await FileSystem.getInfoAsync(TRACKS_DIR);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(TRACKS_DIR, { intermediates: true });
  }
  tracksDirectoryReady = true;
}

export function extensionFromUri(uri: string): string {
  const clean = uri.split('?')[0] ?? uri;
  const match = /\.([a-z0-9]{1,5})$/i.exec(clean);
  return match?.[1]?.toLowerCase() ?? 'mp3';
}

export function isSupportedAudioName(name: string): boolean {
  const clean = name.split('?')[0] ?? name;
  const match = /\.([a-z0-9]{1,5})$/i.exec(clean);
  return match ? SUPPORTED_AUDIO_EXTENSIONS.has(match[1]!.toLowerCase()) : false;
}

export function mimeFromExtension(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'mp3':
      return 'audio/mpeg';
    case 'm4a':
    case 'aac':
      return 'audio/mp4';
    case 'wav':
      return 'audio/wav';
    case 'flac':
      return 'audio/flac';
    case 'ogg':
    case 'oga':
      return 'audio/ogg';
    case 'opus':
      return 'audio/opus';
    case 'aiff':
    case 'aif':
      return 'audio/aiff';
    default:
      return 'audio/mpeg';
  }
}

export function extensionFromMime(mimeType: string): string {
  switch (mimeType) {
    case 'audio/mp4':
      return 'm4a';
    case 'audio/wav':
    case 'audio/x-wav':
      return 'wav';
    case 'audio/flac':
      return 'flac';
    case 'audio/ogg':
      return 'ogg';
    case 'audio/opus':
      return 'opus';
    case 'audio/aiff':
      return 'aiff';
    default:
      return 'mp3';
  }
}

export function artworkColorFor(seed: string): string {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return ARTWORK_PALETTE[hash % ARTWORK_PALETTE.length] as string;
}

export function parseTrackName(fileName: string): { title: string; artist: string } {
  const withoutExtension = fileName.replace(/\.[a-z0-9]{1,5}$/i, '').replaceAll('_', ' ').trim();
  const separator = withoutExtension.indexOf(' - ');
  if (separator > 0) {
    return {
      artist: withoutExtension.slice(0, separator).trim() || 'Unknown artist',
      title: withoutExtension.slice(separator + 3).trim() || 'Untitled',
    };
  }
  return { title: withoutExtension || 'Untitled', artist: 'Unknown artist' };
}

function abortError(message = 'Import cancelled'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isContentUri(uri: string): boolean {
  return /^content:/i.test(uri);
}

interface SequentialFileReader {
  /** Native handle size when available; providers may report 0 or null. */
  readonly size: number | null;
  read(length: number): Promise<Uint8Array>;
  close(): void;
}

/**
 * Open the new expo-file-system handle for sequential reads. Native handles
 * avoid the legacy reader's Base64 bridge round-trip and its repeated
 * skip-from-zero seek for every positioned read. Returns null when a provider
 * (for example some SAF/content:// sources) cannot supply a random-access
 * handle so callers can fall back to the legacy streaming reader.
 */
function openNativeFileReader(uri: string): SequentialFileReader | null {
  try {
    const file = new File(uri);
    const handle = file.open(FileMode.ReadOnly);
    if (typeof handle.readBytes !== 'function') {
      handle.close();
      return null;
    }
    let closed = false;
    let size: number | null = null;
    try {
      if (typeof handle.size === 'number' && Number.isFinite(handle.size) && handle.size >= 0) {
        size = handle.size;
      }
    } catch {
      // A content provider may not expose a descriptor size.
    }
    return {
      size,
      async read(length: number) {
        const bytes = await handle.readBytes(length);
        return bytes instanceof Uint8Array
          ? bytes
          : new Uint8Array(bytes as unknown as ArrayBuffer);
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          handle.close();
        } catch {
          // The handle may already be closed after an I/O failure.
        }
      },
    };
  } catch {
    return null;
  }
}

function decodeBase64Chunk(base64: string): Uint8Array {
  if (base64.length === 0) return new Uint8Array(0);
  const decoded = Buffer.from(base64, 'base64');
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

async function countContentUriBytes(uri: string): Promise<number> {
  const reader = openNativeFileReader(uri);
  if (reader) {
    let position = 0;
    try {
      while (true) {
        const chunk = await reader.read(CHUNK_BYTES);
        if (chunk.byteLength <= 0) break;
        position += chunk.byteLength;
      }
      // Some Android content providers expose a descriptor whose native
      // FileChannel reports zero length. Fall back to the stream reader so a
      // non-empty provider file is never mistaken for an empty one.
      if (position > 0 || !isContentUri(uri)) return position;
    } catch {
      // Fall through to the legacy reader when the provider rejects handles.
    } finally {
      reader.close();
    }
  }

  let position = 0;
  let emptyChunks = 0;
  while (true) {
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
      position,
      length: CHUNK_BYTES,
    });
    if (base64.length === 0) break;
    const decoded = decodeBase64Chunk(base64);
    if (decoded.byteLength <= 0) {
      emptyChunks += 1;
      if (emptyChunks >= 2) throw new Error('Could not measure that audio file.');
      position += 1;
      continue;
    }
    emptyChunks = 0;
    position += decoded.byteLength;
  }
  return position;
}

export async function statFileSize(uri: string): Promise<number> {
  // Android's legacy getInfoAsync reports InputStream.available() for
  // content:// URIs, which is a buffer hint rather than the file length.
  if (isContentUri(uri)) return countContentUriBytes(uri);
  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists || info.isDirectory) throw new Error('File is not readable');
  const size = 'size' in info && typeof info.size === 'number' ? info.size : -1;
  if (size < 0) throw new Error('File is not readable');
  return size;
}

export interface Sha256Options {
  signal?: AbortSignal;
  onProgress?: (bytesRead: number, totalBytes: number) => void;
  /** Size already read via `statFileSize`, saving a duplicate native stat. */
  knownSize?: number;
}

export interface FileFingerprint {
  sha256: string;
  sizeBytes: number;
}

async function fingerprintNative(
  uri: string,
  size: number | null,
  options: Sha256Options,
): Promise<FileFingerprint | null> {
  const reader = openNativeFileReader(uri);
  if (!reader) return null;
  const hash = sha256.create();
  let position = 0;
  try {
    while (size === null || position < size) {
      if (options.signal?.aborted) throw abortError();
      const length = size === null ? CHUNK_BYTES : Math.min(CHUNK_BYTES, size - position);
      let chunk: Uint8Array;
      try {
        chunk = await reader.read(length);
      } catch (error) {
        if (options.signal?.aborted || isAbortError(error)) throw abortError();
        if (position === 0) return null;
        throw error;
      }
      if (options.signal?.aborted) throw abortError();
      if (chunk.byteLength <= 0) {
        // Let the legacy reader handle genuinely empty/unseekable content
        // providers; the native handle may report zero length for them.
        if (position === 0) return null;
        if (size !== null) throw new Error('File ended while it was being fingerprinted');
        break;
      }
      hash.update(chunk);
      position += chunk.byteLength;
      options.onProgress?.(size === null ? position : Math.min(size, position), size ?? 0);
    }
    return {
      sha256: hash.hex(),
      sizeBytes: size === null ? position : Math.min(size, position),
    };
  } finally {
    reader.close();
  }
}

async function fingerprintLegacy(
  uri: string,
  size: number | null,
  options: Sha256Options,
): Promise<FileFingerprint> {
  const hash = sha256.create();
  let position = 0;
  while (size === null || position < size) {
    if (options.signal?.aborted) throw abortError();
    const length = size === null ? CHUNK_BYTES : Math.min(CHUNK_BYTES, size - position);
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
      position,
      length,
    });
    if (options.signal?.aborted) throw abortError();
    if (base64.length === 0) {
      if (size !== null) throw new Error('File ended while it was being fingerprinted');
      break;
    }
    const chunk = decodeBase64Chunk(base64);
    if (chunk.byteLength <= 0) {
      if (size !== null) throw new Error('File ended while it was being fingerprinted');
      break;
    }
    hash.update(chunk);
    position += chunk.byteLength;
    options.onProgress?.(size === null ? position : Math.min(size, position), size ?? 0);
  }
  return { sha256: hash.hex(), sizeBytes: size === null ? position : Math.min(size, position) };
}

/**
 * Streaming SHA-256. Local and provider-handle files are read sequentially
 * through the new expo-file-system FileHandle API (no Base64 conversion, no
 * repeated skip-from-zero seeks). Content URIs without handle support fall
 * back to the legacy positioned reader. The whole file is never loaded into
 * memory and cancellation is checked between chunks.
 */
export async function fingerprintFile(
  uri: string,
  options: Sha256Options = {},
): Promise<FileFingerprint> {
  if (options.signal?.aborted) throw abortError();
  const size =
    typeof options.knownSize === 'number'
      ? options.knownSize
      : isContentUri(uri)
        ? null
        : await statFileSize(uri);
  if (size !== null && size <= 0) {
    return { sha256: sha256.create().hex(), sizeBytes: 0 };
  }
  const native = await fingerprintNative(uri, size, options);
  if (native) return native;
  return fingerprintLegacy(uri, size, options);
}

export async function sha256File(uri: string, options: Sha256Options = {}): Promise<string> {
  return (await fingerprintFile(uri, options)).sha256;
}

export interface ImportedAudio {
  sha256: string;
  uri: string;
  sizeBytes: number;
  mimeType: string;
  title: string;
  artist: string;
  artworkColor: string;
  originalName: string;
}

async function copyStreamingNative(
  sourceUri: string,
  destination: File,
  expectedSizeBytes: number,
  options: { signal?: AbortSignal; onPhase?: (phase: 'copying', ratio: number) => void },
): Promise<boolean> {
  const reader = openNativeFileReader(sourceUri);
  if (!reader) return false;
  let writer: FileHandle | null = null;
  try {
    destination.create({ intermediates: true, overwrite: true });
    writer = destination.open(FileMode.WriteOnly);
    let copied = 0;
    while (expectedSizeBytes <= 0 || copied < expectedSizeBytes) {
      if (options.signal?.aborted) throw abortError();
      const length =
        expectedSizeBytes > 0
          ? Math.min(CHUNK_BYTES, expectedSizeBytes - copied)
          : CHUNK_BYTES;
      let chunk: Uint8Array;
      try {
        chunk = await reader.read(length);
      } catch (error) {
        if (options.signal?.aborted || isAbortError(error)) throw abortError();
        if (copied === 0) return false;
        throw error;
      }
      if (options.signal?.aborted) throw abortError();
      if (chunk.byteLength <= 0) {
        if (copied === 0) return false;
        if (expectedSizeBytes > 0 && copied < expectedSizeBytes) {
          throw new Error(
            `Import copy was incomplete (${copied} of ${expectedSizeBytes} bytes)`,
          );
        }
        break;
      }
      await writer.writeBytes(chunk as Uint8Array<ArrayBuffer>);
      copied += chunk.byteLength;
      options.onPhase?.(
        'copying',
        expectedSizeBytes > 0 ? Math.min(0.99, copied / expectedSizeBytes) : 0.99,
      );
    }
    return true;
  } finally {
    reader.close();
    if (writer) {
      try {
        writer.close();
      } catch {
        // Already closed after a failed write.
      }
    }
  }
}

async function moveLocalFile(from: string, to: string): Promise<void> {
  try {
    const source = new File(from);
    if (typeof source.move === 'function') {
      await source.move(new File(to), { overwrite: true });
      return;
    }
  } catch {
    // Fall through to the legacy move for providers or older implementations.
  }
  await FileSystem.moveAsync({ from, to });
}

function promotionBackupUri(destination: string): string {
  return `${destination}${PROMOTION_BACKUP_SUFFIX}`;
}

async function isManagedDestinationValid(uri: string): Promise<boolean> {
  const name = uri.split('/').pop() ?? uri;
  const match = MANAGED_FILE_PATTERN.exec(name);
  const digest = match?.[1]?.toLowerCase();
  if (!digest) return false;
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists || info.isDirectory) return false;
    const size = 'size' in info && typeof info.size === 'number' ? info.size : -1;
    if (size <= 0) return false;
    const actual = await sha256File(uri, { knownSize: size });
    return actual.toLowerCase() === digest;
  } catch {
    return false;
  }
}

/**
 * Resolve an interrupted replacement backup conservatively:
 * - destination missing -> restore the backup;
 * - destination exists and hashes to its filename digest -> keep destination,
 *   remove the stale backup;
 * - destination exists but is partial/corrupt/unmanaged -> restore backup over it.
 */
async function resolvePromotionBackup(
  destination: string,
  backup: string,
): Promise<'none' | 'restored' | 'removedBackup'> {
  if (!(await fileExists(backup))) return 'none';
  if (!(await fileExists(destination))) {
    await moveLocalFile(backup, destination);
    return 'restored';
  }
  if (await isManagedDestinationValid(destination)) {
    await deleteLocalFile(backup);
    return (await fileExists(backup)) ? 'none' : 'removedBackup';
  }
  await moveLocalFile(backup, destination);
  return 'restored';
}

/**
 * Replace a destination without relying on expo's native overwrite, which
 * deletes the target before moving on both Android and iOS. When a destination
 * already exists, move it to a deterministic `.bak` sibling first, promote the
 * validated source, then remove the backup. If the promotion move fails, the
 * backup is restored immediately; if the app terminates mid-sequence, startup
 * reconciliation resolves the same backup deterministically.
 */
async function replaceLocalFileSafely(from: string, to: string): Promise<void> {
  const backup = promotionBackupUri(to);
  activePromotionUris.add(to);
  activePromotionUris.add(backup);
  try {
    if (await fileExists(backup)) {
      await resolvePromotionBackup(to, backup);
    }
    if (!(await fileExists(to))) {
      await moveLocalFile(from, to);
      return;
    }
    await moveLocalFile(to, backup);
    try {
      await moveLocalFile(from, to);
    } catch (error) {
      try {
        await resolvePromotionBackup(to, backup);
      } catch {
        // Leave the backup in place for startup reconciliation.
      }
      throw error;
    }
    await deleteLocalFile(backup);
  } finally {
    activePromotionUris.delete(to);
    activePromotionUris.delete(backup);
  }
}

/** Promote a fully written/verified import staging file with backup recovery. */
export async function promoteImportedAudio(stagingUri: string, destination: string): Promise<void> {
  await replaceLocalFileSafely(stagingUri, destination);
}

let importStagingSequence = 0;

function nextImportStagingUri(): string {
  importStagingSequence += 1;
  return `${TRACKS_DIR}.import-${Date.now().toString(36)}-${importStagingSequence}.importing`;
}

export interface StageImportOptions {
  signal?: AbortSignal;
  onPhase?: (phase: 'copying' | 'hashing', ratio: number) => void;
  /** Internal: caller keeps the staging path protected until it releases it. */
  retainActive?: boolean;
}

/** Release a staging lease retained by an import that outlives staging itself. */
export function releaseImportStagingLease(stagingUri: string): void {
  activeImportStagingUris.delete(stagingUri);
}

export interface StagedImport {
  sha256: string;
  sizeBytes: number;
  stagingUri: string;
}

async function stageNativeImportWithHash(
  sourceUri: string,
  stagingFile: File,
  stagingUri: string,
  options: StageImportOptions,
): Promise<StagedImport | null> {
  const reader = openNativeFileReader(sourceUri);
  if (!reader) return null;
  const hash = sha256.create();
  let writer: FileHandle | null = null;
  let copied = 0;
  try {
    stagingFile.create({ intermediates: true, overwrite: true });
    writer = stagingFile.open(FileMode.WriteOnly);
    // A local file's 0 means genuinely empty; a content provider's 0 may mean
    // "size unavailable", so read until EOF in that case.
    const knownSize =
      reader.size !== null && reader.size > 0
        ? reader.size
        : isContentUri(sourceUri)
          ? null
          : 0;
    while (knownSize === null || copied < knownSize) {
      if (options.signal?.aborted) throw abortError();
      const length =
        knownSize === null ? CHUNK_BYTES : Math.min(CHUNK_BYTES, knownSize - copied);
      let chunk: Uint8Array;
      try {
        chunk = await reader.read(length);
      } catch (error) {
        if (options.signal?.aborted || isAbortError(error)) throw abortError();
        if (copied === 0) return null;
        throw error;
      }
      if (options.signal?.aborted) throw abortError();
      if (chunk.byteLength <= 0) {
        if (copied === 0 && isContentUri(sourceUri)) return null;
        if (knownSize !== null && copied < knownSize) {
          throw new Error(
            `Import copy was incomplete (${copied} of ${knownSize} bytes)`,
          );
        }
        break;
      }
      if (knownSize !== null && copied + chunk.byteLength > knownSize) {
        chunk = chunk.subarray(0, knownSize - copied);
      }
      // Start the native write, hash the chunk on the JS thread while that
      // write is in flight, then wait for both. On failure staging is removed.
      const writePromise = writer.writeBytes(chunk as Uint8Array<ArrayBuffer>);
      hash.update(chunk);
      await writePromise;
      copied += chunk.byteLength;
      options.onPhase?.(
        'copying',
        knownSize !== null && knownSize > 0
          ? Math.min(0.99, copied / knownSize)
          : 0,
      );
      if (options.signal?.aborted) throw abortError();
    }
    return {
      sha256: hash.hex(),
      sizeBytes: copied,
      stagingUri,
    };
  } finally {
    reader.close();
    if (writer) {
      try {
        writer.close();
      } catch {
        // Already closed after a write failure.
      }
    }
  }
}

/**
 * Single-pass import: stream the picked file into a unique `.importing` file
 * while computing its SHA-256. Unique files then promote that same staging
 * file without re-reading the source; verified duplicates delete it. Native
 * handles avoid Base64/legacy positioned reads; content providers without a
 * readable handle use one native copyAsync followed by hashing the staging
 * copy (still never Base64-reading the source).
 */
export async function stageImportedAudioWithHash(
  pickedUri: string,
  options: StageImportOptions = {},
): Promise<StagedImport> {
  await ensureTracksDirectory();
  if (options.signal?.aborted) throw abortError();
  const stagingUri = nextImportStagingUri();
  activeImportStagingUris.add(stagingUri);
  let retainActive = false;
  try {
    await deleteLocalFile(stagingUri);
    options.onPhase?.('copying', 0);
    const stagingFile = new File(stagingUri);
    const canStream =
      typeof stagingFile.create === 'function' && typeof stagingFile.open === 'function';
    let staged: StagedImport | null = null;
    if (canStream) {
      staged = await stageNativeImportWithHash(pickedUri, stagingFile, stagingUri, options);
    }
    if (!staged) {
      if (canStream) await deleteLocalFile(stagingUri);
      if (options.signal?.aborted) throw abortError();
      await FileSystem.copyAsync({ from: pickedUri, to: stagingUri });
      if (options.signal?.aborted) throw abortError();
      const fingerprint = await fingerprintFile(stagingUri, {
        ...(options.signal ? { signal: options.signal } : {}),
        onProgress: (bytesRead, totalBytes) => {
          if (totalBytes > 0) {
            options.onPhase?.('hashing', Math.min(0.99, bytesRead / totalBytes));
          }
        },
      });
      if (options.signal?.aborted) throw abortError();
      staged = {
        sha256: fingerprint.sha256,
        sizeBytes: fingerprint.sizeBytes,
        stagingUri,
      };
    }
    if (staged.sizeBytes <= 0) throw new Error('That audio file is empty.');
    if (!(await fileExists(stagingUri))) {
      throw new Error('Imported staging file is missing');
    }
    options.onPhase?.('copying', 1);
    retainActive = options.retainActive === true;
    return staged;
  } catch (error) {
    await deleteLocalFile(stagingUri);
    if (options.signal?.aborted || isAbortError(error)) throw abortError();
    throw error;
  } finally {
    if (!retainActive) activeImportStagingUris.delete(stagingUri);
  }
}

/**
 * Copy a picked file into a staging file beside its final fingerprint path,
 * verify the copied byte count and atomically move it into place. The staging
 * suffix ensures a cancelled/interrupted copy never looks like a library file.
 */
export async function stageImportedAudio(
  pickedUri: string,
  destination: string,
  expectedSizeBytes: number,
  options: { signal?: AbortSignal; onPhase?: (phase: 'copying', ratio: number) => void } = {},
): Promise<void> {
  await ensureTracksDirectory();
  if (options.signal?.aborted) throw abortError();
  const staging = `${destination}.importing`;
  activeImportStagingUris.add(staging);
  try {
    await deleteLocalFile(staging);
    options.onPhase?.('copying', 0);
    const stagingFile = new File(staging);
    const canStream =
      typeof stagingFile.create === 'function' && typeof stagingFile.open === 'function';
    if (canStream) {
      let copied = false;
      try {
        copied = await copyStreamingNative(pickedUri, stagingFile, expectedSizeBytes, options);
      } catch (error) {
        if (options.signal?.aborted || isAbortError(error)) throw abortError();
        throw error;
      }
      if (!copied) {
        // The source handle could not be opened/read (for example an
        // unseekable provider). Legacy copyAsync uses a single native stream
        // copy and avoids the positioned Base64 read loop's O(n²) skipping.
        await deleteLocalFile(staging);
        await FileSystem.copyAsync({ from: pickedUri, to: staging });
      }
    } else {
      // Compatibility fallback for older/mocked filesystems without the new
      // File handle API. Progress has no per-chunk signal in this path.
      await FileSystem.copyAsync({ from: pickedUri, to: staging });
    }
    if (options.signal?.aborted) throw abortError();
    const copiedSize = await statFileSize(staging);
    if (expectedSizeBytes > 0 && copiedSize !== expectedSizeBytes) {
      throw new Error(
        `Import copy was incomplete (${copiedSize} of ${expectedSizeBytes} bytes)`,
      );
    }
    await replaceLocalFileSafely(staging, destination);
    options.onPhase?.('copying', 1);
  } catch (error) {
    await deleteLocalFile(staging);
    throw error;
  } finally {
    activeImportStagingUris.delete(staging);
  }
}

export function importMetadataFor(
  digest: string,
  pickedUri: string,
  sizeBytes: number,
  originalName?: string,
  destinationUri?: string,
): ImportedAudio {
  const extension = extensionFromUri(originalName ?? pickedUri);
  const uri = destinationUri ?? `${TRACKS_DIR}${digest}.${extension}`;
  const name =
    originalName ?? decodeURIComponent(pickedUri.split('/').pop() ?? 'Untitled.mp3');
  const { title, artist } = parseTrackName(name);
  return {
    sha256: digest,
    uri,
    sizeBytes,
    mimeType: mimeFromExtension(extension),
    title,
    artist,
    artworkColor: artworkColorFor(digest),
    originalName: name,
  };
}

/**
 * Copies a picked file into the app's permanent storage, named by its hash.
 * Kept for callers that only need a one-shot import; library.ts uses the
 * smaller steps above to check for duplicates before copying.
 */
export async function importAudioToLibrary(
  pickedUri: string,
  originalName?: string,
): Promise<ImportedAudio> {
  const fingerprint = await fingerprintFile(pickedUri);
  if (fingerprint.sizeBytes <= 0) throw new Error('That audio file is empty.');
  const metadata = importMetadataFor(
    fingerprint.sha256,
    pickedUri,
    fingerprint.sizeBytes,
    originalName,
  );
  const info = await FileSystem.getInfoAsync(metadata.uri);
  if (!info.exists) {
    await stageImportedAudio(pickedUri, metadata.uri, fingerprint.sizeBytes);
  }
  return metadata;
}

export interface DownloadProgress {
  bytesWritten: number;
  totalBytes: number;
  ratio: number;
  resumedFrom?: number;
}

function abortedDownloadError(): Error {
  const error = new Error('Download was cancelled');
  error.name = 'AbortError';
  return error;
}

function readableFileSize(file: File): number {
  try {
    const size = file.size;
    return typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 0;
  } catch {
    return 0;
  }
}

async function hashExistingFile(
  uri: string,
  hash: ReturnType<typeof sha256.create>,
  expectedSizeBytes: number,
  signal?: AbortSignal,
  metrics?: TransferMetrics | null,
): Promise<number> {
  if (expectedSizeBytes <= 0) return 0;
  let position = 0;
  let fallbackToLegacy = false;
  const reader = openNativeFileReader(uri);
  if (reader) {
    try {
      while (position < expectedSizeBytes) {
        if (signal?.aborted) throw abortError();
        const length = Math.min(CHUNK_BYTES, expectedSizeBytes - position);
        const readStarted = metrics?.now();
        let chunk: Uint8Array;
        try {
          chunk = await reader.read(length);
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) throw abortError();
          if (position > 0) throw error;
          fallbackToLegacy = true;
          break;
        }
        if (signal?.aborted) throw abortError();
        if (chunk.byteLength <= 0) {
          if (position === 0 && isContentUri(uri)) {
            fallbackToLegacy = true;
            break;
          }
          throw new Error('Partial download ended while it was being hashed');
        }
        if (metrics && readStarted !== undefined) {
          metrics.record('guestResumeRead', metrics.now() - readStarted, chunk.byteLength);
          metrics.measureSync('guestSha256', chunk.byteLength, () => hash.update(chunk));
        } else {
          hash.update(chunk);
        }
        position += chunk.byteLength;
      }
      if (!fallbackToLegacy && position >= expectedSizeBytes) return position;
    } finally {
      reader.close();
    }
  }

  position = 0;
  while (position < expectedSizeBytes) {
    if (signal?.aborted) throw abortError();
    const length = Math.min(CHUNK_BYTES, expectedSizeBytes - position);
    const readStarted = metrics?.now();
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
      position,
      length,
    });
    if (signal?.aborted) throw abortError();
    if (base64.length === 0) {
      throw new Error('Partial download ended while it was being hashed');
    }
    const chunk = decodeBase64Chunk(base64);
    if (chunk.byteLength <= 0) {
      throw new Error('Partial download ended while it was being hashed');
    }
    if (metrics && readStarted !== undefined) {
      metrics.record('guestResumeRead', metrics.now() - readStarted, chunk.byteLength);
      metrics.measureSync('guestSha256', chunk.byteLength, () => hash.update(chunk));
    } else {
      hash.update(chunk);
    }
    position += chunk.byteLength;
  }
  return position;
}

interface HashingDownloadSink extends DownloadSink {
  digest(): string;
}

async function openExpoDownloadSink(
  uri: string,
  expectedBytes: number,
  signal?: AbortSignal,
  metrics?: TransferMetrics | null,
): Promise<HashingDownloadSink> {
  if (signal?.aborted) throw abortError();
  const file = new File(uri);
  if (!file.exists) {
    file.create({ intermediates: true, overwrite: true });
  }
  let currentSize = readableFileSize(file);
  let hash = sha256.create();
  // A resumed `.part` already contains bytes from an earlier attempt. Hash
  // them once, then continue hashing incoming chunks as they are persisted so
  // verification never needs to re-read the completed file.
  if (expectedBytes > 0 && currentSize > expectedBytes) {
    // Discard an oversized stale partial before hashing anything; the
    // downloader must restart from byte zero for this representation.
    file.create({ intermediates: true, overwrite: true });
    currentSize = 0;
  } else if (currentSize > 0) {
    try {
      currentSize = await hashExistingFile(uri, hash, currentSize, signal, metrics);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw abortError();
      // This partial's prefix cannot be hashed (I/O error or inconsistent
      // length). Discard it and start from byte zero instead of failing before
      // the resumable retry loop and leaving an unusable file in place.
      file.create({ intermediates: true, overwrite: true });
      currentSize = 0;
      hash = sha256.create();
    }
  }
  if (signal?.aborted) throw abortError();

  let handle = file.open(FileMode.Append);
  let closed = false;
  const buffer = new Uint8Array(WRITE_CHUNK_BYTES);
  let buffered = 0;

  const closeHandle = () => {
    try {
      handle.close();
    } catch {
      // Already closed after a failed write.
    }
  };

  const writeAndHash = async (bytes: Uint8Array) => {
    if (metrics) {
      await metrics.measure('guestSinkWrite', bytes.byteLength, () =>
        handle.writeBytes(bytes as Uint8Array<ArrayBuffer>),
      );
      metrics.measureSync('guestSha256', bytes.byteLength, () => hash.update(bytes));
    } else {
      await handle.writeBytes(bytes as Uint8Array<ArrayBuffer>);
      hash.update(bytes);
    }
    currentSize += bytes.byteLength;
  };

  const flush = async () => {
    if (buffered === 0) return;
    const length = buffered;
    // Clear the buffer before awaiting the native write. If the write fails
    // (including after a partial write), the persisted file is the source of
    // truth on retry; re-flushing the same bytes would duplicate/corrupt them.
    buffered = 0;
    const view = buffer.subarray(0, length) as Uint8Array<ArrayBuffer>;
    await writeAndHash(view);
  };

  return {
    async size() {
      return currentSize;
    },
    async append(chunk) {
      if (closed) throw new Error('Download sink is closed');
      const length = chunk.byteLength;
      if (length === 0) return;
      let offset = 0;
      while (offset < length) {
        if (buffered === 0 && length - offset >= WRITE_CHUNK_BYTES) {
          // Large chunks go straight to the native handle without an extra JS
          // copy or merge allocation.
          const view = chunk.subarray(offset) as Uint8Array<ArrayBuffer>;
          await writeAndHash(view);
          offset = length;
          break;
        }
        const room = WRITE_CHUNK_BYTES - buffered;
        const take = Math.min(room, length - offset);
        buffer.set(chunk.subarray(offset, offset + take), buffered);
        buffered += take;
        offset += take;
        if (buffered >= WRITE_CHUNK_BYTES) await flush();
      }
    },
    async truncate() {
      if (closed) return;
      buffered = 0;
      closeHandle();
      file.create({ overwrite: true, intermediates: true });
      handle = file.open(FileMode.Append);
      hash = sha256.create();
      currentSize = 0;
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await flush();
      } finally {
        closeHandle();
      }
    },
    digest() {
      return hash.hex();
    },
  };
}

const expoDownloadFetch: DownloadFetch = async (url, init) => {
  const response = await expoFetch(url, {
    ...(init.headers ? { headers: init.headers } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
  });
  const stream = response.body;
  const body = stream
    ? {
        getReader: () => {
          const reader = stream.getReader();
          return {
            read: async () => {
              const result = await reader.read();
              return result.done
                ? { done: true as const }
                : { done: false as const, value: result.value as Uint8Array };
            },
            cancel: async () => {
              try {
                await reader.cancel();
              } catch {
                // The stream may already be closed or aborted.
              }
            },
            releaseLock: () => {
              try {
                reader.releaseLock();
              } catch {
                // The stream may already be released.
              }
            },
          };
        },
        cancel: async () => {
          try {
            await stream.cancel();
          } catch {
            // The stream may already be closed or aborted.
          }
        },
      }
    : null;
  return {
    status: response.status,
    headers: { get: (name: string) => response.headers.get(name) },
    body,
  } satisfies DownloadResponseLike;
};

/**
 * Download a track into its `.part` temp file. Interrupted transfers keep
 * the partial file and resume with an HTTP Range request; the caller verifies
 * SHA-256 before promoting it to the final path.
 */
export async function downloadTrackFile(
  url: string,
  partUri: string,
  expectedBytes: number,
  onProgress?: (progress: DownloadProgress) => void,
  signal?: AbortSignal,
  metrics?: TransferMetrics | null,
): Promise<{
  uri: string;
  bytesWritten: number;
  resumedFrom: number;
  attempts: number;
  sha256: string;
}> {
  await ensureTracksDirectory();
  if (signal?.aborted) throw abortedDownloadError();
  const active: { sink: HashingDownloadSink | null } = { sink: null };
  const result = await downloadWithResume({
    url,
    expectedBytes,
    signal,
    fetchImpl: expoDownloadFetch,
    openSink: async () => {
      const sink = await openExpoDownloadSink(partUri, expectedBytes, signal, metrics);
      active.sink = sink;
      return sink;
    },
    maxAttempts: 3,
    retryDelayMs: 350,
    ...(metrics ? { metrics } : {}),
    onProgress: (progress: ResumableProgress) => {
      onProgress?.({
        bytesWritten: progress.bytesWritten,
        totalBytes: progress.totalBytes,
        ratio: progress.ratio,
        resumedFrom: progress.resumedFrom,
      });
    },
  });
  if (signal?.aborted) throw abortedDownloadError();
  const digest = active.sink?.digest();
  if (!digest) throw new Error('Download did not produce a checksum');
  return { uri: partUri, ...result, sha256: digest };
}

export async function deleteLocalFile(uri: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    // A missing file is already deleted.
  }
}

export function fileExists(uri: string): Promise<boolean> {
  return FileSystem.getInfoAsync(uri).then((info) => info.exists && !info.isDirectory);
}

export async function fileMatchesSize(uri: string, expectedSizeBytes: number): Promise<boolean> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists || info.isDirectory) return false;
    const actualSize = 'size' in info && typeof info.size === 'number' ? info.size : -1;
    return actualSize === expectedSizeBytes;
  } catch {
    return false;
  }
}

/**
 * Confirm a downloaded file has the exact byte size and SHA-256 fingerprint
 * advertised by the host before it is added to the local library.
 */
export async function verifyTrackFile(
  uri: string,
  expectedSizeBytes: number,
  expectedSha256: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists || info.isDirectory) return false;
    const actualSize = 'size' in info && typeof info.size === 'number' ? info.size : -1;
    if (actualSize < 0 || actualSize !== expectedSizeBytes) return false;
    const digest = await sha256File(uri, { knownSize: actualSize, ...(signal ? { signal } : {}) });
    return digest.toLowerCase() === expectedSha256.toLowerCase();
  } catch {
    return false;
  }
}

/** Move a fully verified `.part` file into its final library path safely. */
export async function promoteDownloadedFile(partUri: string, destination: string): Promise<void> {
  await replaceLocalFileSafely(partUri, destination);
}

/** Delete the temporary cache copy DocumentPicker makes for a picked file. */
export async function deletePickerCacheCopy(uri: string): Promise<void> {
  const cache = FileSystem.cacheDirectory ?? '';
  if (cache && uri.startsWith(cache)) {
    await deleteLocalFile(uri);
  }
}

export interface LibraryReconciliationResult {
  removedStaging: number;
  restoredBackups: number;
  removedBackups: number;
  skippedActiveStaging: number;
  skippedActivePromotions: number;
  /** Unregistered final files left untouched; adoption needs durable metadata. */
  unregisteredFiles: string[];
  /** Backups that could not be resolved and were left for a later startup. */
  unresolvedFiles: string[];
}

function managedEntryTarget(entry: string): string {
  return /^[a-z][a-z0-9+.-]*:/i.test(entry) ? entry : `${TRACKS_DIR}${entry}`;
}

/**
 * Conservative startup reconciliation:
 * - resolves deterministic `.bak` promotion backups;
 * - removes abandoned `.importing` staging files not owned by active work;
 * - keeps `.part` downloads resumable;
 * - preserves registered library files and reports unregistered finals without
 *   adopting or deleting them (their original title/artist/source metadata is
 *   not persisted in the current schema).
 *
 * It does not read or mutate registered audio files, and repeated runs with no
 * new crash artifacts are idempotent.
 */
export async function reconcileLibraryStorage(
  registeredUris: readonly string[] = [],
): Promise<LibraryReconciliationResult> {
  const result: LibraryReconciliationResult = {
    removedStaging: 0,
    restoredBackups: 0,
    removedBackups: 0,
    skippedActiveStaging: 0,
    skippedActivePromotions: 0,
    unregisteredFiles: [],
    unresolvedFiles: [],
  };
  try {
    await ensureTracksDirectory();
    const registered = new Set(registeredUris);
    const entries = (await FileSystem.readDirectoryAsync(TRACKS_DIR)).map((entry) => {
      const name = entry.split('/').pop() ?? entry;
      return { name, target: managedEntryTarget(entry) };
    });

    // Resolve promotion backups first so later classification sees the
    // restored/final destination rather than a transient missing file.
    const restoredDestinations: string[] = [];
    for (const entry of entries) {
      if (!MANAGED_BACKUP_PATTERN.test(entry.name)) continue;
      const destination = entry.target.slice(0, -PROMOTION_BACKUP_SUFFIX.length);
      if (
        activePromotionUris.has(entry.target) ||
        activePromotionUris.has(destination)
      ) {
        result.skippedActivePromotions += 1;
        continue;
      }
      try {
        const outcome = await resolvePromotionBackup(destination, entry.target);
        if (outcome === 'restored') {
          result.restoredBackups += 1;
          restoredDestinations.push(destination);
        } else if (outcome === 'removedBackup') {
          result.removedBackups += 1;
        }
      } catch {
        result.unresolvedFiles.push(entry.target);
      }
    }
    for (const destination of restoredDestinations) {
      if (entries.some((entry) => entry.target === destination)) continue;
      const name = destination.split('/').pop() ?? destination;
      entries.push({ name, target: destination });
    }

    for (const entry of entries) {
      if (MANAGED_BACKUP_PATTERN.test(entry.name)) continue;
      if (entry.name.endsWith('.importing')) {
        if (activeImportStagingUris.has(entry.target)) {
          result.skippedActiveStaging += 1;
          continue;
        }
        await deleteLocalFile(entry.target);
        if (!(await fileExists(entry.target))) result.removedStaging += 1;
        continue;
      }
      if (activePromotionUris.has(entry.target)) {
        result.skippedActivePromotions += 1;
        continue;
      }
      if (entry.name.endsWith('.part')) continue;
      if (registered.has(entry.target)) continue;
      result.unregisteredFiles.push(entry.target);
    }
  } catch {
    // Leave files untouched if the directory cannot be listed; a later
    // startup can retry reconciliation safely.
  }
  return result;
}

/**
 * Startup recovery compatibility wrapper: removes abandoned `.importing`
 * staging files. Verified `.part` downloads are intentionally kept so a
 * cancelled/terminated transfer can resume from its byte offset.
 */
export async function cleanupOrphanImportStagingFiles(): Promise<number> {
  return (await reconcileLibraryStorage()).removedStaging;
}

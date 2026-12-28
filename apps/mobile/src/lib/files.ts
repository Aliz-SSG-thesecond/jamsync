import { Buffer } from 'buffer';
import { File, FileMode } from 'expo-file-system';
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

const CHUNK_BYTES = 1024 * 1024;
const WRITE_CHUNK_BYTES = 512 * 1024;
const TRACKS_DIR = `${FileSystem.documentDirectory ?? ''}jamsync/tracks/`;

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

function isContentUri(uri: string): boolean {
  return /^content:/i.test(uri);
}

/** Count bytes for content:// URIs whose getInfoAsync size is unreliable. */
async function countContentUriBytes(uri: string): Promise<number> {
  let position = 0;
  let emptyChunks = 0;
  while (true) {
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
      position,
      length: CHUNK_BYTES,
    });
    if (base64.length === 0) break;
    const chunk = Buffer.from(base64, 'base64');
    if (chunk.byteLength <= 0) {
      emptyChunks += 1;
      if (emptyChunks >= 2) throw new Error('Could not measure that audio file.');
      position += 1;
      continue;
    }
    emptyChunks = 0;
    position += chunk.byteLength;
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

/**
 * Streaming SHA-256 over the legacy filesystem reader. Reads 1 MiB chunks
 * with position/length so the whole file is never loaded into memory and the
 * loop can be cancelled between chunks. Content URIs with no trusted size are
 * read until EOF and their measured size is returned.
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
  const hash = sha256.create();
  if (size !== null && size <= 0) return { sha256: hash.hex(), sizeBytes: 0 };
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
    const chunk = Buffer.from(base64, 'base64');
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
  await deleteLocalFile(staging);
  options.onPhase?.('copying', 0);
  try {
    await FileSystem.copyAsync({ from: pickedUri, to: staging });
    if (options.signal?.aborted) throw abortError();
    const copiedSize = await statFileSize(staging);
    if (expectedSizeBytes > 0 && copiedSize !== expectedSizeBytes) {
      throw new Error(
        `Import copy was incomplete (${copiedSize} of ${expectedSizeBytes} bytes)`,
      );
    }
    await deleteLocalFile(destination);
    await FileSystem.moveAsync({ from: staging, to: destination });
    options.onPhase?.('copying', 1);
  } catch (error) {
    await deleteLocalFile(staging);
    throw error;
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

function openExpoDownloadSink(uri: string): DownloadSink {
  const file = new File(uri);
  if (!file.exists) {
    file.create({ intermediates: true, overwrite: true });
  }
  let handle = file.open(FileMode.Append);
  let closed = false;
  let chunks: Uint8Array[] = [];
  let pendingBytes = 0;

  const flush = async () => {
    if (pendingBytes === 0) return;
    const merged = new Uint8Array(pendingBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    chunks = [];
    pendingBytes = 0;
    await handle.writeBytes(merged as Uint8Array<ArrayBuffer>);
  };

  const closeHandle = () => {
    try {
      handle.close();
    } catch {
      // Already closed after a failed write.
    }
  };

  return {
    async size() {
      return file.exists ? file.size : 0;
    },
    async append(chunk) {
      if (closed) throw new Error('Download sink is closed');
      if (chunk.byteLength === 0) return;
      const copy = chunk.slice();
      chunks.push(copy);
      pendingBytes += copy.byteLength;
      if (pendingBytes >= WRITE_CHUNK_BYTES) await flush();
    },
    async truncate() {
      if (closed) return;
      chunks = [];
      pendingBytes = 0;
      closeHandle();
      file.create({ overwrite: true, intermediates: true });
      handle = file.open(FileMode.Append);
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
): Promise<{ uri: string; bytesWritten: number; resumedFrom: number; attempts: number }> {
  await ensureTracksDirectory();
  if (signal?.aborted) throw abortedDownloadError();
  const result = await downloadWithResume({
    url,
    expectedBytes,
    signal,
    fetchImpl: expoDownloadFetch,
    openSink: async () => openExpoDownloadSink(partUri),
    maxAttempts: 3,
    retryDelayMs: 350,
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
  return { uri: partUri, ...result };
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

/** Move a fully verified `.part` file into its final library path. */
export async function promoteDownloadedFile(partUri: string, destination: string): Promise<void> {
  await deleteLocalFile(destination);
  await FileSystem.moveAsync({ from: partUri, to: destination });
}

/** Delete the temporary cache copy DocumentPicker makes for a picked file. */
export async function deletePickerCacheCopy(uri: string): Promise<void> {
  const cache = FileSystem.cacheDirectory ?? '';
  if (cache && uri.startsWith(cache)) {
    await deleteLocalFile(uri);
  }
}

/**
 * Startup recovery: remove `.importing` staging files left behind when the
 * app was terminated mid-copy. Verified `.part` downloads are intentionally
 * kept so a cancelled/terminated transfer can resume from its byte offset.
 */
export async function cleanupOrphanImportStagingFiles(): Promise<number> {
  try {
    await ensureTracksDirectory();
    const entries = await FileSystem.readDirectoryAsync(TRACKS_DIR);
    let removed = 0;
    for (const entry of entries) {
      const name = entry.split('/').pop() ?? entry;
      if (!name.endsWith('.importing')) continue;
      const target = /^[a-z][a-z0-9+.-]*:/i.test(entry) ? entry : `${TRACKS_DIR}${entry}`;
      await deleteLocalFile(target);
      removed += 1;
    }
    return removed;
  } catch {
    return 0;
  }
}

import { Buffer } from 'buffer';
import * as FileSystem from 'expo-file-system/legacy';
import { sha256 } from 'js-sha256';

const CHUNK_BYTES = 512 * 1024;
const TRACKS_DIR = `${FileSystem.documentDirectory ?? ''}jamsync/tracks/`;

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

export function tracksDirectory(): string {
  return TRACKS_DIR;
}

export async function ensureTracksDirectory(): Promise<void> {
  const info = await FileSystem.getInfoAsync(TRACKS_DIR);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(TRACKS_DIR, { intermediates: true });
  }
}

export function extensionFromUri(uri: string): string {
  const clean = uri.split('?')[0] ?? uri;
  const match = /\.([a-z0-9]{1,5})$/i.exec(clean);
  return match?.[1]?.toLowerCase() ?? 'mp3';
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

export async function sha256File(uri: string): Promise<string> {
  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists || info.isDirectory) throw new Error('File is not readable');
  const size = 'size' in info && typeof info.size === 'number' ? info.size : 0;
  const hash = sha256.create();

  if (size <= CHUNK_BYTES) {
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    hash.update(Buffer.from(base64, 'base64'));
    return hash.hex();
  }

  let position = 0;
  while (position < size) {
    const length = Math.min(CHUNK_BYTES, size - position);
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
      position,
      length,
    });
    hash.update(Buffer.from(base64, 'base64'));
    position += length;
  }
  return hash.hex();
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
 * Copies a picked file into the app's permanent storage, named by its hash.
 * Returns the metadata needed to create a library row. Duration is filled in by
 * the probe in `library.ts` because it needs the native audio player.
 */
export async function importAudioToLibrary(
  pickedUri: string,
  originalName?: string,
): Promise<ImportedAudio> {
  await ensureTracksDirectory();
  const digest = await sha256File(pickedUri);
  const extension = extensionFromUri(originalName ?? pickedUri);
  const destination = `${TRACKS_DIR}${digest}.${extension}`;

  const existing = await FileSystem.getInfoAsync(destination);
  if (!existing.exists) {
    await FileSystem.copyAsync({ from: pickedUri, to: destination });
  }
  const info = await FileSystem.getInfoAsync(destination);
  const sizeBytes = 'size' in info && typeof info.size === 'number' ? info.size : 0;
  const name = originalName ?? decodeURIComponent(pickedUri.split('/').pop() ?? 'Untitled.mp3');
  const { title, artist } = parseTrackName(name);

  return {
    sha256: digest,
    uri: destination,
    sizeBytes,
    mimeType: mimeFromExtension(extension),
    title,
    artist,
    artworkColor: artworkColorFor(digest),
    originalName: name,
  };
}

export interface DownloadProgress {
  bytesWritten: number;
  totalBytes: number;
  ratio: number;
}

function abortedError(): Error {
  const error = new Error('Download was cancelled');
  error.name = 'AbortError';
  return error;
}

export async function downloadTrackFile(
  url: string,
  destination: string,
  onProgress?: (progress: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<string> {
  await ensureTracksDirectory();
  if (signal?.aborted) throw abortedError();
  const resumable = FileSystem.createDownloadResumable(url, destination, {}, (event) => {
    const total = event.totalBytesExpectedToWrite || 0;
    onProgress?.({
      bytesWritten: event.totalBytesWritten,
      totalBytes: total,
      ratio: total > 0 ? Math.min(1, event.totalBytesWritten / total) : 0,
    });
  });
  let cancelledByAbort = false;
  const onAbort = () => {
    cancelledByAbort = true;
    void resumable.cancelAsync().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort);
  try {
    const result = await resumable.downloadAsync();
    if (cancelledByAbort || signal?.aborted) throw abortedError();
    if (!result) {
      throw new Error(`Download was cancelled before it finished (${url})`);
    }
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`Download failed with HTTP ${result.status} (${url})`);
    }
    return result.uri;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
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

/**
 * Confirm a downloaded file has the exact byte size and SHA-256 fingerprint
 * advertised by the host before it is added to the local library.
 */
export async function verifyTrackFile(
  uri: string,
  expectedSizeBytes: number,
  expectedSha256: string,
): Promise<boolean> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists || info.isDirectory) return false;
    const actualSize = 'size' in info && typeof info.size === 'number' ? info.size : -1;
    if (actualSize < 0 || actualSize !== expectedSizeBytes) return false;
    const digest = await sha256File(uri);
    return digest.toLowerCase() === expectedSha256.toLowerCase();
  } catch {
    return false;
  }
}

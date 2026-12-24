import { createAudioPlayer } from 'expo-audio';
import * as Crypto from 'expo-crypto';

import type { Track } from '@jamsync/core';

import {
  artworkColorFor,
  deleteLocalFile,
  downloadTrackFile,
  importAudioToLibrary,
  mimeFromExtension,
  extensionFromUri,
  tracksDirectory,
  verifyTrackFile,
  type DownloadProgress,
} from './files';
import {
  getTrackBySha,
  insertTrack,
  listTracks as dbListTracks,
  removeTrack as dbRemoveTrack,
  type StoredTrack,
} from './db';

/**
 * Ask the native player to open the file and report its duration. Some formats
 * never report one, so this resolves with 0 after a short timeout.
 */
export function probeDurationMs(uri: string, timeoutMs = 5000): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    let player: ReturnType<typeof createAudioPlayer> | null = null;
    let subscription: { remove: () => void } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (durationMs: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        subscription?.remove();
      } catch {
        // Ignore listener cleanup races.
      }
      try {
        player?.remove();
      } catch {
        // Player may already be released.
      }
      resolve(Math.max(0, Math.round(durationMs)));
    };

    try {
      player = createAudioPlayer({ uri }, { updateInterval: 250 });
      subscription = player.addListener('playbackStatusUpdate', (status) => {
        if (status.isLoaded && status.duration > 0) {
          finish(status.duration * 1000);
        }
      });
      const current = player.currentStatus;
      if (current?.isLoaded && current.duration > 0) finish(current.duration * 1000);
    } catch {
      finish(0);
    }
    timer = setTimeout(() => finish((player?.duration ?? 0) * 1000), timeoutMs);
  });
}

export async function listLibrary(): Promise<StoredTrack[]> {
  return dbListTracks();
}

export interface ImportOptions {
  title?: string;
  artist?: string;
}

export async function importTrack(
  pickedUri: string,
  originalName?: string,
  options: ImportOptions = {},
): Promise<StoredTrack> {
  const imported = await importAudioToLibrary(pickedUri, originalName);
  const existing = await getTrackBySha(imported.sha256);
  if (existing) return existing;

  const durationMs = await probeDurationMs(imported.uri);
  const track: Track = {
    id: imported.sha256,
    title: options.title?.trim() || imported.title,
    artist: options.artist?.trim() || imported.artist,
    album: '',
    durationMs,
    mimeType: imported.mimeType,
    sizeBytes: imported.sizeBytes,
    sha256: imported.sha256,
    artworkColor: imported.artworkColor,
    addedAt: Date.now(),
  };
  return insertTrack(track, imported.uri, 'import');
}

export async function updateTrackMetadata(
  id: string,
  patch: { title?: string; artist?: string },
): Promise<void> {
  const { updateTrack } = await import('./db');
  await updateTrack(id, patch);
}

export async function removeTrack(track: StoredTrack): Promise<void> {
  await dbRemoveTrack(track.id);
  await deleteLocalFile(track.uri);
}

export async function ensureTrackDownloaded(
  track: Track,
  hostUrl: string,
  trackUrlPath: string,
  onProgress?: (progress: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<StoredTrack> {
  const existing = await getTrackBySha(track.sha256);
  if (existing) {
    // Same SHA-256 is already in the library: skip the transfer. Still verify
    // the local copy (size and hash) so a deleted or corrupted file is fetched
    // again instead of failing when it is played.
    if (await verifyTrackFile(existing.uri, track.sizeBytes, track.sha256)) return existing;
    await dbRemoveTrack(existing.id);
    await deleteLocalFile(existing.uri);
  }
  if (signal?.aborted) {
    const error = new Error('Download was cancelled');
    error.name = 'AbortError';
    throw error;
  }

  const extension = mimeToExtension(track.mimeType);
  const destination = `${tracksDirectory()}${track.sha256}.${extension}`;
  let uri: string;
  try {
    uri = await downloadTrackFile(`${hostUrl}${trackUrlPath}`, destination, onProgress, signal);
  } catch (error) {
    await deleteLocalFile(destination);
    throw error;
  }
  if (signal?.aborted) {
    await deleteLocalFile(uri);
    if (uri !== destination) await deleteLocalFile(destination);
    const error = new Error('Download was cancelled');
    error.name = 'AbortError';
    throw error;
  }
  const verified = await verifyTrackFile(uri, track.sizeBytes, track.sha256);
  if (!verified) {
    await deleteLocalFile(uri);
    if (uri !== destination) await deleteLocalFile(destination);
    throw new Error('The downloaded file did not match the host fingerprint. Tap retry to download it again.');
  }
  return insertTrack(track, uri, 'download');
}

function mimeToExtension(mimeType: string): string {
  switch (mimeType) {
    case 'audio/mp4':
      return 'm4a';
    case 'audio/wav':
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

/** Stable guest id that survives app restarts. */
export async function getOrCreateGuestId(): Promise<string> {
  const { getSetting, setSetting } = await import('./db');
  const existing = await getSetting('guestId');
  if (existing) return existing;
  const created = Crypto.randomUUID();
  await setSetting('guestId', created);
  return created;
}

export { artworkColorFor, extensionFromUri, mimeFromExtension };

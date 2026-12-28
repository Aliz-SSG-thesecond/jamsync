import { createAudioPlayer } from 'expo-audio';
import * as Crypto from 'expo-crypto';

import type { Track } from '@jamsync/core';

import {
  artworkColorFor,
  deleteLocalFile,
  deletePickerCacheCopy,
  downloadTrackFile,
  ensureTracksDirectory,
  extensionFromMime,
  extensionFromUri,
  fileMatchesSize,
  importMetadataFor,
  mimeFromExtension,
  promoteDownloadedFile,
  promoteImportedAudio,
  releaseImportStagingLease,
  stageImportedAudioWithHash,
  tracksDirectory,
  verifyTrackFile,
  type DownloadProgress,
} from './files';
import {
  getTrack,
  getTrackBySha,
  insertTrack,
  listTracks as dbListTracks,
  removeTrack as dbRemoveTrack,
  updateTrack as dbUpdateTrack,
  updateTrackDuration as dbUpdateTrackDuration,
  type StoredTrack,
} from './db';
import type { ImportPhase } from './importQueue';
import { logDiagnostic } from './diagnostics';
import { TransferMetrics, type TransferTraceOptions } from './transferMetrics';

/* ----------------------------- library events ----------------------------- */

type TrackListener = (track: StoredTrack) => void;
const trackListeners = new Set<TrackListener>();

export function subscribeLibraryUpdates(listener: TrackListener): () => void {
  trackListeners.add(listener);
  return () => {
    trackListeners.delete(listener);
  };
}

function emitTrack(track: StoredTrack): void {
  for (const listener of [...trackListeners]) {
    try {
      listener(track);
    } catch {
      // A UI listener must never break storage updates.
    }
  }
}

function abortError(message = 'Import cancelled'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/**
 * Serialize cache check/download/insert and duplicate import check/copy per
 * SHA-256. Two callers for the same content must never append to the same
 * `.part` file or race on staging; the second waiter re-reads SQLite and
 * returns the already-committed local copy. Waiting is abort-aware so a
 * cancelled prefetch/load does not stall behind another transfer.
 */
const shaLocks = new Map<string, Promise<void>>();

async function waitForLock(prior: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await prior;
    return;
  }
  if (signal.aborted) throw abortError();
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const finish = () => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    prior.then(finish, finish);
  });
}

async function withShaLock<T>(
  digest: string,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const key = digest.toLowerCase();
  const prior = shaLocks.get(key);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = (prior ?? Promise.resolve()).then(() => gate);
  shaLocks.set(key, chained);
  try {
    if (prior) await waitForLock(prior, signal);
    if (signal?.aborted) throw abortError();
    return await task();
  } finally {
    release();
    // Only remove the map entry once both the prior owner and this gate have
    // settled; otherwise a third caller could start while the owner runs.
    void chained.then(() => {
      if (shaLocks.get(key) === chained) shaLocks.delete(key);
    });
  }
}

/* -------------------------------- duration -------------------------------- */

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
        player?.pause();
      } catch {
        // Ignore; the player may already be released.
      }
      try {
        player?.remove();
      } catch {
        // Player may already be released.
      }
      resolve(Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0);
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
    if (!settled) {
      timer = setTimeout(() => finish((player?.duration ?? 0) * 1000), timeoutMs);
    }
  });
}

const PROBE_TIMEOUT_MS = 2000;
const probingIds = new Set<string>();
let probeChain: Promise<void> = Promise.resolve();

/**
 * Probe a track's duration off the import path. Imports insert immediately so
 * a slow/unsupported decoder never blocks the batch; completed probes update
 * SQLite and notify subscribers. Probes are serialized through one chain so
 * many files never allocate native players at once.
 */
export function queueDurationProbe(track: StoredTrack, timeoutMs = PROBE_TIMEOUT_MS): void {
  if (track.durationMs > 0 || probingIds.has(track.id)) return;
  probingIds.add(track.id);
  probeChain = probeChain
    .then(async () => {
      try {
        const current = await getTrack(track.id);
        if (!current || current.durationMs > 0) return;
        const durationMs = await probeDurationMs(current.uri, timeoutMs);
        if (durationMs <= 0) return;
        await dbUpdateTrackDuration(current.id, durationMs);
        const updated = await getTrack(current.id);
        if (updated) emitTrack(updated);
      } catch {
        // Duration is optional metadata; the track remains playable without it.
      } finally {
        probingIds.delete(track.id);
      }
    })
    .catch(() => undefined);
}

export async function listLibrary(): Promise<StoredTrack[]> {
  return dbListTracks();
}

/* --------------------------------- import --------------------------------- */

export interface ImportOptions {
  title?: string;
  artist?: string;
}

export interface ImportTrackOptions extends ImportOptions {
  signal?: AbortSignal;
  onPhase?: (phase: ImportPhase, ratio?: number) => void;
}

export interface DetailedImportResult {
  track: StoredTrack;
  duplicate: boolean;
}

function fileNameFromUri(uri: string): string {
  const clean = uri.split('?')[0] ?? uri;
  const last = clean.split('/').pop() ?? 'Untitled.mp3';
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    // Keep raw segment if it is not valid percent-encoding.
  }
  const tail = decoded.split(/[\\/]/).pop() ?? decoded;
  const colon = tail.lastIndexOf(':');
  return (colon >= 0 ? tail.slice(colon + 1) : tail) || 'Untitled.mp3';
}

/**
 * Import one picked file. The picked bytes are streamed once into a unique
 * staging file while SHA-256 is computed, so unique imports never read the
 * source twice. After the digest is known, SQLite checks serialize per hash:
 * a verified duplicate deletes staging, while a new or missing/corrupt entry
 * promotes that same staged file atomically into the library. The row is
 * inserted immediately with duration 0 and probing continues in background.
 */
export async function importTrackDetailed(
  pickedUri: string,
  originalName?: string,
  options: ImportTrackOptions = {},
): Promise<DetailedImportResult> {
  const { signal } = options;
  const onPhase = options.onPhase ?? (() => undefined);
  if (signal?.aborted) throw abortError();

  const name = originalName?.trim() || fileNameFromUri(pickedUri);

  const staged = await stageImportedAudioWithHash(pickedUri, {
    ...(signal ? { signal } : {}),
    onPhase: (phase, ratio) => onPhase(phase, ratio),
    retainActive: true,
  });
  const sourceSize = staged.sizeBytes;
  const digest = staged.sha256;

  try {
    if (sourceSize <= 0) throw new Error('That audio file is empty.');
    if (signal?.aborted) throw abortError();
    return await withShaLock(
      digest,
      async () => {
        if (signal?.aborted) throw abortError();
        const existing = await getTrackBySha(digest);
        if (existing) {
          let alreadyStored = await fileMatchesSize(existing.uri, sourceSize);
          if (alreadyStored) {
            // Same-size corruption is rare, but a duplicate import is a natural
            // moment to verify the existing file without rehashing on every
            // room connection. A failed check restores the staged copy.
            alreadyStored = await verifyTrackFile(existing.uri, sourceSize, digest, signal);
            if (signal?.aborted) throw abortError();
          }
          if (!alreadyStored) {
            // The database knew this fingerprint but its file vanished or
            // changed. Promote the already hashed staging copy, then restore
            // the row metadata instead of failing silently.
            await promoteImportedAudio(staged.stagingUri, existing.uri);
            if (signal?.aborted) throw abortError();
            onPhase('saving', 1);
            const repaired = await insertTrack(
              {
                id: existing.id,
                title: existing.title,
                artist: existing.artist,
                album: existing.album,
                durationMs: existing.durationMs,
                mimeType: existing.mimeType,
                sizeBytes: sourceSize,
                sha256: existing.sha256,
                artworkColor: existing.artworkColor,
                addedAt: existing.addedAt,
              },
              existing.uri,
              existing.source,
            );
            emitTrack(repaired);
            queueDurationProbe(repaired);
            await deletePickerCacheCopy(pickedUri).catch(() => undefined);
            return { track: repaired, duplicate: true };
          }
          await deleteLocalFile(staged.stagingUri);
          queueDurationProbe(existing);
          await deletePickerCacheCopy(pickedUri).catch(() => undefined);
          return { track: existing, duplicate: true };
        }

        const extension = extensionFromUri(name || pickedUri);
        const destination = `${tracksDirectory()}${digest}.${extension}`;
        const metadata = importMetadataFor(digest, pickedUri, sourceSize, name, destination);

        await promoteImportedAudio(staged.stagingUri, destination);
        if (signal?.aborted) {
          await deleteLocalFile(destination);
          throw abortError();
        }
        onPhase('saving', 1);

        const track: Track = {
          id: digest,
          title: options.title?.trim() || metadata.title,
          artist: options.artist?.trim() || metadata.artist,
          album: '',
          durationMs: 0,
          mimeType: metadata.mimeType,
          sizeBytes: sourceSize,
          sha256: digest,
          artworkColor: metadata.artworkColor,
          addedAt: Date.now(),
        };
        let stored: StoredTrack;
        try {
          stored = await insertTrack(track, destination, 'import');
        } catch (error) {
          await deleteLocalFile(destination);
          throw error;
        }
        emitTrack(stored);
        queueDurationProbe(stored);
        await deletePickerCacheCopy(pickedUri).catch(() => undefined);
        return { track: stored, duplicate: false };
      },
      signal,
    );
  } finally {
    // Idempotent: no-op after a successful move; cleans up verified
    // duplicates, insert failures and cancellation paths.
    await deleteLocalFile(staged.stagingUri).catch(() => undefined);
    releaseImportStagingLease(staged.stagingUri);
  }
}

export async function importTrack(
  pickedUri: string,
  originalName?: string,
  options: ImportTrackOptions = {},
): Promise<StoredTrack> {
  const result = await importTrackDetailed(pickedUri, originalName, options);
  return result.track;
}

export async function updateTrackMetadata(
  id: string,
  patch: { title?: string; artist?: string },
): Promise<void> {
  await dbUpdateTrack(id, patch);
  const updated = await getTrack(id);
  if (updated) emitTrack(updated);
}

export async function removeTrack(track: StoredTrack): Promise<void> {
  await dbRemoveTrack(track.id);
  await deleteLocalFile(track.uri);
}

/* -------------------------------- download -------------------------------- */

function downloadAbortError(): Error {
  const error = new Error('Download was cancelled');
  error.name = 'AbortError';
  return error;
}

/**
 * Called after the native player fails to open/play a cached track. The load
 * fast path checks only byte size so it never rehashes on every room
 * connection; here we verify SHA-256 and drop a corrupt row/file so the next
 * load fetches a fresh copy. Returns true when a corrupt entry was removed.
 */
export async function invalidateCorruptCachedTrack(
  track: Pick<Track, 'sha256' | 'sizeBytes'>,
): Promise<boolean> {
  return withShaLock(track.sha256, async () => {
    const existing = await getTrackBySha(track.sha256);
    if (!existing) return false;
    if (await fileMatchesSize(existing.uri, track.sizeBytes)) {
      const verified = await verifyTrackFile(existing.uri, track.sizeBytes, track.sha256);
      if (verified) return false;
    }
    logDiagnostic(
      'download',
      `Cached file for "${existing.title}" failed integrity verification; refetching`,
      existing.uri,
    );
    await dbRemoveTrack(existing.id);
    await deleteLocalFile(existing.uri);
    return true;
  });
}

/**
 * Make a host track available locally. The SQLite row is the fast persistent
 * cache check (rows are only inserted after SHA-256 verification); a crash
 * between moving the verified file and inserting the row is recovered by
 * verifying the canonical destination. Partial transfers live in `.part` and
 * survive failures/cancellation so the next attempt resumes with Range.
 * Downloads for the same SHA-256 are serialized so `.part` files are never
 * written by two tasks at once.
 */
export async function ensureTrackDownloaded(
  track: Track,
  hostUrl: string,
  trackUrlPath: string,
  onProgress?: (progress: DownloadProgress) => void,
  signal?: AbortSignal,
  trace?: TransferTraceOptions,
): Promise<StoredTrack> {
  if (signal?.aborted) throw downloadAbortError();
  return withShaLock(
    track.sha256,
    async () => {
      if (signal?.aborted) throw downloadAbortError();

      const existing = await getTrackBySha(track.sha256);
      if (existing) {
        // Rows are inserted only after full verification, and app-private files
        // are immutable, so an exact byte-size match is a valid fast cache hit.
        if (await fileMatchesSize(existing.uri, track.sizeBytes)) return existing;
        logDiagnostic(
          'download',
          `Cached file for "${track.title}" is missing or has the wrong size; refetching`,
          existing.uri,
        );
        await dbRemoveTrack(existing.id);
        await deleteLocalFile(existing.uri);
      }

      const extension = extensionFromMime(track.mimeType);
      const destination = `${tracksDirectory()}${track.sha256}.${extension}`;

      // Recovery path: verified final file on disk without a library row (e.g.
      // the app closed between the atomic move and the SQLite insert).
      if (await fileMatchesSize(destination, track.sizeBytes)) {
        const verified = await verifyTrackFile(
          destination,
          track.sizeBytes,
          track.sha256,
          signal,
        );
        if (signal?.aborted) throw downloadAbortError();
        if (verified) {
          const stored = await insertTrack(track, destination, 'download');
          emitTrack(stored);
          return stored;
        }
        logDiagnostic(
          'download',
          `Discarding corrupt downloaded file for "${track.title}"`,
          destination,
        );
        await deleteLocalFile(destination);
      }

      const partUri = `${destination}.part`;
      const url = `${hostUrl}${trackUrlPath}`;
      const metrics = trace
        ? trace.metrics ??
          new TransferMetrics('guest', {
            ...(trace.traceId ? { traceId: trace.traceId } : {}),
            ...(trace.clock ? { clock: trace.clock } : {}),
          })
        : null;
      try {
        const progressState: { last: DownloadProgress | null } = { last: null };
        let lastProgressAt = 0;
        const reportProgress = onProgress
          ? (progress: DownloadProgress) => {
              progressState.last = progress;
              const now = Date.now();
              // Keep React updates bounded while still showing real chunk
              // progress. The final 100% event is sent only after verification.
              if (lastProgressAt > 0 && now - lastProgressAt < 100 && progress.ratio < 1) {
                return;
              }
              lastProgressAt = now;
              // Keep the UI short of 100% until the streaming checksum has been
              // compared with the host fingerprint below.
              const ratio = Math.min(0.99, Math.max(0, progress.ratio));
              onProgress({ ...progress, ratio });
            }
          : undefined;
        let download: Awaited<ReturnType<typeof downloadTrackFile>>;
        try {
          download = await downloadTrackFile(
            url,
            partUri,
            track.sizeBytes,
            reportProgress,
            signal,
            metrics,
          );
        } catch (error) {
          if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
            throw downloadAbortError();
          }
          if (error instanceof Error && error.name === 'DownloadCorruptError') {
            // The host's response was incompatible with the advertised byte range;
            // a partial assembled from it cannot be resumed safely.
            await deleteLocalFile(partUri);
          }
          throw error;
        }
        if (signal?.aborted) throw downloadAbortError();

        // The sink hashed the partial file incrementally (including any bytes
        // resumed from an earlier attempt), so verification is complete without
        // re-reading the entire download from disk.
        const verified =
          download.bytesWritten === track.sizeBytes &&
          download.sha256.toLowerCase() === track.sha256.toLowerCase();
        if (signal?.aborted) throw downloadAbortError();
        if (!verified) {
          logDiagnostic(
            'download',
            `Downloaded file failed SHA-256 verification for "${track.title}"`,
            partUri,
          );
          await deleteLocalFile(partUri);
          throw new Error(
            'The downloaded file did not match the host fingerprint. Tap retry to download it again.',
          );
        }

        if (metrics) {
          await metrics.measure('guestPromote', track.sizeBytes, () =>
            promoteDownloadedFile(partUri, destination),
          );
        } else {
          await promoteDownloadedFile(partUri, destination);
        }
        const stored = metrics
          ? await metrics.measure('guestSqliteInsert', track.sizeBytes, () =>
              insertTrack(track, destination, 'download'),
            )
          : await insertTrack(track, destination, 'download');
        emitTrack(stored);
        onProgress?.({
          bytesWritten: track.sizeBytes,
          totalBytes: track.sizeBytes,
          ratio: 1,
          ...(progressState.last ? { resumedFrom: progressState.last.resumedFrom } : {}),
        });
        return stored;
      } finally {
        if (metrics && trace?.onComplete) {
          try {
            trace.onComplete(metrics.snapshot());
          } catch {
            // Trace listeners must never affect download results.
          }
        }
      }
    },
    signal,
  );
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

export { artworkColorFor, extensionFromUri, mimeFromExtension, ensureTracksDirectory };

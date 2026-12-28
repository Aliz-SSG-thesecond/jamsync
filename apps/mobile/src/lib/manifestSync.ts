import type { LibraryManifest, Track } from '@jamsync/core';

/** Background download policy for upcoming queue tracks. */
export type PrefetchPolicy = 'disabled' | 'next' | 'next-three' | 'entire-queue';

export interface PrefetchPolicyOption {
  value: PrefetchPolicy;
  label: string;
  description: string;
}

export const PREFETCH_POLICY_OPTIONS: readonly PrefetchPolicyOption[] = [
  {
    value: 'disabled',
    label: 'Off',
    description: 'No background downloads',
  },
  {
    value: 'next',
    label: 'Next song',
    description: 'Only the track after the current one',
  },
  {
    value: 'next-three',
    label: 'Next 3',
    description: 'The next three queued tracks',
  },
  {
    value: 'entire-queue',
    label: 'Whole queue',
    description: 'Every track in the upcoming queue',
  },
];

export const DEFAULT_PREFETCH_POLICY: PrefetchPolicy = 'next';

/** At most two background transfers, always cancelled while the current track downloads. */
export const PREFETCH_CONCURRENCY = 2;

export function normalizePrefetchPolicy(value: unknown): PrefetchPolicy {
  if (typeof value === 'string') {
    switch (value) {
      case 'disabled':
      case 'next':
      case 'next-three':
      case 'entire-queue':
        return value;
      // Tolerate earlier/unreleased spellings without breaking stored settings.
      case 'off':
      case 'none':
        return 'disabled';
      case 'next-song':
      case 'next_song':
        return 'next';
      case 'next-3':
      case 'next_three':
        return 'next-three';
      case 'entire':
      case 'all':
      case 'entire_queue':
        return 'entire-queue';
      default:
        break;
    }
  }
  return DEFAULT_PREFETCH_POLICY;
}

/** Queue slice this policy cares about, excluding the current track. */
export function prefetchWindow(
  queue: readonly Track[],
  currentTrackId: string | null,
  policy: PrefetchPolicy,
): Track[] {
  if (policy === 'disabled') return [];
  const upcoming = queue.filter((track) => track.id !== currentTrackId);
  switch (policy) {
    case 'next':
      return upcoming.slice(0, 1);
    case 'next-three':
      return upcoming.slice(0, 3);
    case 'entire-queue':
      return upcoming;
  }
}

export interface LibraryTransferInput {
  manifest: LibraryManifest | null;
  localSha256: Iterable<string>;
  currentTrack: Track | null;
  queue: readonly Track[];
  policy: PrefetchPolicy;
}

export interface LibraryTransferIssue {
  trackId: string;
  message: string;
}

export interface LibraryTransferPlan {
  /** Current track if it is not in the local library, matched by SHA-256. */
  current: Track | null;
  /** Missing upcoming tracks within the policy window, in queue order. */
  prefetch: Track[];
  /** Tracks already on this phone (current + window), matched by SHA-256. */
  alreadyLocal: Track[];
  /** Queue tracks the host manifest contradicts or no longer lists. */
  issues: LibraryTransferIssue[];
}

/**
 * Compare the host's lightweight library manifest (SHA-256 keyed) with the
 * guest library and build a priority transfer plan:
 *   1. the current track (if missing),
 *   2. missing upcoming tracks inside the prefetch policy window.
 *
 * Matching is by digest only; titles and filenames are never consulted. A
 * missing manifest falls back to the queue metadata (legacy host), while a
 * present manifest must list and agree with a queue track before it is
 * prefetched.
 */
export function planLibraryTransfer(input: LibraryTransferInput): LibraryTransferPlan {
  const local = new Set<string>();
  for (const sha of input.localSha256) local.add(sha.toLowerCase());
  const manifest = input.manifest;
  const manifestBySha = new Map<string, LibraryManifest['tracks'][number]>();
  if (manifest) {
    for (const entry of manifest.tracks) {
      const sha = entry.sha256.toLowerCase();
      if (!manifestBySha.has(sha)) manifestBySha.set(sha, entry);
    }
  }

  const currentSha = input.currentTrack?.sha256.toLowerCase() ?? null;
  const currentMissing =
    input.currentTrack && currentSha && !local.has(currentSha) ? input.currentTrack : null;

  const window = prefetchWindow(input.queue, input.currentTrack?.id ?? null, input.policy);
  const prefetch: Track[] = [];
  const alreadyLocal: Track[] = [];
  const issues: LibraryTransferIssue[] = [];

  const considerLocal = (track: Track) => {
    const sha = track.sha256.toLowerCase();
    if (local.has(sha)) {
      if (!alreadyLocal.some((item) => item.id === track.id)) alreadyLocal.push(track);
      return true;
    }
    return false;
  };

  if (input.currentTrack) considerLocal(input.currentTrack);

  for (const track of window) {
    if (considerLocal(track)) continue;
    if (manifest) {
      const entry = manifestBySha.get(track.sha256.toLowerCase());
      if (!entry) {
        issues.push({
          trackId: track.id,
          message: 'Track is not in the host library manifest',
        });
        continue;
      }
      if (entry.id !== track.id || entry.sizeBytes !== track.sizeBytes) {
        issues.push({
          trackId: track.id,
          message: 'Host manifest does not match this track',
        });
        continue;
      }
    }
    prefetch.push(track);
  }

  return { current: currentMissing, prefetch, alreadyLocal, issues };
}

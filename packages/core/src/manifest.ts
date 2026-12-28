import type { LibraryManifest, ManifestTrack, Track } from './protocol';
import { PROTOCOL_VERSION } from './protocol';

/** Build the public, filename-free manifest of tracks the host can serve. */
export function buildLibraryManifest(
  sessionId: string,
  tracks: readonly Track[],
): LibraryManifest {
  return {
    v: PROTOCOL_VERSION,
    sessionId,
    tracks: tracks.map((track) => ({
      id: track.id,
      sha256: track.sha256.toLowerCase(),
      sizeBytes: track.sizeBytes,
      mimeType: track.mimeType,
      durationMs: track.durationMs,
    })),
  };
}

/** Index manifest entries by lowercase SHA-256: content identity, not names. */
export function indexManifestBySha(
  manifest: LibraryManifest,
): Map<string, ManifestTrack> {
  const map = new Map<string, ManifestTrack>();
  for (const track of manifest.tracks) {
    map.set(track.sha256.toLowerCase(), track);
  }
  return map;
}

export interface ManifestComparison {
  /** Tracks known to be present in the guest library, matched by SHA-256. */
  present: ManifestTrack[];
  /** Host manifest entries the guest does not have yet. */
  missing: ManifestTrack[];
}

/**
 * Compare a host manifest against the guest's local SHA-256 set. No titles,
 * filenames, or ordering are consulted.
 */
export function compareManifestToLocal(
  manifest: LibraryManifest,
  localSha256: Iterable<string>,
): ManifestComparison {
  const local = new Set<string>();
  for (const sha of localSha256) local.add(sha.toLowerCase());
  const present: ManifestTrack[] = [];
  const missing: ManifestTrack[] = [];
  const seen = new Set<string>();
  for (const track of manifest.tracks) {
    const sha = track.sha256.toLowerCase();
    if (seen.has(sha)) continue;
    seen.add(sha);
    if (local.has(sha)) present.push(track);
    else missing.push(track);
  }
  return { present, missing };
}

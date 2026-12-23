import type { Track } from '@jamsync/core';

import type { StoredTrack } from './db';

/** Strip local-only fields before a track goes on the wire. */
export function toPublicTrack(track: StoredTrack | Track): Track {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationMs: track.durationMs,
    mimeType: track.mimeType,
    sizeBytes: track.sizeBytes,
    sha256: track.sha256,
    artworkColor: track.artworkColor,
    addedAt: track.addedAt,
  };
}

export function trackEndpoint(trackId: string): string {
  return `/track/${encodeURIComponent(trackId)}`;
}

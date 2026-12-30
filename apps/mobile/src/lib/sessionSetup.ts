import type { StoredTrack } from './db';

/**
 * Pure helpers backing the host session setup screen. Keeping search, ordered
 * selection and route-parameter parsing here makes the large-library screen
 * easy to reason about and lets unit tests cover queue ordering without a
 * React Native renderer.
 */

export function filterSetupTracks(
  tracks: readonly StoredTrack[],
  query: string,
): readonly StoredTrack[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return tracks;
  return tracks.filter((track) => {
    const title = track.title.toLowerCase();
    const artist = (track.artist ?? '').toLowerCase();
    return title.includes(needle) || artist.includes(needle);
  });
}

/** Add a track to the end of the queue or remove it without reordering others. */
export function toggleSelectedTrack(selectedIds: readonly string[], trackId: string): string[] {
  if (selectedIds.includes(trackId)) {
    return selectedIds.filter((id) => id !== trackId);
  }
  return [...selectedIds, trackId];
}

/** Map each selected track id to its 1-based play order. */
export function selectedTrackOrder(selectedIds: readonly string[]): Map<string, number> {
  const order = new Map<string, number>();
  selectedIds.forEach((id, index) => {
    if (!order.has(id)) order.set(id, index + 1);
  });
  return order;
}

/** Resolve selected ids against the current library while preserving order. */
export function tracksForIds(
  tracks: readonly StoredTrack[],
  ids: readonly string[],
): StoredTrack[] {
  const byId = new Map(tracks.map((track) => [track.id, track]));
  const seen = new Set<string>();
  const ordered: StoredTrack[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const track = byId.get(id);
    if (!track) continue;
    seen.add(id);
    ordered.push(track);
  }
  return ordered;
}

export interface HostSessionRouteParams {
  trackId: string;
  /** JSON array of all selected ids in play order, including trackId. */
  trackIds: string;
}

export function encodeHostQueueParam(ids: readonly string[]): string {
  return JSON.stringify(ids);
}

/**
 * Build the host-session route params. Returns null when nothing is selected
 * so callers can keep the Start action disabled and bail out cleanly.
 */
export function hostSessionRouteParams(
  ids: readonly string[],
): HostSessionRouteParams | null {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  if (unique.length === 0) return null;
  return {
    trackId: unique[0] as string,
    trackIds: encodeHostQueueParam(unique),
  };
}

function firstParam(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function parseIdsParam(raw: string | string[] | undefined): string[] {
  const value = firstParam(raw);
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

/**
 * Decode ordered initial queue ids from route params, dropping unknown ids
 * and duplicates. Falls back to the legacy single `trackId` param when the
 * queue param is missing or unusable.
 */
export function resolveInitialQueueTrackIds(
  trackIdsParam: string | string[] | undefined,
  trackIdParam: string | string[] | undefined,
  availableIds: Iterable<string>,
): string[] {
  const available = new Set(availableIds);
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | undefined) => {
    if (!id || seen.has(id) || !available.has(id)) return;
    seen.add(id);
    result.push(id);
  };

  for (const id of parseIdsParam(trackIdsParam)) add(id);
  if (result.length === 0) {
    if (Array.isArray(trackIdParam)) {
      for (const id of trackIdParam) add(id);
    } else {
      add(trackIdParam);
    }
  }
  return result;
}

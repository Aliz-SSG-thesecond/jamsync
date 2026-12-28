import { describe, expect, it } from 'vitest';

import type { LibraryManifest, Track } from '@jamsync/core';

import {
  DEFAULT_PREFETCH_POLICY,
  normalizePrefetchPolicy,
  planLibraryTransfer,
  prefetchWindow,
} from '../src/lib/manifestSync';

const sha = (char: string) => char.repeat(64);

function track(id: string, title: string, digest = sha('a')): Track {
  return {
    id,
    title,
    artist: 'Artist',
    album: '',
    durationMs: 1000,
    mimeType: 'audio/mpeg',
    sizeBytes: 100,
    sha256: digest,
    artworkColor: '#D6FF3F',
    addedAt: 1,
  };
}

function manifest(tracks: Track[]): LibraryManifest {
  return {
    v: 1,
    sessionId: 'session-1',
    tracks: tracks.map((item) => ({
      id: item.id,
      sha256: item.sha256,
      sizeBytes: item.sizeBytes,
      mimeType: item.mimeType,
      durationMs: item.durationMs,
    })),
  };
}

describe('prefetch policies', () => {
  const queue = [track('1', 'One', sha('1')), track('2', 'Two', sha('2')), track('3', 'Three', sha('3')), track('4', 'Four', sha('4'))];

  it('defaults to next song and normalizes legacy spellings', () => {
    expect(DEFAULT_PREFETCH_POLICY).toBe('next');
    expect(normalizePrefetchPolicy('off')).toBe('disabled');
    expect(normalizePrefetchPolicy('next-song')).toBe('next');
    expect(normalizePrefetchPolicy('next-3')).toBe('next-three');
    expect(normalizePrefetchPolicy('entire')).toBe('entire-queue');
    expect(normalizePrefetchPolicy('bogus')).toBe('next');
    expect(normalizePrefetchPolicy(null)).toBe('next');
  });

  it('windows upcoming tracks excluding the current track', () => {
    expect(prefetchWindow(queue, '1', 'disabled')).toEqual([]);
    expect(prefetchWindow(queue, '1', 'next').map((item) => item.id)).toEqual(['2']);
    expect(prefetchWindow(queue, '2', 'next').map((item) => item.id)).toEqual(['1']);
    expect(prefetchWindow(queue, '1', 'next-three').map((item) => item.id)).toEqual(['2', '3', '4']);
    expect(prefetchWindow(queue, '2', 'entire-queue').map((item) => item.id)).toEqual(['1', '3', '4']);
  });

  it('plans missing current first and upcoming tracks inside the policy window', () => {
    const current = track('cur', 'Current', sha('c'));
    const queued = [track('next', 'Next', sha('1')), track('later', 'Later', sha('2')), track('far', 'Far', sha('3'))];
    const hostManifest = manifest([current, ...queued]);
    const plan = planLibraryTransfer({
      manifest: hostManifest,
      localSha256: [sha('2')],
      currentTrack: current,
      queue: queued,
      policy: 'next',
    });
    expect(plan.current?.id).toBe('cur');
    expect(plan.prefetch.map((item) => item.id)).toEqual(['next']);
    expect(plan.alreadyLocal).toEqual([]);
    expect(plan.issues).toEqual([]);

    const wider = planLibraryTransfer({
      manifest: hostManifest,
      localSha256: [sha('2')],
      currentTrack: current,
      queue: queued,
      policy: 'next-three',
    });
    expect(wider.prefetch.map((item) => item.id)).toEqual(['next', 'far']);
    expect(wider.alreadyLocal.map((item) => item.id)).toEqual(['later']);
  });

  it('matches only by SHA-256 and respects disabled or entire-queue policies', () => {
    const one = track('one', 'Same Name', sha('1'));
    const two = track('two', 'Different Name', sha('2'));
    const otherNameSameSha = track('other', 'Completely Different', sha('1'));
    const hostManifest = manifest([one, two]);
    const disabled = planLibraryTransfer({
      manifest: hostManifest,
      localSha256: [],
      currentTrack: null,
      queue: [one, two],
      policy: 'disabled',
    });
    expect(disabled.prefetch).toEqual([]);
    const entire = planLibraryTransfer({
      manifest: hostManifest,
      localSha256: [otherNameSameSha.sha256],
      currentTrack: null,
      queue: [one, two],
      policy: 'entire-queue',
    });
    expect(entire.prefetch.map((item) => item.id)).toEqual(['two']);
    expect(entire.alreadyLocal.map((item) => item.id)).toEqual(['one']);
  });

  it('flags queue entries absent from or contradicted by the manifest', () => {
    const present = track('present', 'Present', sha('1'));
    const absent = track('absent', 'Absent', sha('9'));
    const wrongSize = { ...track('wrong', 'Wrong', sha('3')), sizeBytes: 999 };
    const hostManifest = manifest([present, { ...track('wrong', 'Wrong', sha('3')), sizeBytes: 100 }]);
    const plan = planLibraryTransfer({
      manifest: hostManifest,
      localSha256: [],
      currentTrack: null,
      queue: [present, absent, wrongSize],
      policy: 'entire-queue',
    });
    expect(plan.prefetch.map((item) => item.id)).toEqual(['present']);
    expect(plan.issues.map((issue) => issue.trackId).sort()).toEqual(['absent', 'wrong']);
  });

  it('falls back to queue metadata for hosts without a manifest endpoint', () => {
    const queued = [track('1', 'One', sha('1'))];
    const plan = planLibraryTransfer({
      manifest: null,
      localSha256: [],
      currentTrack: null,
      queue: queued,
      policy: 'next',
    });
    expect(plan.prefetch.map((item) => item.id)).toEqual(['1']);
    expect(plan.issues).toEqual([]);
  });
});

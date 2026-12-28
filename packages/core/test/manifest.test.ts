import { describe, expect, it } from 'vitest';

import {
  buildLibraryManifest,
  compareManifestToLocal,
  indexManifestBySha,
  libraryManifestSchema,
  type Track,
} from '../src/index';

const sha = (char: string) => char.repeat(64);
const track = {
  id: sha('a'),
  title: 'Night Drive',
  artist: 'Ada',
  album: '',
  durationMs: 180_000,
  mimeType: 'audio/mpeg',
  sizeBytes: 4_000_000,
  sha256: sha('a'),
  artworkColor: '#D6FF3F',
  addedAt: 1,
} satisfies Track;

describe('library manifest', () => {
  it('builds a filename-free SHA-256 manifest that validates', () => {
    const manifest = buildLibraryManifest('session-1', [track]);
    expect(manifest).toEqual({
      v: 1,
      sessionId: 'session-1',
      tracks: [
        {
          id: sha('a'),
          sha256: sha('a'),
          sizeBytes: 4_000_000,
          mimeType: 'audio/mpeg',
          durationMs: 180_000,
        },
      ],
    });
    expect(Object.keys(manifest.tracks[0]!)).not.toContain('title');
    expect(Object.keys(manifest.tracks[0]!)).not.toContain('uri');
    expect(libraryManifestSchema.safeParse(manifest).success).toBe(true);
  });

  it('rejects malformed manifests', () => {
    expect(
      libraryManifestSchema.safeParse({
        v: 1,
        sessionId: 's',
        tracks: [{ id: 'a', sha256: 'nope', sizeBytes: 1, mimeType: 'audio/mpeg', durationMs: 1 }],
      }).success,
    ).toBe(false);
  });

  it('compares local digests case-insensitively and deduplicates manifest rows', () => {
    const second = { ...track, id: sha('b'), sha256: sha('b') };
    const manifest = buildLibraryManifest('s', [track, { ...track, id: 'duplicate' }, second]);
    expect(indexManifestBySha(manifest).size).toBe(2);
    const comparison = compareManifestToLocal(manifest, [sha('A').toUpperCase()]);
    expect(comparison.present.map((item) => item.sha256)).toEqual([sha('a')]);
    expect(comparison.missing.map((item) => item.sha256)).toEqual([sha('b')]);
  });
});

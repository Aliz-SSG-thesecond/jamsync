import { describe, expect, it } from 'vitest';

import type { StoredTrack } from '../src/lib/db';
import {
  encodeHostQueueParam,
  filterSetupTracks,
  hostSessionRouteParams,
  resolveInitialQueueTrackIds,
  selectedTrackOrder,
  toggleSelectedTrack,
  tracksForIds,
} from '../src/lib/sessionSetup';

function track(id: string, title: string, artist: string): StoredTrack {
  return {
    id,
    title,
    artist,
    album: '',
    durationMs: 180_000,
    mimeType: 'audio/mpeg',
    sizeBytes: 1000,
    sha256: id.padEnd(64, '0').slice(0, 64),
    artworkColor: '#D6FF3F',
    addedAt: 1,
    uri: `file:///doc/jamsync/tracks/${id}.mp3`,
    source: 'import',
  };
}

const tracks = [
  track('1', 'Midnight Miles', 'Kai Nova'),
  track('2', 'Sunrise', 'The Coral'),
  track('3', 'Nocturne', ''),
  track('4', 'Midnight City', 'M83'),
];

describe('session setup search', () => {
  it('matches title and artist immediately and case-insensitively', () => {
    expect(filterSetupTracks(tracks, 'midnight').map((item) => item.id)).toEqual(['1', '4']);
    expect(filterSetupTracks(tracks, 'MIDNIGHT').map((item) => item.id)).toEqual(['1', '4']);
    expect(filterSetupTracks(tracks, 'kai').map((item) => item.id)).toEqual(['1']);
    expect(filterSetupTracks(tracks, '  coral  ').map((item) => item.id)).toEqual(['2']);
    expect(filterSetupTracks(tracks, 'nocturne').map((item) => item.id)).toEqual(['3']);
    expect(filterSetupTracks(tracks, 'missing artist').map((item) => item.id)).toEqual([]);
  });

  it('restores the full list when the search is cleared', () => {
    const filtered = filterSetupTracks(tracks, 'kai');
    expect(filtered).toHaveLength(1);
    expect(filterSetupTracks(tracks, '')).toBe(tracks);
    expect(filterSetupTracks(tracks, '   ')).toBe(tracks);
  });

  it('filters a large library without mutating the source order', () => {
    const many = Array.from({ length: 1000 }, (_, index) =>
      track(`id-${index}`, `Song ${index}`, index % 2 === 0 ? 'Even Artist' : 'Odd Artist'),
    );
    const matches = filterSetupTracks(many, 'even artist');
    expect(matches).toHaveLength(500);
    expect(matches[0]?.id).toBe('id-0');
    expect(matches[499]?.id).toBe('id-998');
    expect(many[0]?.title).toBe('Song 0');
    expect(filterSetupTracks(many, 'Song 999').map((item) => item.id)).toEqual(['id-999']);
  });
});

describe('ordered multi-select queue', () => {
  it('adds selections in tap order, removes them and never duplicates', () => {
    let selected: string[] = [];
    selected = toggleSelectedTrack(selected, '3');
    selected = toggleSelectedTrack(selected, '1');
    selected = toggleSelectedTrack(selected, '4');
    selected = toggleSelectedTrack(selected, '1');
    expect(selected).toEqual(['3', '4']);
    selected = toggleSelectedTrack(selected, '1');
    expect(selected).toEqual(['3', '4', '1']);
    selected = toggleSelectedTrack(selected, '1');
    expect(selected).toEqual(['3', '4']);
  });

  it('keeps selection order and badges stable regardless of current search results', () => {
    const selected = ['4', '2', '1'];
    const visible = filterSetupTracks(tracks, 'midnight');
    expect(visible.map((item) => item.id)).toEqual(['1', '4']);
    expect(selected).toEqual(['4', '2', '1']);
    expect([...selectedTrackOrder(selected).entries()]).toEqual([
      ['4', 1],
      ['2', 2],
      ['1', 3],
    ]);
    expect(tracksForIds(tracks, selected).map((item) => item.id)).toEqual(['4', '2', '1']);
  });

  it('resolves selected tracks against the library and skips missing or duplicate ids', () => {
    expect(tracksForIds(tracks, ['3', 'missing', '1', '3']).map((item) => item.id)).toEqual([
      '3',
      '1',
    ]);
    expect(selectedTrackOrder(['a', 'b', 'a']).get('a')).toBe(1);
    expect([...selectedTrackOrder(['a', 'b', 'a']).entries()]).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
  });
});

describe('host session params and initial queue', () => {
  it('disables starting when no songs are selected', () => {
    expect(hostSessionRouteParams([])).toBeNull();
  });

  it('passes a multi-song selection as a compatible trackId plus ordered queue', () => {
    const params = hostSessionRouteParams(['4', '2', '1', '4']);
    expect(params).toEqual({
      trackId: '4',
      trackIds: encodeHostQueueParam(['4', '2', '1']),
    });
    expect(JSON.parse(params!.trackIds)).toEqual(['4', '2', '1']);
  });

  it('decodes ordered queue params, dropping unknown/duplicate ids', () => {
    const ids = resolveInitialQueueTrackIds(
      encodeHostQueueParam(['4', 'missing', '2', '4', '1']),
      '1',
      tracks.map((item) => item.id),
    );
    expect(ids).toEqual(['4', '2', '1']);
  });

  it('supports legacy single-track links and route params without a queue', () => {
    expect(resolveInitialQueueTrackIds(undefined, '2', tracks.map((item) => item.id))).toEqual([
      '2',
    ]);
    expect(
      resolveInitialQueueTrackIds('not-json', '2', tracks.map((item) => item.id)),
    ).toEqual(['2']);
    expect(
      resolveInitialQueueTrackIds(
        encodeHostQueueParam(['missing']),
        '3',
        tracks.map((item) => item.id),
      ),
    ).toEqual(['3']);
    expect(resolveInitialQueueTrackIds(undefined, undefined, tracks.map((item) => item.id))).toEqual(
      [],
    );
  });
});

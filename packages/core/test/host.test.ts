import { describe, expect, it } from 'vitest';
import { HostPlayback, formatBytes, formatTime, formatTimeLong, reconcileHostPlayer } from '../src/host';
import type { Track } from '../src/protocol';

const track: Track = {
  id: 'a'.repeat(64),
  title: 'Midnight Miles',
  artist: 'Kai Nova',
  album: 'Night Shift',
  durationMs: 180_000,
  mimeType: 'audio/mpeg',
  sizeBytes: 5_242_880,
  sha256: 'a'.repeat(64),
  artworkColor: '#D6FF3F',
  addedAt: 1,
};

describe('HostPlayback', () => {
  it('anchors playback to a timestamp', () => {
    let now = 1_000;
    const playback = new HostPlayback(() => now);
    playback.load(track, { autoplay: true });
    now = 6_000;
    expect(playback.currentPosition()).toBe(5_000);
  });

  it('pauses at the right position and resumes from it', () => {
    let now = 0;
    const playback = new HostPlayback(() => now);
    playback.load(track, { autoplay: true });
    now = 4_000;
    playback.pause();
    now = 30_000;
    expect(playback.currentPosition()).toBe(4_000);
    playback.play();
    now = 32_000;
    expect(playback.currentPosition()).toBe(6_000);
  });

  it('clamps seeks to the track duration', () => {
    const playback = new HostPlayback(() => 0);
    playback.load(track);
    playback.seek(999_999);
    expect(playback.currentPosition()).toBe(track.durationMs);
    playback.seek(-10);
    expect(playback.currentPosition()).toBe(0);
  });

  it('advances through the queue', () => {
    const next: Track = { ...track, id: 'b'.repeat(64), title: 'Second' };
    const playback = new HostPlayback(() => 0);
    playback.load(track, { autoplay: true, queue: [next] });
    const snapshot = playback.next();
    expect(snapshot.track?.id).toBe(next.id);
    expect(snapshot.state?.playing).toBe(true);
    expect(snapshot.queue).toHaveLength(0);
  });

  it('loads an ordered initial queue and preserves it across playback state', () => {
    const second: Track = { ...track, id: 'b'.repeat(64), title: 'Second' };
    const third: Track = { ...track, id: 'c'.repeat(64), title: 'Third' };
    const playback = new HostPlayback(() => 0);
    playback.load(track, { autoplay: false, queue: [third, second] });
    expect(playback.currentTrack?.id).toBe(track.id);
    expect(playback.currentQueue.map((item) => item.id)).toEqual([third.id, second.id]);
    expect(playback.snapshot().queue.map((item) => item.id)).toEqual([third.id, second.id]);
    playback.play();
    const firstNext = playback.next();
    expect(firstNext.track?.id).toBe(third.id);
    expect(firstNext.queue.map((item) => item.id)).toEqual([second.id]);
    const lastNext = playback.next();
    expect(lastNext.track?.id).toBe(second.id);
    expect(lastNext.queue).toHaveLength(0);
  });

  it('does not duplicate a track in the queue', () => {
    const playback = new HostPlayback(() => 0);
    playback.load(track);
    playback.addToQueue(track);
    playback.addToQueue(track);
    expect(playback.currentQueue).toHaveLength(0);
  });
});

describe('reconcileHostPlayer', () => {
  const base = {
    playerPlaying: false,
    didJustFinish: false,
    playerLoaded: true,
    currentTimeMs: 180_000,
    hostPlaying: true,
    hostPositionMs: 180_000,
    hasNext: true,
    finishHandled: false,
    recentlyCommanded: false,
  };

  it('advances to the queue when the track finishes', () => {
    expect(
      reconcileHostPlayer({ ...base, didJustFinish: true, hasNext: true }),
    ).toEqual({ type: 'next' });
  });

  it('stops when the finished track has no queued next track', () => {
    expect(
      reconcileHostPlayer({ ...base, didJustFinish: true, hasNext: false }),
    ).toEqual({ type: 'stop' });
  });

  it('pauses when the lock screen pauses playback', () => {
    expect(
      reconcileHostPlayer({
        ...base,
        playerPlaying: false,
        hostPlaying: true,
        didJustFinish: false,
        currentTimeMs: 42_000,
        hostPositionMs: 42_000,
      }),
    ).toEqual({ type: 'pause' });
  });

  it('runs a play from the lock screen and seeks to the native position', () => {
    expect(
      reconcileHostPlayer({
        ...base,
        playerPlaying: true,
        hostPlaying: false,
        didJustFinish: false,
        currentTimeMs: 42_000,
        hostPositionMs: 42_000,
      }),
    ).toEqual({ type: 'play', positionMs: 42_000 });
  });

  it('handles a finish before a play/pause mismatch even once', () => {
    expect(
      reconcileHostPlayer({ ...base, didJustFinish: true, finishHandled: true }),
    ).toEqual({ type: 'pause' });
    expect(
      reconcileHostPlayer({ ...base, didJustFinish: true, recentlyCommanded: true }),
    ).toEqual({ type: 'none' });
  });
});

describe('format helpers', () => {
  it('formats durations', () => {
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(65_000)).toBe('1:05');
    expect(formatTimeLong(3_665_000)).toBe('1:01:05');
  });

  it('formats sizes', () => {
    expect(formatBytes(0)).toBe('0 MB');
    expect(formatBytes(512_000)).toBe('500 KB');
    expect(formatBytes(5_242_880)).toBe('5.0 MB');
  });
});

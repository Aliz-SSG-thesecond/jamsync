import { describe, expect, it } from 'vitest';
import { HostPlayback, formatBytes, formatTime, formatTimeLong } from '../src/host';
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

  it('does not duplicate a track in the queue', () => {
    const playback = new HostPlayback(() => 0);
    playback.load(track);
    playback.addToQueue(track);
    playback.addToQueue(track);
    expect(playback.currentQueue).toHaveLength(0);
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

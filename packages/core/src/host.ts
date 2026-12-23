import type { PlaybackState, Track } from './protocol';

export interface HostPlaybackSnapshot {
  track: Track | null;
  state: PlaybackState | null;
  queue: Track[];
}

/**
 * The host's authoritative transport. It stores a position *anchor* rather
 * than ticking a counter every second, so a phone that was asleep for ten
 * minutes still computes the right position the moment it wakes up.
 */
export class HostPlayback {
  private track: Track | null = null;
  private queue: Track[] = [];
  private anchorPositionMs = 0;
  private anchorEpochMs: number;
  private isPlaying = false;
  private playbackRate = 1;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.anchorEpochMs = now();
  }

  get currentTrack(): Track | null {
    return this.track;
  }

  get currentQueue(): readonly Track[] {
    return this.queue;
  }

  get playing(): boolean {
    return this.isPlaying;
  }

  get positionMs(): number {
    return this.currentPosition(this.now());
  }

  load(track: Track, options: { autoplay?: boolean; queue?: Track[] } = {}): void {
    this.track = track;
    this.queue = options.queue ?? [];
    this.anchorPositionMs = 0;
    this.anchorEpochMs = this.now();
    this.playbackRate = 1;
    this.isPlaying = options.autoplay ?? false;
  }

  clear(): void {
    this.track = null;
    this.queue = [];
    this.anchorPositionMs = 0;
    this.anchorEpochMs = this.now();
    this.isPlaying = false;
    this.playbackRate = 1;
  }

  currentPosition(now = this.now()): number {
    if (!this.track) return 0;
    const raw = this.isPlaying
      ? this.anchorPositionMs + (now - this.anchorEpochMs) * this.playbackRate
      : this.anchorPositionMs;
    return clamp(raw, 0, this.track.durationMs);
  }

  play(now = this.now()): HostPlaybackSnapshot {
    if (!this.track) return this.snapshot(now);
    if (!this.isPlaying) {
      this.anchorPositionMs = this.currentPosition(now);
      this.anchorEpochMs = now;
      this.isPlaying = true;
    }
    return this.snapshot(now);
  }

  pause(now = this.now()): HostPlaybackSnapshot {
    if (!this.track) return this.snapshot(now);
    if (this.isPlaying) {
      this.anchorPositionMs = this.currentPosition(now);
      this.anchorEpochMs = now;
      this.isPlaying = false;
    }
    return this.snapshot(now);
  }

  seek(positionMs: number, now = this.now()): HostPlaybackSnapshot {
    if (!this.track) return this.snapshot(now);
    this.anchorPositionMs = clamp(positionMs, 0, this.track.durationMs);
    this.anchorEpochMs = now;
    return this.snapshot(now);
  }

  setRate(rate: number, now = this.now()): HostPlaybackSnapshot {
    const next = clamp(rate, 0.5, 2);
    this.anchorPositionMs = this.currentPosition(now);
    this.anchorEpochMs = now;
    this.playbackRate = next;
    return this.snapshot(now);
  }

  addToQueue(track: Track): HostPlaybackSnapshot {
    if (!this.queue.some((item) => item.id === track.id) && this.track?.id !== track.id) {
      this.queue.push(track);
    }
    return this.snapshot();
  }

  removeFromQueue(trackId: string): HostPlaybackSnapshot {
    this.queue = this.queue.filter((track) => track.id !== trackId);
    return this.snapshot();
  }

  /** Move to the next queued track, or stop at the end of the queue. */
  next(options: { autoplay?: boolean } = {}, now = this.now()): HostPlaybackSnapshot {
    const nextTrack = this.queue.shift();
    if (!nextTrack) {
      this.pause(now);
      return this.snapshot(now);
    }
    this.load(nextTrack, { autoplay: options.autoplay ?? this.isPlaying, queue: this.queue });
    this.anchorEpochMs = now;
    return this.snapshot(now);
  }

  snapshot(now = this.now()): HostPlaybackSnapshot {
    return {
      track: this.track,
      state: this.state(now),
      queue: [...this.queue],
    };
  }

  state(now = this.now()): PlaybackState | null {
    if (!this.track) return null;
    return {
      trackId: this.track.id,
      positionMs: this.currentPosition(now),
      rate: this.playbackRate,
      epochMs: now,
      playing: this.isPlaying,
    };
  }
}

export type HostReconcileAction =
  | { type: 'none' }
  | { type: 'next' }
  | { type: 'stop' }
  | { type: 'play'; positionMs: number }
  | { type: 'pause' }
  | { type: 'seek'; positionMs: number };

export interface HostReconcileInput {
  /** Native player is actually playing. */
  playerPlaying: boolean;
  /** Native player reported end of the loaded track. */
  didJustFinish: boolean;
  playerLoaded: boolean;
  /** Native player position in milliseconds. */
  currentTimeMs: number;
  /** Host anchor is playing. */
  hostPlaying: boolean;
  /** Host anchor position in milliseconds. */
  hostPositionMs: number;
  hasNext: boolean;
  finishHandled: boolean;
  /** A user/host command landed recently; let its own effect apply first. */
  recentlyCommanded: boolean;
}

/**
 * Decide how the host should reconcile the native player with its anchor.
 * A track finishing is checked before the play/pause mismatch: at end of
 * track the native player reports `playing: false` and `didJustFinish: true`,
 * while the anchor is still marked playing. Treating that as a pause
 * swallowed the finish and broke queue auto-advance.
 */
export function reconcileHostPlayer(input: HostReconcileInput): HostReconcileAction {
  if (input.recentlyCommanded) return { type: 'none' };

  if (input.didJustFinish && input.hostPlaying && !input.finishHandled) {
    return input.hasNext ? { type: 'next' } : { type: 'stop' };
  }

  if (input.playerPlaying !== input.hostPlaying) {
    if (input.playerPlaying) {
      return { type: 'play', positionMs: input.currentTimeMs };
    }
    return { type: 'pause' };
  }

  if (
    input.playerLoaded &&
    input.hostPlaying &&
    Math.abs(input.currentTimeMs - input.hostPositionMs) > 1600
  ) {
    return { type: 'seek', positionMs: input.currentTimeMs };
  }

  return { type: 'none' };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0:00';
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function formatTimeLong(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0:00';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds
      .toString()
      .padStart(2, '0')}`;
  }
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

export function makeId(prefix = ''): string {
  const random = Math.random().toString(36).slice(2, 10);
  const time = Date.now().toString(36);
  return `${prefix}${prefix ? '_' : ''}${time}${random}`;
}

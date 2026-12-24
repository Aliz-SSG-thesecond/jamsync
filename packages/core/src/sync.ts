import type { PlaybackState, ResyncReason } from './protocol';

export const SYNC = {
  /** Above this, a hard seek is less noticeable than hearing the drift. */
  hardSeekMs: 250,
  /** Below this, the two phones are indistinguishable. */
  deadbandMs: 40,
  /** Largest temporary rate correction. A 3% pitch change is inaudible-ish. */
  maxRateDelta: 0.03,
  /** Never seek in the last two seconds; it sounds like a skip. */
  endGuardMs: 2000,
  /** A rate correction is abandoned if it has not converged by then. */
  rateCorrectionTimeoutMs: 7000,
  /** Stop correcting when the drift is comfortably inside the deadband. */
  rateSettledMs: 15,
  /** Low-frequency check; the clock extrapolation does the real work. */
  checkIntervalMs: 1500,
} as const;

export type DriftAction =
  | { kind: 'none'; driftMs: number; targetPositionMs: number }
  | {
      kind: 'seek';
      driftMs: number;
      targetPositionMs: number;
      reason: 'drift' | 'resync';
    }
  | {
      kind: 'rate';
      driftMs: number;
      targetPositionMs: number;
      rate: number;
    };

export interface DriftInput {
  targetPositionMs: number;
  actualPositionMs: number;
  durationMs: number;
  playing: boolean;
  /** Force a hard seek (foreground, reconnect, manual resync). */
  forceSeek?: boolean;
  /** Host playback rate; guest corrections are relative to it. */
  baseRate?: number;
}

/** Position the guest should be hearing at host clock `hostNowMs`. */
export function positionAtHostTime(
  state: PlaybackState,
  hostNowMs: number,
): number {
  if (!state.playing) return state.positionMs;
  const elapsed = Math.max(0, hostNowMs - state.epochMs);
  return state.positionMs + elapsed * state.rate;
}

/**
 * User-adjustable output-delay compensation. This is deliberately separate
 * from the clock offset: the clock estimate stays untouched and only the
 * playback target shifts by this amount.
 *
 * Positive values mean the phone's audio output (for example Bluetooth
 * headphones) lags behind the host, so the guest plays this many milliseconds
 * ahead. Negative values make the guest play behind the host.
 */
export const OUTPUT_DELAY = {
  minMs: -500,
  maxMs: 500,
  stepMs: 10,
  defaultMs: 0,
} as const;

export function clampOutputDelayMs(valueMs: number): number {
  if (!Number.isFinite(valueMs)) return OUTPUT_DELAY.defaultMs;
  return Math.min(OUTPUT_DELAY.maxMs, Math.max(OUTPUT_DELAY.minMs, valueMs));
}

/** Snap a delay value to the slider's 10 ms steps and clamp it to ±500 ms. */
export function quantizeOutputDelayMs(valueMs: number): number {
  const clamped = clampOutputDelayMs(valueMs);
  const stepped =
    Math.round((clamped - OUTPUT_DELAY.minMs) / OUTPUT_DELAY.stepMs) * OUTPUT_DELAY.stepMs +
    OUTPUT_DELAY.minMs;
  return clampOutputDelayMs(stepped);
}

/** Guest playback target at return time, including output-delay compensation. */
export function positionAtHostTimeWithOutputDelay(
  state: PlaybackState,
  hostNowMs: number,
  outputDelayMs: number,
  durationMs?: number,
): number {
  const shifted = Math.max(
    0,
    positionAtHostTime(state, hostNowMs) + clampOutputDelayMs(outputDelayMs),
  );
  if (durationMs !== undefined && durationMs > 0) {
    return Math.min(durationMs, shifted);
  }
  return shifted;
}

export function isNearEnd(
  positionMs: number,
  durationMs: number,
  guardMs = SYNC.endGuardMs,
): boolean {
  return durationMs > 0 && positionMs >= durationMs - guardMs;
}

/**
 * Decide what to do about the difference between where the guest is and where
 * the host says it should be.
 *
 * Positive drift means the guest is behind the host.
 */
export function planDriftCorrection(input: DriftInput): DriftAction {
  const {
    targetPositionMs,
    actualPositionMs,
    durationMs,
    playing,
    forceSeek = false,
    baseRate = 1,
  } = input;

  const driftMs = targetPositionMs - actualPositionMs;

  if (!playing) {
    return { kind: 'none', driftMs, targetPositionMs };
  }

  if (isNearEnd(actualPositionMs, durationMs) || isNearEnd(targetPositionMs, durationMs)) {
    // Let the track finish. A seek here is more disruptive than 250ms of drift.
    return { kind: 'none', driftMs, targetPositionMs };
  }

  if (forceSeek || Math.abs(driftMs) > SYNC.hardSeekMs) {
    return {
      kind: 'seek',
      driftMs,
      targetPositionMs,
      reason: forceSeek ? 'resync' : 'drift',
    };
  }

  if (Math.abs(driftMs) > SYNC.deadbandMs) {
    // If the guest is behind (positive drift), speed up.
    const direction = driftMs > 0 ? 1 : -1;
    const rate = clamp(baseRate + direction * SYNC.maxRateDelta, 0.5, 2);
    return { kind: 'rate', driftMs, targetPositionMs, rate };
  }

  return { kind: 'none', driftMs, targetPositionMs };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export type SyncStatus =
  | 'idle'
  | 'syncing'
  | 'locked'
  | 'correcting'
  | 'resyncing'
  | 'unsynced'
  | 'ended';

export interface SyncSnapshot {
  status: SyncStatus;
  driftMs: number;
  targetPositionMs: number;
  offsetMs: number | null;
  rttMs: number | null;
  lastResyncReason: ResyncReason | null;
  lastActionAt: number | null;
}

export interface SyncControllerOptions {
  /** The track length, needed for the end guard. */
  durationMs: number;
  /** Called when the engine wants to hard seek. */
  onSeek: (positionMs: number) => void;
  /** Called when the engine wants a temporary playback-rate change. */
  onRate: (rate: number) => void;
  /** Called whenever the public snapshot changes. */
  onChange?: (snapshot: SyncSnapshot) => void;
  now?: () => number;
}

interface ActiveCorrection {
  startedAt: number;
  rate: number;
}

/**
 * Stateful guest-side sync loop.
 *
 * The host is authority. This controller only decides *when* to nudge local
 * playback; it never sends timing corrections back to the host.
 */
export class SyncController {
  private state: PlaybackState | null = null;
  private offsetMs: number | null = null;
  private rttMs: number | null = null;
  private correction: ActiveCorrection | null = null;
  private status: SyncStatus = 'idle';
  private lastResyncReason: ResyncReason | null = null;
  private lastActionAt: number | null = null;
  private lastDriftMs = 0;
  private lastTarget = 0;
  private outputDelayMs = 0;
  private readonly now: () => number;

  constructor(private readonly options: SyncControllerOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Update the track length after a queue change without losing the clock. */
  setDurationMs(durationMs: number): void {
    this.options.durationMs = durationMs;
  }

  /**
   * Adjust only the playback target, leaving the measured clock offset alone.
   * Does not seek by itself; the next tick or an explicit forceResync applies
   * the new target once so slider changes do not loop resyncs.
   */
  setOutputDelayMs(outputDelayMs: number): void {
    this.outputDelayMs = clampOutputDelayMs(outputDelayMs);
  }

  getOutputDelayMs(): number {
    return this.outputDelayMs;
  }

  private targetAt(hostNowMs: number): number {
    return positionAtHostTimeWithOutputDelay(
      this.state as PlaybackState,
      hostNowMs,
      this.outputDelayMs,
      this.options.durationMs,
    );
  }

  setClock(offsetMs: number, rttMs: number): void {
    this.offsetMs = offsetMs;
    this.rttMs = rttMs;
    if (this.status === 'unsynced') this.status = 'syncing';
    this.emit();
  }

  setHostState(state: PlaybackState): void {
    this.state = state;
    this.lastResyncReason = 'start';
    this.status = 'syncing';
    this.correction = null;
    this.options.onRate(1);
    this.emit();
  }

  /**
   * Refresh the host anchor without resetting an active correction. Used for
   * soft state refreshes that do not represent a transport change.
   */
  setAnchor(state: PlaybackState): void {
    this.state = state;
  }

  clearHostState(): void {
    this.state = null;
    this.status = 'idle';
    this.emit();
  }

  getOffsetMs(): number | null {
    return this.offsetMs;
  }

  getStatus(): SyncStatus {
    return this.status;
  }

  /**
   * Run the decision loop. `actualPositionMs` should come from the local player,
   * and `localNow` should be read as close to it as possible.
   */
  tick(actualPositionMs: number, localNow = this.now()): DriftAction {
    if (!this.state || this.offsetMs === null) {
      this.status = this.state ? 'unsynced' : 'idle';
      this.emit();
      return { kind: 'none', driftMs: 0, targetPositionMs: actualPositionMs };
    }

    const hostNow = localNow + this.offsetMs;
    const targetPositionMs = this.targetAt(hostNow);
    const baseRate = this.state.rate;

    // If a temporary correction has run its course, put the rate back first.
    if (this.correction) {
      const elapsed = localNow - this.correction.startedAt;
      if (elapsed >= SYNC.rateCorrectionTimeoutMs) {
        this.correction = null;
        this.options.onRate(baseRate);
      }
    }

    const action = planDriftCorrection({
      targetPositionMs,
      actualPositionMs,
      durationMs: this.options.durationMs,
      playing: this.state.playing,
      baseRate,
    });

    this.lastDriftMs = action.driftMs;
    this.lastTarget = targetPositionMs;

    if (action.kind === 'seek') {
      this.correction = null;
      this.options.onRate(baseRate);
      this.options.onSeek(action.targetPositionMs);
      this.status = action.reason === 'resync' ? 'resyncing' : 'correcting';
      this.lastActionAt = localNow;
      this.emit();
      return action;
    }

    if (action.kind === 'rate') {
      if (this.correction) {
        if (Math.abs(action.driftMs) <= SYNC.rateSettledMs) {
          this.correction = null;
          this.options.onRate(baseRate);
          this.status = 'locked';
        }
        // Do not stack a second rate change on top of an active one.
        this.emit();
        return action;
      }
      this.correction = {
        startedAt: localNow,
        rate: action.rate,
      };
      this.options.onRate(action.rate);
      this.status = 'correcting';
      this.lastActionAt = localNow;
      this.emit();
      return action;
    }

    if (this.correction && Math.abs(action.driftMs) <= SYNC.rateSettledMs) {
      this.correction = null;
      this.options.onRate(baseRate);
    }
    this.status = this.correction ? 'correcting' : 'locked';
    this.emit();
    return action;
  }

  /**
   * Called on foreground, reconnect, network change, or a host seek. A forced
   * resync always snaps to the host, unless the track is within the end guard.
   */
  forceResync(
    reason: ResyncReason,
    actualPositionMs: number,
    localNow = this.now(),
  ): DriftAction {
    this.lastResyncReason = reason;
    this.correction = null;
    this.options.onRate(this.state?.rate ?? 1);

    if (!this.state || this.offsetMs === null) {
      this.status = 'unsynced';
      this.emit();
      return { kind: 'none', driftMs: 0, targetPositionMs: actualPositionMs };
    }

    const hostNow = localNow + this.offsetMs;
    const targetPositionMs = this.targetAt(hostNow);
    const driftMs = targetPositionMs - actualPositionMs;

    if (isNearEnd(actualPositionMs, this.options.durationMs)) {
      this.status = 'locked';
      this.emit();
      return { kind: 'none', driftMs, targetPositionMs };
    }

    this.options.onSeek(targetPositionMs);
    this.status = 'resyncing';
    this.lastActionAt = localNow;
    this.lastDriftMs = driftMs;
    this.lastTarget = targetPositionMs;
    this.emit();
    return {
      kind: 'seek',
      driftMs,
      targetPositionMs,
      reason: 'resync',
    };
  }

  getSnapshot(): SyncSnapshot {
    return {
      status: this.status,
      driftMs: this.lastDriftMs,
      targetPositionMs: this.lastTarget,
      offsetMs: this.offsetMs,
      rttMs: this.rttMs,
      lastResyncReason: this.lastResyncReason,
      lastActionAt: this.lastActionAt,
    };
  }

  private emit(): void {
    this.options.onChange?.(this.getSnapshot());
  }
}

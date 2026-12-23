import { describe, expect, it } from 'vitest';
import { ClockSynchronizer } from '../src/clock';
import { SyncController, positionAtHostTime } from '../src/sync';
import type { PlaybackState } from '../src/protocol';

/**
 * Deterministic simulation of one host and N guests on a lossy, jittery link.
 *
 * Everything runs on a virtual clock: no real timers, no wall-clock reads.
 * Each guest has:
 *   - its own clock skew (guest local = host + skew),
 *   - a base network latency and a jitter fraction,
 *   - a ping schedule (burst of 8 at 130ms, then one every 2s),
 *   - a player whose position advances at whatever rate the controller set.
 */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TRACK_ID = 'sim-track';
const TRACK_DURATION_MS = 900_000;
const START_POSITION_MS = 30_000;
const TICK_MS = 250;
const STEP_MS = 50;
const WARMUP_MS = 15_000;

interface GuestSpec {
  name: string;
  skewMs: number;
  latencyBaseMs: number;
  jitterFraction: number;
  /** Crystal error in parts per million: the guest's clock runs fast (+) or slow (-). */
  crystalPpm: number;
}

const GUESTS: GuestSpec[] = [
  { name: 'guests-fast', skewMs: 350, latencyBaseMs: 15, jitterFraction: 0.3, crystalPpm: 70 },
  { name: 'guest-mid', skewMs: -120, latencyBaseMs: 25, jitterFraction: 0.5, crystalPpm: -90 },
  { name: 'guest-slow', skewMs: 2_400, latencyBaseMs: 60, jitterFraction: 0.5, crystalPpm: 120 },
  { name: 'guest-far', skewMs: -1_800, latencyBaseMs: 120, jitterFraction: 0.6, crystalPpm: -150 },
  { name: 'guest-wifi', skewMs: 0, latencyBaseMs: 40, jitterFraction: 0.8, crystalPpm: 50 },
];

interface PendingSample {
  arriveLocalMs: number;
  t0: number;
  t1: number;
  t2: number;
  t3: number;
}

interface GuestState {
  spec: GuestSpec;
  clock: ClockSynchronizer;
  controller: SyncController;
  posMs: number;
  rate: number;
  nextPingLocalMs: number;
  pingsInBurst: number;
  nextTickHostMs: number;
  pending: PendingSample[];
  seeks: number[];
  driftSamples: number[];
  lastOffsetMs: number | null;
}

interface Scenario {
  guestCount: number;
  durationMs: number;
  seed: number;
  startHostMs: number;
  onStep?: (ctx: {
    hostNow: number;
    guests: GuestState[];
    hostState: PlaybackState;
  }) => void;
}

function stateAt(hostNow: number, startHostMs: number, positionMs = START_POSITION_MS): PlaybackState {
  return {
    trackId: TRACK_ID,
    positionMs,
    rate: 1,
    epochMs: startHostMs,
    playing: true,
  };
}

function createScenario(opts: Scenario) {
  const rng = mulberry32(opts.seed);
  const duration = opts.durationMs;
  const endHostMs = opts.startHostMs + duration;
  let hostState = stateAt(opts.startHostMs, opts.startHostMs);
  let hostNow = opts.startHostMs;

  const guests: GuestState[] = GUESTS.slice(0, opts.guestCount).map((spec) => {
    const guest: GuestState = {
      spec,
      clock: new ClockSynchronizer(8),
      controller: undefined as unknown as SyncController,
      posMs: START_POSITION_MS,
      rate: 1,
      nextPingLocalMs: 0,
      pingsInBurst: 0,
      nextTickHostMs: opts.startHostMs,
      pending: [],
      seeks: [],
      driftSamples: [],
      lastOffsetMs: null,
    };
    guest.controller = new SyncController({
      durationMs: TRACK_DURATION_MS,
      onSeek: (target) => {
        guest.posMs = Math.min(TRACK_DURATION_MS, Math.max(0, target));
        guest.seeks.push(hostNow);
      },
      onRate: (rate) => {
        guest.rate = rate;
      },
      now: () => hostNow + spec.skewMs,
    });
    guest.nextPingLocalMs = hostNow + spec.skewMs;
    guest.controller.setHostState(hostState);
    return guest;
  });

  const trueTargetAt = (atHostMs: number): number => positionAtHostTime(hostState, atHostMs);

  const advance = (ms: number): void => {
    for (const guest of guests) {
      guest.posMs += ms * guest.rate * (1 + guest.spec.crystalPpm / 1_000_000);
    }
    hostNow += ms;
  };

  const sendPings = (guest: GuestState): void => {
    const spec = guest.spec;
    const localNow = hostNow + spec.skewMs;
    const t0 = localNow;
    const jitter = spec.jitterFraction;
    // 1% of requests hit a congested link and take 150–400ms one-way.
    const spike1 = rng() < 0.01 ? 150 + rng() * 250 : 0;
    const spike2 = rng() < 0.01 ? 150 + rng() * 250 : 0;
    const d1 = spec.latencyBaseMs * (1 + rng() * jitter) + spike1;
    const d2 = spec.latencyBaseMs * (1 + rng() * jitter) + spike2;
    const proc = 1 + rng() * 4;
    const t1 = hostNow + d1;
    const t2 = t1 + proc;
    const t3 = t2 + d2 + spec.skewMs;
    guest.pending.push({ arriveLocalMs: t3, t0, t1, t2, t3 });
  };

  const run = (): { guests: GuestState[]; hostNow: number; duration: number; endHostMs: number } => {
    while (hostNow < endHostMs) {
      for (const guest of guests) {
        const localNow = hostNow + guest.spec.skewMs;

        // Schedule and deliver pings.
        while (localNow >= guest.nextPingLocalMs) {
          sendPings(guest);
          guest.pingsInBurst += 1;
          guest.nextPingLocalMs += guest.pingsInBurst < 8 ? 130 : 2_000;
        }
        if (guest.pending.length > 0) {
          const stillWaiting: PendingSample[] = [];
          for (const sample of guest.pending) {
            if (sample.arriveLocalMs <= localNow) {
              const estimate = guest.clock.add({
                t0: sample.t0,
                t1: sample.t1,
                t2: sample.t2,
                t3: sample.t3,
              });
              if (estimate) {
                guest.lastOffsetMs = estimate.offsetMs;
                guest.controller.setClock(estimate.offsetMs, estimate.rttMs);
              }
            } else {
              stillWaiting.push(sample);
            }
          }
          guest.pending = stillWaiting;
        }

        // Tick the sync controller at 250ms.
        if (hostNow >= guest.nextTickHostMs) {
          const trueTarget = trueTargetAt(hostNow);
          guest.driftSamples.push(Math.abs(guest.posMs - trueTarget));
          guest.controller.tick(guest.posMs, localNow);
          guest.nextTickHostMs += TICK_MS;
        }
      }

      opts.onStep?.({ hostNow, guests, hostState });
      advance(STEP_MS);
    }
    return { guests, hostNow, duration, endHostMs };
  };

  return {
    get hostState() {
      return hostState;
    },
    setHostState: (next: PlaybackState) => {
      hostState = next;
      for (const guest of guests) guest.controller.setHostState(next);
    },
    run,
  };
}

function p95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)] as number;
}

function max(values: readonly number[]): number {
  return values.reduce((acc, value) => Math.max(acc, value), 0);
}

describe('multi-guest simulation', () => {
  it('keeps 5 guests with 15–120ms links and up to 80% jitter under 150ms p95 for 10 minutes', () => {
    const scenario = createScenario({
      guestCount: 5,
      durationMs: 600_000,
      seed: 0x51ed,
      startHostMs: 1_000_000,
    });
    const { guests } = scenario.run();

    const steadyDrift: number[] = [];
    for (const guest of guests) {
      // Drop the first TICK count: warm-up happens before WARMUP_MS.
      const skip = Math.floor(WARMUP_MS / TICK_MS);
      steadyDrift.push(...guest.driftSamples.slice(skip));
    }

    const p95Drift = p95(steadyDrift);
    const meanDrift = steadyDrift.reduce((acc, v) => acc + v, 0) / steadyDrift.length;
    const maxDrift = max(steadyDrift);
    const maxSteadySeeksPerGuest = Math.max(
      ...guests.map((g) => g.seeks.filter((t) => t >= 1_000_000 + WARMUP_MS).length),
    );

    // Report numbers in the failure message so regressions are diagnosable.
    const summary = `p95=${p95Drift.toFixed(1)}ms mean=${meanDrift.toFixed(1)}ms max=${maxDrift.toFixed(1)}ms seeks=${maxSteadySeeksPerGuest}`;

    expect(p95Drift, summary).toBeLessThan(150);
    expect(maxDrift, summary).toBeLessThan(400);
    // No more than one seek per guest per 10 seconds on average, in steady state.
    expect(maxSteadySeeksPerGuest, summary).toBeLessThanOrEqual(
      Math.ceil((600_000 - WARMUP_MS) / 10_000),
    );
  });

  it('recovers to under 50ms within 3 seconds after a 2-second network stall', () => {
    let stallStart = 0;
    let stallEnd = 0;
    let stalledGuest: GuestState | null = null;
    const stallAt = 1_000_000 + 30_000;
    let reconnectDrift: number[] = [];

    const scenario = createScenario({
      guestCount: 1,
      durationMs: 60_000,
      seed: 0xbeef,
      startHostMs: 1_000_000,
      onStep: ({ hostNow, guests }) => {
        const guest = guests[0] as GuestState;
        if (hostNow === stallAt) {
          stalledGuest = guest;
          stallStart = hostNow;
          stallEnd = hostNow + 2_000;
          // Simulate total link loss: nothing arrives, nothing is sent.
          guest.pending = [];
          guest.nextPingLocalMs = Number.POSITIVE_INFINITY;
        }
        if (hostNow >= stallEnd && hostNow < stallEnd + STEP_MS) {
          // Reconnect: skip the stale burst and force a resync like the app does.
          guest.nextPingLocalMs = hostNow + guest.spec.skewMs;
          guest.pingsInBurst = 0;
          guest.controller.forceResync('reconnect', guest.posMs, hostNow + guest.spec.skewMs);
        }
        if (hostNow > stallEnd + 3_000 && hostNow <= stallEnd + 10_000) {
          const trueTarget = positionAtHostTime(stateAt(1_000_000, 1_000_000), hostNow);
          reconnectDrift.push(Math.abs(guest.posMs - trueTarget));
        }
      },
    });
    scenario.run();

    expect(stalledGuest).not.toBeNull();
    expect(stallStart).toBeGreaterThan(0);
    // After the 3s recovery budget, every sample must be under 50ms.
    expect(max(reconnectDrift)).toBeLessThan(50);
  });

  it('converges after the host seeks mid-playback', () => {
    const seekAt = 1_000_000 + 20_000;
    let afterSeek: number[] = [];
    let guestRef: GuestState | null = null;

    const scenario = createScenario({
      guestCount: 1,
      durationMs: 45_000,
      seed: 0xa11ce,
      startHostMs: 1_000_000,
      onStep: ({ hostNow, guests, hostState }) => {
        const guest = guests[0] as GuestState;
        if (hostNow === seekAt) {
          guestRef = guest;
          // Host jumps from ~50s to 5 minutes and re-anchors.
          scenario.setHostState({
            ...hostState,
            positionMs: 300_000,
            epochMs: hostNow,
            rate: 1,
            playing: true,
          });
        }
        if (hostNow > seekAt + 2_000 && hostNow < seekAt + 10_000) {
          afterSeek.push(Math.abs(guest.posMs - (300_000 + (hostNow - seekAt))));
        }
      },
    });
    scenario.run();

    expect(guestRef).not.toBeNull();
    expect(max(afterSeek)).toBeLessThan(50);
  });

  it('never seeks inside the final two seconds of the track', () => {
    const onSeek: number[] = [];
    const controller = new SyncController({
      durationMs: 30_000,
      onSeek: (pos) => onSeek.push(pos),
      onRate: () => undefined,
      now: () => 500_000,
    });
    controller.setClock(0, 10);
    controller.setHostState({
      trackId: TRACK_ID,
      positionMs: 29_000,
      rate: 1,
      epochMs: 500_000,
      playing: true,
    });
    controller.tick(29_000, 500_000);
    // A 500ms discrepancy is normally a hard seek; inside the end guard it must not be.
    controller.forceResync('foreground', 28_500, 500_000 + 1_000);
    expect(onSeek).toHaveLength(0);
  });
});

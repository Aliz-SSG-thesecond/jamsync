/**
 * NTP-style clock estimation for a single host.
 *
 * The guest sends t0, the host answers with t1 (receive) and t2 (send), and the
 * guest records t3 on arrival. All four values are epoch milliseconds.
 *
 * offset = server clock - guest clock
 * rtt    = network round trip, excluding host processing time
 */
export interface ClockSample {
  t0: number;
  t1: number;
  t2: number;
  t3: number;
}

export interface OffsetEstimate {
  /** Add this to a local clock reading to estimate the host clock. */
  offsetMs: number;
  rttMs: number;
  samples: number;
  /** Median absolute deviation of the accepted samples, in ms. */
  jitterMs: number;
  /** True once enough samples have been collected to trust the estimate. */
  confident: boolean;
}

export const MIN_CONFIDENT_SAMPLES = 4;
export const DEFAULT_MAX_SAMPLES = 8;

export function sampleOffset(sample: ClockSample): {
  offsetMs: number;
  rttMs: number;
} {
  const { t0, t1, t2, t3 } = sample;
  // Round-trip minus the host's own processing time.
  const rttMs = Math.max(0, t3 - t0 - (t2 - t1));
  // Midpoint comparison; equivalent to ((t1 - t0) + (t2 - t3)) / 2.
  const offsetMs = (t1 + t2) / 2 - (t0 + t3) / 2;
  return { offsetMs, rttMs };
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] as number;
  return ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

export function medianAbsoluteDeviation(
  values: readonly number[],
  center = median(values),
): number {
  if (values.length === 0) return 0;
  return median(values.map((value) => Math.abs(value - center)));
}

/**
 * Median offset with a MAD-based outlier filter. The filter is deliberately
 * loose: on a gym Wi-Fi network a few 50ms samples are normal, while a single
 * 2s sample is almost always a scheduler hiccup and must not move the clock.
 */
export function estimateOffset(
  samples: readonly ClockSample[],
  options: { maxSamples?: number; madMultiplier?: number } = {},
): OffsetEstimate | null {
  if (samples.length === 0) return null;

  const maxSamples = options.maxSamples ?? DEFAULT_MAX_SAMPLES;
  const madMultiplier = options.madMultiplier ?? 3.5;
  const measured = samples.slice(-maxSamples).map((sample) => ({
    sample,
    ...sampleOffset(sample),
  }));

  const offsetCenter = median(measured.map((entry) => entry.offsetMs));
  const spread = medianAbsoluteDeviation(
    measured.map((entry) => entry.offsetMs),
    offsetCenter,
  );

  // 1.4826 turns MAD into a standard-deviation equivalent for normal data.
  // The floor keeps a perfectly clean set from rejecting a 1ms sample.
  const cutoff = Math.max(1, madMultiplier * 1.4826 * spread);
  const accepted = measured.filter(
    (entry) => Math.abs(entry.offsetMs - offsetCenter) <= cutoff,
  );
  const kept = accepted.length >= Math.min(3, measured.length) ? accepted : measured;

  const offsetMs = median(kept.map((entry) => entry.offsetMs));
  const rttMs = median(kept.map((entry) => entry.rttMs));
  const jitterMs = medianAbsoluteDeviation(
    kept.map((entry) => entry.offsetMs),
    offsetMs,
  );

  return {
    offsetMs,
    rttMs,
    samples: kept.length,
    jitterMs,
    confident: kept.length >= MIN_CONFIDENT_SAMPLES,
  };
}

/**
 * Collects ping samples. Keeping the last N (rather than every sample forever)
 * lets the estimate follow a phone whose clock was adjusted mid-session.
 */
export class ClockSynchronizer {
  private readonly samples: ClockSample[] = [];
  private readonly maxSamples: number;

  constructor(maxSamples = DEFAULT_MAX_SAMPLES) {
    this.maxSamples = maxSamples;
  }

  add(sample: ClockSample): OffsetEstimate | null {
    this.samples.push(sample);
    if (this.samples.length > this.maxSamples) {
      this.samples.splice(0, this.samples.length - this.maxSamples);
    }
    return this.estimate();
  }

  estimate(): OffsetEstimate | null {
    return estimateOffset(this.samples, { maxSamples: this.maxSamples });
  }

  get size(): number {
    return this.samples.length;
  }

  get all(): readonly ClockSample[] {
    return this.samples;
  }

  reset(): void {
    this.samples.length = 0;
  }

  /** Host clock estimate for a local clock reading. */
  toHostTime(localNow: number): number | null {
    const estimate = this.estimate();
    if (!estimate) return null;
    return localNow + estimate.offsetMs;
  }
}

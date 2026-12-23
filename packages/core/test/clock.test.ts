import { describe, expect, it } from 'vitest';
import {
  ClockSynchronizer,
  estimateOffset,
  median,
  sampleOffset,
  type ClockSample,
} from '../src/clock';

function sample(offset: number, rtt: number, start = 10_000): ClockSample {
  const t0 = start;
  const t3 = start + rtt;
  const t1 = start + rtt / 2 + offset;
  const t2 = t1;
  return { t0, t1, t2, t3 };
}

describe('sampleOffset', () => {
  it('recovers a symmetric offset and round trip', () => {
    const result = sampleOffset(sample(0, 200));
    expect(result.offsetMs).toBe(0);
    expect(result.rttMs).toBe(200);
  });

  it('recovers a server clock that is ahead', () => {
    const result = sampleOffset(sample(5_000, 80));
    expect(result.offsetMs).toBeCloseTo(5_000, 5);
    expect(result.rttMs).toBe(80);
  });

  it('never returns a negative round trip', () => {
    const result = sampleOffset({ t0: 0, t1: 50, t2: 200, t3: 10 });
    expect(result.rttMs).toBe(0);
  });
});

describe('median', () => {
  it('handles odd, even, and empty input', () => {
    expect(median([])).toBe(0);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('estimateOffset', () => {
  it('rejects a single wild outlier', () => {
    const samples = [sample(1_000, 40), sample(1_000, 60), sample(1_000, 30), sample(31_000, 40)];
    const estimate = estimateOffset(samples);
    expect(estimate).not.toBeNull();
    expect(estimate!.offsetMs).toBeCloseTo(1_000, 0);
    expect(estimate!.samples).toBe(3);
  });

  it('reports confidence only after four accepted samples', () => {
    const three = estimateOffset([sample(10, 20), sample(10, 20), sample(10, 20)]);
    const four = estimateOffset([
      sample(10, 20),
      sample(10, 20),
      sample(10, 20),
      sample(10, 20),
    ]);
    expect(three!.confident).toBe(false);
    expect(four!.confident).toBe(true);
  });

  it('uses a median so one slow sample cannot drag the estimate', () => {
    const samples = [
      sample(500, 20),
      sample(502, 25),
      sample(498, 30),
      sample(900, 1_500),
    ];
    expect(estimateOffset(samples)!.offsetMs).toBeCloseTo(500, 0);
  });
});

describe('ClockSynchronizer', () => {
  it('keeps only the latest window', () => {
    const clock = new ClockSynchronizer(4);
    for (let index = 0; index < 10; index += 1) {
      clock.add(sample(index * 10, 20));
    }
    expect(clock.size).toBe(4);
    expect(clock.all).toHaveLength(4);
  });

  it('converts local time to host time', () => {
    const clock = new ClockSynchronizer();
    clock.add(sample(1_234, 30));
    clock.add(sample(1_234, 40));
    clock.add(sample(1_234, 20));
    clock.add(sample(1_234, 30));
    expect(clock.toHostTime(10_000)).toBeCloseTo(11_234, 0);
  });

  it('resets cleanly', () => {
    const clock = new ClockSynchronizer();
    clock.add(sample(0, 20));
    clock.reset();
    expect(clock.estimate()).toBeNull();
    expect(clock.toHostTime(1)).toBeNull();
  });
});

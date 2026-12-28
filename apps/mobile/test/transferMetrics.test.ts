import { describe, expect, it } from 'vitest';

import {
  TransferMetrics,
  formatTransferMetrics,
  type TransferStage,
} from '../src/lib/transferMetrics';

describe('TransferMetrics', () => {
  it('records stage counts, totals, max, bytes and payload cadence with an injected clock', async () => {
    let now = 10;
    const events: Array<[TransferStage, number, number]> = [];
    const metrics = new TransferMetrics('host', {
      clock: () => now,
      traceId: 'trace-123',
      onStage: (stage, durationMs, bytes) => events.push([stage, durationMs, bytes]),
    });

    await metrics.measure('hostFileRead', 100, async () => {
      now = 19;
    });
    now = 23;
    metrics.measureSync('hostFileRead', 250, () => {
      now = 30;
    });
    now = 30;
    metrics.record('hostSocketWrite', 4, 100);
    now = 35;
    metrics.markChunk(100);
    now = 47;
    metrics.markChunk(250);

    expect(events).toEqual([
      ['hostFileRead', 9, 100],
      ['hostFileRead', 7, 250],
      ['hostSocketWrite', 4, 100],
    ]);
    expect(metrics.snapshot()).toEqual({
      role: 'host',
      traceId: 'trace-123',
      totalMs: 37,
      transferredBytes: 350,
      chunks: 2,
      firstChunkMs: 25,
      maxChunkIntervalMs: 12,
      stages: {
        hostFileRead: { count: 2, totalMs: 16, maxMs: 9, bytes: 350 },
        hostSocketWrite: { count: 1, totalMs: 4, maxMs: 4, bytes: 100 },
      },
    });

    const line = formatTransferMetrics(metrics.snapshot());
    expect(line).toContain('host[trace-123]');
    expect(line).toContain('bytes=350 chunks=2');
    expect(line).toContain('firstChunk=25.0ms');
    expect(line).toContain('maxChunkInterval=12.0ms');
    expect(line).toContain('hostFileRead=16.0ms/2');
    expect(line).toContain('hostSocketWrite=4.0ms/1');
  });

  it('ignores metric callback failures and keeps measuring', () => {
    const metrics = new TransferMetrics('guest', {
      onStage: () => {
        throw new Error('listener failed');
      },
    });
    expect(() => metrics.record('guestSinkWrite', 2, 10)).not.toThrow();
    expect(() => metrics.markChunk(10)).not.toThrow();
    expect(metrics.snapshot().transferredBytes).toBe(10);
  });

  it('keeps overlapping stage durations independent and truncates trace ids in logs', () => {
    let now = 0;
    const traceId = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const metrics = new TransferMetrics('host', { clock: () => now, traceId });
    now = 5;
    metrics.record('hostFileRead', 5, 100);
    metrics.record('hostSocketWrite', 3, 100);
    now = 12;
    metrics.record('hostSocketWrite', 4, 100);

    const report = metrics.snapshot();
    expect(report.stages.hostFileRead).toMatchObject({ count: 1, totalMs: 5, bytes: 100 });
    expect(report.stages.hostSocketWrite).toMatchObject({ count: 2, totalMs: 7, bytes: 200 });

    const line = formatTransferMetrics(report);
    expect(line).toContain(`host[${traceId.slice(0, 12)}]`);
    expect(line).not.toContain(traceId);
  });
});

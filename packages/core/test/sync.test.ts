import { describe, expect, it, vi } from 'vitest';
import { positionAtHostTime, planDriftCorrection, SyncController, SYNC } from '../src/sync';
import type { PlaybackState } from '../src/protocol';

const state: PlaybackState = {
  trackId: 't1',
  positionMs: 10_000,
  rate: 1,
  epochMs: 1_000_000,
  playing: true,
};

describe('positionAtHostTime', () => {
  it('extrapolates a playing track', () => {
    expect(positionAtHostTime(state, 1_004_500)).toBe(14_500);
  });

  it('does not move a paused track', () => {
    expect(positionAtHostTime({ ...state, playing: false }, 2_000_000)).toBe(10_000);
  });

  it('never extrapolates backwards when the clock estimate is stale', () => {
    expect(positionAtHostTime(state, 999_000)).toBe(10_000);
  });
});

describe('planDriftCorrection', () => {
  const base = { durationMs: 180_000, playing: true };

  it('does nothing inside the deadband', () => {
    const action = planDriftCorrection({ ...base, targetPositionMs: 10_000, actualPositionMs: 9_970 });
    expect(action.kind).toBe('none');
  });

  it('applies a small speed-up between 40ms and 250ms', () => {
    const action = planDriftCorrection({ ...base, targetPositionMs: 10_120, actualPositionMs: 10_000 });
    expect(action.kind).toBe('rate');
    if (action.kind === 'rate') {
      expect(action.rate).toBeCloseTo(1.03, 5);
    }
  });

  it('applies a small slow-down when the guest is ahead', () => {
    const action = planDriftCorrection({ ...base, targetPositionMs: 10_000, actualPositionMs: 10_120 });
    expect(action.kind).toBe('rate');
    if (action.kind === 'rate') {
      expect(action.rate).toBeCloseTo(0.97, 5);
    }
  });

  it('hard seeks above the threshold', () => {
    const action = planDriftCorrection({ ...base, targetPositionMs: 10_400, actualPositionMs: 10_000 });
    expect(action).toMatchObject({ kind: 'seek', reason: 'drift' });
  });

  it('forces a seek when asked, even inside the deadband', () => {
    const action = planDriftCorrection({
      ...base,
      targetPositionMs: 10_005,
      actualPositionMs: 10_000,
      forceSeek: true,
    });
    expect(action).toMatchObject({ kind: 'seek', reason: 'resync' });
  });

  it('never seeks in the final two seconds', () => {
    const action = planDriftCorrection({
      ...base,
      durationMs: 10_000,
      targetPositionMs: 9_500,
      actualPositionMs: 9_000,
    });
    expect(action.kind).toBe('none');
  });

  it('does not correct a paused player', () => {
    const action = planDriftCorrection({
      ...base,
      playing: false,
      targetPositionMs: 10_000,
      actualPositionMs: 0,
    });
    expect(action.kind).toBe('none');
  });
});

describe('SyncController', () => {
  it('seeks on forceResync and reports the reason', () => {
    const onSeek = vi.fn();
    const onRate = vi.fn();
    const controller = new SyncController({
      durationMs: 180_000,
      onSeek,
      onRate,
      now: () => 1_004_000,
    });
    controller.setClock(0, 20);
    controller.setHostState(state);
    controller.forceResync('foreground', 5_000, 1_004_000);
    expect(onSeek).toHaveBeenCalledWith(14_000);
    expect(controller.getSnapshot().lastResyncReason).toBe('foreground');
    expect(controller.getStatus()).toBe('resyncing');
  });

  it('uses a temporary rate for a medium drift and restores it on timeout', () => {
    vi.useFakeTimers();
    try {
      let now = 1_004_000;
      const onSeek = vi.fn();
      const onRate = vi.fn();
      const controller = new SyncController({
        durationMs: 180_000,
        onSeek,
        onRate,
        now: () => now,
      });
      controller.setClock(0, 20);
      controller.setHostState(state);
      controller.tick(13_880, now);
      expect(onSeek).not.toHaveBeenCalled();
      expect(onRate).toHaveBeenLastCalledWith(1.03);

      now += SYNC.rateCorrectionTimeoutMs + 1;
      controller.tick(20_000, now);
      expect(onRate).toHaveBeenLastCalledWith(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hard seeks when drift is above 250ms', () => {
    const onSeek = vi.fn();
    const controller = new SyncController({
      durationMs: 180_000,
      onSeek,
      onRate: vi.fn(),
      now: () => 1_010_000,
    });
    controller.setClock(0, 20);
    controller.setHostState(state);
    controller.tick(10_000, 1_010_000);
    expect(onSeek).toHaveBeenCalledWith(20_000);
  });

  it('stays unsynced until an offset is known', () => {
    const controller = new SyncController({
      durationMs: 180_000,
      onSeek: vi.fn(),
      onRate: vi.fn(),
    });
    controller.setHostState(state);
    controller.tick(0);
    expect(controller.getStatus()).toBe('unsynced');
  });
});

describe('SyncController anchor refresh', () => {
  it('slides the host anchor without cancelling a correction or forcing a seek', () => {
    let now = 1_000_000;
    const onSeek = vi.fn();
    const onRate = vi.fn();
    const controller = new SyncController({
      durationMs: 180_000,
      onSeek,
      onRate,
      now: () => now,
    });
    controller.setClock(0, 10);
    controller.setHostState({ ...state, epochMs: now, positionMs: 10_000 });
    controller.tick(10_000, now);
    expect(controller.getStatus()).toBe('locked');

    now += 1_000;
    controller.setAnchor({ ...state, epochMs: now, positionMs: 11_000 });
    expect(controller.getStatus()).toBe('locked');

    now += 100;
    controller.tick(11_100, now);
    expect(onSeek).not.toHaveBeenCalled();
    expect(controller.getStatus()).toBe('locked');
    expect(controller.getSnapshot().driftMs).toBe(0);
  });
});

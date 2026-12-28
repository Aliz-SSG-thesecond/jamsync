import { describe, expect, it } from 'vitest';

import {
  runImportBatch,
  type ImportOne,
  type ImportProgressSnapshot,
  type ImportSource,
} from '../src/lib/importQueue';

const items = (count: number): ImportSource[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`,
    uri: `file:///picked/${index}.mp3`,
    name: `${index}.mp3`,
  }));

describe('runImportBatch', () => {
  it('never exceeds the configured concurrency ceiling', async () => {
    let active = 0;
    let peak = 0;
    const importOne: ImportOne<number> = async (item, context) => {
      active += 1;
      peak = Math.max(peak, active);
      context.onPhase('hashing', 0.5);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { track: Number(item.id.split('-')[1]), duplicate: false };
    };
    const result = await runImportBatch(items(12), importOne, { concurrency: 3 });
    expect(peak).toBe(3);
    expect(result.imported).toHaveLength(12);
    expect(result.failures).toEqual([]);
    expect(result.cancelled).toBe(false);
  });

  it('counts duplicates, isolates failures and reports a final snapshot', async () => {
    const snapshots: ImportProgressSnapshot[] = [];
    const importOne: ImportOne<string> = async (item) => {
      if (item.id === 'item-2') throw new Error('unsupported codec');
      return { track: item.name, duplicate: item.id === 'item-1' || item.id === 'item-3' };
    };
    const result = await runImportBatch(items(4), importOne, {
      concurrency: 2,
      onProgress: (snapshot) => snapshots.push(snapshot),
    });
    expect(result.imported).toEqual(['0.mp3']);
    expect(result.duplicates.sort()).toEqual(['1.mp3', '3.mp3']);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.item.id).toBe('item-2');
    expect(result.failures[0]?.message).toBe('unsupported codec');
    expect(result.cancelled).toBe(false);
    const last = snapshots[snapshots.length - 1]!;
    expect(last).toMatchObject({ total: 4, finished: 4, imported: 1, duplicates: 2, failed: 1 });
    expect(last.active).toEqual([]);
  });

  it('supports retrying exactly the failed items', async () => {
    const source = items(5);
    let failOnce = true;
    const importOne: ImportOne<string> = async (item) => {
      if (failOnce && item.id === 'item-1') throw new Error('transient');
      return { track: item.name, duplicate: false };
    };
    const first = await runImportBatch(source, importOne, { concurrency: 3 });
    expect(first.failures.map((failure) => failure.item.id)).toEqual(['item-1']);
    failOnce = false;
    const retry = await runImportBatch(
      first.failures.map((failure) => failure.item),
      importOne,
      { concurrency: 3 },
    );
    expect(retry.failures).toEqual([]);
    expect(retry.imported).toEqual(['1.mp3']);
  });

  it('stops unstarted items and marks the batch cancelled on abort', async () => {
    const started: string[] = [];
    const controller = new AbortController();
    const importOne: ImportOne<string> = async (item, context) => {
      started.push(item.id);
      if (item.id === 'item-1') {
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.abort();
        context.onPhase('copying', 0.5);
        const error = new Error('cancelled');
        error.name = 'AbortError';
        throw error;
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 30);
        context.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          const error = new Error('cancelled');
          error.name = 'AbortError';
          reject(error);
        });
      });
      return { track: item.name, duplicate: false };
    };
    const result = await runImportBatch(items(10), importOne, {
      concurrency: 2,
      signal: controller.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(started.length).toBeLessThan(10);
    expect(started.every((id, index, list) => list.indexOf(id) === index)).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it('updates phase progress per active item', async () => {
    const phases: string[] = [];
    const importOne: ImportOne<string> = async (_item, context) => {
      context.onPhase('hashing', 1);
      context.onPhase('copying', 0.25);
      context.onPhase('saving', 1);
      return { track: 'ok', duplicate: false };
    };
    await runImportBatch(items(1), importOne, {
      onProgress: (snapshot) => {
        phases.push(...snapshot.active.map((item) => `${item.phase}:${item.ratio}`));
      },
    });
    expect(phases).toContain('hashing:0');
    expect(phases).toContain('copying:0.25');
    expect(phases).toContain('saving:1');
  });
});

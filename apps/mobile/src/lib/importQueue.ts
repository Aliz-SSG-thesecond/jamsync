/**
 * Bounded-concurrency import orchestration. Pure: the actual import function
 * is injected, so cancellation, retries, duplicate accounting and the
 * concurrency ceiling can be unit tested without native modules.
 */

export type ImportPhase = 'hashing' | 'copying' | 'saving';

export interface ImportSource {
  id: string;
  uri: string;
  name: string;
}

export interface ImportItemUpdate {
  id: string;
  name: string;
  phase: ImportPhase;
  ratio: number;
}

export interface ImportProgressSnapshot {
  total: number;
  finished: number;
  imported: number;
  duplicates: number;
  failed: number;
  active: ImportItemUpdate[];
}

export interface ImportFailure {
  item: ImportSource;
  message: string;
  error?: unknown;
}

export interface ImportBatchResult<T> {
  imported: T[];
  duplicates: T[];
  failures: ImportFailure[];
  cancelled: boolean;
}

export interface ImportOneContext {
  signal?: AbortSignal;
  onPhase: (phase: ImportPhase, ratio?: number) => void;
}

export type ImportOne<T> = (
  item: ImportSource,
  context: ImportOneContext,
) => Promise<{ track: T; duplicate: boolean }>;

export interface RunImportOptions {
  /** Bounded workers; defaults to 3 and is never unbounded. */
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (snapshot: ImportProgressSnapshot) => void;
}

export const DEFAULT_IMPORT_CONCURRENCY = 3;

function isAbortLike(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/**
 * Runs `importOne` over the sources with at most `concurrency` workers.
 * One failed file never stops the rest; aborted/cancelled work is reported
 * separately and unstarted items are dropped. Calling the runner again with
 * `result.failures.map((failure) => failure.item)` implements retry.
 */
export async function runImportBatch<T>(
  items: readonly ImportSource[],
  importOne: ImportOne<T>,
  options: RunImportOptions = {},
): Promise<ImportBatchResult<T>> {
  const concurrency = Math.max(
    1,
    Math.floor(options.concurrency ?? DEFAULT_IMPORT_CONCURRENCY),
  );
  const { signal, onProgress } = options;
  const imported: T[] = [];
  const duplicates: T[] = [];
  const failures: ImportFailure[] = [];
  const active = new Map<string, ImportItemUpdate>();
  let nextIndex = 0;
  let finished = 0;
  let cancelled = false;
  let lastEmit = 0;

  const snapshot = (): ImportProgressSnapshot => ({
    total: items.length,
    finished,
    imported: imported.length,
    duplicates: duplicates.length,
    failed: failures.length,
    active: [...active.values()],
  });

  const emit = (force: boolean) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < 100) return;
    lastEmit = now;
    try {
      onProgress(snapshot());
    } catch {
      // UI/progress callbacks must not abort the import batch.
    }
  };

  emit(true);

  const worker = async () => {
    while (true) {
      if (signal?.aborted) {
        cancelled = true;
        return;
      }
      const item = items[nextIndex];
      if (!item) return;
      nextIndex += 1;
      active.set(item.id, {
        id: item.id,
        name: item.name,
        phase: 'hashing',
        ratio: 0,
      });
      emit(true);
      try {
        const result = await importOne(item, {
          ...(signal ? { signal } : {}),
          onPhase: (phase, ratio = 0) => {
            if (signal?.aborted) return;
            const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
            const previous = active.get(item.id);
            active.set(item.id, {
              id: item.id,
              name: item.name,
              phase,
              ratio: clamped,
            });
            emit(previous?.phase !== phase);
          },
        });
        if (result.duplicate) duplicates.push(result.track);
        else imported.push(result.track);
      } catch (error) {
        if (signal?.aborted || isAbortLike(error)) {
          cancelled = true;
        } else {
          failures.push({ item, message: errorMessage(error), error });
        }
      } finally {
        active.delete(item.id);
        finished += 1;
        emit(true);
      }
      if (signal?.aborted) {
        cancelled = true;
        return;
      }
    }
  };

  const workerCount = Math.min(concurrency, items.length);
  const workers: Promise<void>[] = [];
  for (let index = 0; index < workerCount; index += 1) {
    workers.push(worker());
  }
  // `workerCount` is bounded by the configured concurrency (default 3).
  await Promise.allSettled(workers);
  if (signal?.aborted) cancelled = true;
  emit(true);
  return { imported, duplicates, failures, cancelled };
}

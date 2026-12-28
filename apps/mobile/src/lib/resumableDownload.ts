import type { TransferMetrics } from './transferMetrics';

/**
 * Pure resumable byte-range downloader.
 *
 * The transport and storage are injected so the same algorithm that runs on
 * the phones (expo/fetch + expo-file-system FileHandle) can be tested and
 * benchmarked against real HTTP range servers on Node. Partial bytes are
 * appended to the sink and never deleted on network failure or cancellation:
 * the next attempt sends `Range: bytes=<size>-`. Only an incompatible file
 * (HTTP 200 after a partial download, a 416 restart, or too many bytes) resets
 * the sink.
 */

export class DownloadAbortError extends Error {
  constructor() {
    super('Download was cancelled');
    this.name = 'AbortError';
  }
}

export class DownloadHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number, url: string) {
    super(`Download failed with HTTP ${status} (${url})`);
    this.name = 'DownloadHttpError';
    this.status = status;
    this.retryable =
      status === 408 || status === 416 || status === 425 || status === 429 || status >= 500;
  }
}

export class DownloadCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DownloadCorruptError';
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof DownloadAbortError ||
    (typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError')
  );
}

export interface DownloadStreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | ArrayBuffer }>;
  cancel?: () => Promise<void> | void;
  releaseLock?: () => void;
}

export interface DownloadResponseLike {
  status: number;
  headers: {
    get(name: string): string | null;
  };
  body: {
    getReader(): DownloadStreamReader;
    cancel?: (reason?: unknown) => Promise<void> | void;
  } | null;
}

export interface DownloadFetchInit {
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export type DownloadFetch = (
  url: string,
  init: DownloadFetchInit,
) => Promise<DownloadResponseLike>;

export interface DownloadSink {
  /** Bytes already persisted in the partial file. */
  size(): Promise<number>;
  /** Append bytes at the end of the partial file. */
  append(chunk: Uint8Array): Promise<void>;
  /** Discard all bytes (used when a server ignores/restarts a Range). */
  truncate(): Promise<void>;
  /** Flush and close the partial file. Calls must be idempotent. */
  close(): Promise<void>;
}

export interface ResumableProgress {
  bytesWritten: number;
  totalBytes: number;
  ratio: number;
  resumedFrom: number;
}

export interface ContentRange {
  start: number;
  end: number;
  total: number | null;
}

export function parseContentRange(value: string | null): ContentRange | null {
  if (!value) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== null && (!Number.isSafeInteger(total) || total <= end)) return null;
  return { start, end, total };
}

export function parseUnsatisfiedRangeTotal(value: string | null): number | null {
  if (!value) return null;
  const match = /^bytes\s+\*\/(\d+)$/i.exec(value.trim());
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) ? total : null;
}

function validateContentLength(
  response: DownloadResponseLike,
  expectedLength: number,
): void {
  const raw = response.headers.get('content-length');
  if (raw === null) return;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new DownloadCorruptError(`Host returned an invalid Content-Length header: ${raw}`);
  }
  const declared = Number(trimmed);
  if (!Number.isSafeInteger(declared) || declared !== expectedLength) {
    throw new DownloadCorruptError(
      `Host Content-Length ${raw} did not match expected ${expectedLength} bytes`,
    );
  }
}

function toBytes(value: Uint8Array | ArrayBuffer): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

async function discardResponseBody(response: DownloadResponseLike): Promise<void> {
  const body = response.body;
  if (!body) return;
  try {
    if (typeof body.cancel === 'function') {
      await body.cancel();
      return;
    }
    const reader = body.getReader();
    try {
      await reader.cancel?.();
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // The stream may already be released.
      }
    }
  } catch {
    // The body is already closed, aborted, or locked by a finished read.
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DownloadAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DownloadAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ResumableDownloadOptions {
  url: string;
  expectedBytes: number;
  openSink: () => Promise<DownloadSink>;
  fetchImpl: DownloadFetch;
  signal?: AbortSignal;
  onProgress?: (progress: ResumableProgress) => void;
  maxAttempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { attempt: number; error: unknown }) => void;
  /** Optional guest-side stage metrics for body receive waits and chunks. */
  metrics?: TransferMetrics;
}

export interface ResumableDownloadResult {
  bytesWritten: number;
  resumedFrom: number;
  attempts: number;
}

/**
 * Download `url` into the sink, resuming a persisted partial file when one
 * exists. Resolves once the expected byte count has been reached; integrity
 * (hash) verification is the caller's responsibility.
 */
export async function downloadWithResume(
  options: ResumableDownloadOptions,
): Promise<ResumableDownloadResult> {
  const {
    url,
    expectedBytes,
    openSink,
    fetchImpl,
    signal,
    onProgress,
    maxAttempts = 3,
    retryDelayMs = 350,
    sleep = defaultSleep,
    onRetry,
    metrics,
  } = options;
  const attemptsAllowed = Math.max(1, Math.floor(maxAttempts));
  let resumedFrom = 0;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= attemptsAllowed; attempt += 1) {
    if (signal?.aborted) throw new DownloadAbortError();
    const sink = await openSink();
    let sinkClosed = false;
    try {
      let start = await sink.size();
      if (attempt === 1) resumedFrom = start;
      if (expectedBytes > 0 && start > expectedBytes) {
        await sink.truncate();
        start = 0;
      }
      if (expectedBytes > 0 && start === expectedBytes) {
        onProgress?.({
          bytesWritten: start,
          totalBytes: expectedBytes,
          ratio: 1,
          resumedFrom,
        });
        return { bytesWritten: start, resumedFrom, attempts: attempt };
      }

      const headers: Record<string, string> = {};
      if (start > 0) headers.Range = `bytes=${start}-`;

      let response: DownloadResponseLike;
      try {
        response = await fetchImpl(url, { headers, ...(signal ? { signal } : {}) });
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw new DownloadAbortError();
        throw error;
      }

      let bodySettled = false;
      try {
        if (response.status === 200) {
          // Server ignored Range (or this was a fresh request): overwrite.
          if (start > 0) {
            await sink.truncate();
            start = 0;
          }
        } else if (response.status === 206) {
          const range = parseContentRange(response.headers.get('content-range'));
          if (!range) {
            throw new DownloadCorruptError(
              'Host returned HTTP 206 without a valid Content-Range header',
            );
          }
          if (range.start !== start) {
            if (range.start === 0) {
              await sink.truncate();
              start = 0;
            } else {
              throw new DownloadCorruptError(
                `Host resumed at byte ${range.start}, expected ${start}`,
              );
            }
          }
          if (expectedBytes > 0) {
            if (range.total !== null && range.total !== expectedBytes) {
              throw new DownloadCorruptError(
                `Host Content-Range total ${range.total} did not match expected ${expectedBytes} bytes`,
              );
            }
            if (range.end !== expectedBytes - 1) {
              throw new DownloadCorruptError(
                `Host returned byte range ending at ${range.end}, expected ${expectedBytes - 1}`,
              );
            }
          }
        } else if (response.status === 416) {
          const total = parseUnsatisfiedRangeTotal(response.headers.get('content-range'));
          if (
            expectedBytes > 0 &&
            start === expectedBytes &&
            (total === null || total === expectedBytes)
          ) {
            onProgress?.({
              bytesWritten: start,
              totalBytes: expectedBytes,
              ratio: 1,
              resumedFrom,
            });
            return { bytesWritten: start, resumedFrom, attempts: attempt };
          }
          // The partial file no longer fits the served representation. Reset
          // and retry from byte zero rather than appending garbage.
          await sink.truncate();
          throw new DownloadHttpError(416, url);
        } else {
          throw new DownloadHttpError(response.status, url);
        }

        if (expectedBytes > 0) {
          validateContentLength(response, expectedBytes - start);
        }

        const body = response.body;
        if (!body) {
          bodySettled = true;
          if (expectedBytes === 0 || start === expectedBytes) {
            return { bytesWritten: start, resumedFrom, attempts: attempt };
          }
          throw new DownloadCorruptError('Host returned an empty download body');
        }

        const reader = body.getReader();
        let received = start;
        let streamFinished = false;
        let readerCancelled = false;
        try {
          while (true) {
            if (signal?.aborted) throw new DownloadAbortError();
            const readStarted = metrics?.now();
            let chunkResult: { done: boolean; value?: Uint8Array | ArrayBuffer };
            try {
              chunkResult = await reader.read();
            } catch (error) {
              if (signal?.aborted || isAbortError(error)) throw new DownloadAbortError();
              throw error;
            }
            if (chunkResult.done) {
              streamFinished = true;
              break;
            }
            if (!chunkResult.value) continue;
            const chunk = toBytes(chunkResult.value);
            if (chunk.byteLength === 0) continue;
            if (metrics && readStarted !== undefined) {
              metrics.record('guestReceive', metrics.now() - readStarted, chunk.byteLength);
              metrics.markChunk(chunk.byteLength);
            }
            if (expectedBytes > 0 && received + chunk.byteLength > expectedBytes) {
              throw new DownloadCorruptError(
                `Host sent more bytes than expected (${received + chunk.byteLength} > ${expectedBytes})`,
              );
            }
            await sink.append(chunk);
            received += chunk.byteLength;
            onProgress?.({
              bytesWritten: received,
              totalBytes: expectedBytes > 0 ? expectedBytes : received,
              ratio: expectedBytes > 0 ? Math.min(1, received / expectedBytes) : 0,
              resumedFrom,
            });
          }
        } finally {
          // Cancel an unread body/reader before releasing the lock so native
          // sockets are not left open after cancellation or a corrupt body.
          if (!streamFinished) {
            try {
              if (typeof reader.cancel === 'function') {
                await reader.cancel();
                readerCancelled = true;
              }
            } catch {
              // Cancellation is best-effort; the body will be discarded below.
            }
          }
          try {
            reader.releaseLock?.();
          } catch {
            // Some streams release themselves when done.
          }
          bodySettled = streamFinished || readerCancelled;
        }

        if (expectedBytes > 0 && received < expectedBytes) {
          throw new Error(`Download ended early (${received} of ${expectedBytes} bytes)`);
        }
        await sink.close();
        sinkClosed = true;
        return { bytesWritten: received, resumedFrom, attempts: attempt };
      } finally {
        if (!bodySettled) await discardResponseBody(response);
      }
    } catch (error) {
      if (signal?.aborted || error instanceof DownloadAbortError || isAbortError(error)) {
        throw new DownloadAbortError();
      }
      lastError = error;
      const retryable =
        error instanceof DownloadHttpError
          ? error.retryable
          : error instanceof DownloadCorruptError
            ? false
            : true;
      if (!retryable || attempt >= attemptsAllowed) throw error;
      onRetry?.({ attempt, error });
      // Release the partial-file handle before backing off so another task
      // (for example a queue transition) can inspect or resume it immediately.
      if (!sinkClosed) {
        sinkClosed = true;
        try {
          await sink.close();
        } catch {
          // Preserve the download error that triggered the retry.
        }
      }
      await sleep(retryDelayMs * 2 ** (attempt - 1), signal);
    } finally {
      if (!sinkClosed) {
        sinkClosed = true;
        try {
          await sink.close();
        } catch {
          // Keep the original result/failure; partial progress may be lost.
        }
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Download failed');
}

/// <reference types="node" />
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DownloadAbortError,
  DownloadCorruptError,
  DownloadHttpError,
  downloadWithResume,
  parseContentRange,
  parseUnsatisfiedRangeTotal,
  type DownloadSink,
} from '../src/lib/resumableDownload';

const bytes = (text: string) => new TextEncoder().encode(text);

class MemorySink implements DownloadSink {
  data = new Uint8Array(0);
  closed = false;

  async size(): Promise<number> {
    return this.data.byteLength;
  }

  async append(chunk: Uint8Array): Promise<void> {
    const next = new Uint8Array(this.data.byteLength + chunk.byteLength);
    next.set(this.data);
    next.set(chunk, this.data.byteLength);
    this.data = next;
  }

  async truncate(): Promise<void> {
    this.data = new Uint8Array(0);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

const servers: http.Server[] = [];

async function start(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('range parsing', () => {
  it('parses valid content ranges and rejects nonsense', () => {
    expect(parseContentRange('bytes 10-19/100')).toEqual({ start: 10, end: 19, total: 100 });
    expect(parseContentRange('bytes 0-0/*')).toEqual({ start: 0, end: 0, total: null });
    expect(parseContentRange('bytes 20-10/100')).toBeNull();
    expect(parseContentRange('bytes 0-100/100')).toBeNull();
    expect(parseContentRange('items 0-1/2')).toBeNull();
    expect(parseUnsatisfiedRangeTotal('bytes */42')).toBe(42);
    expect(parseUnsatisfiedRangeTotal('bytes nope')).toBeNull();
  });
});

describe('downloadWithResume', () => {
  it('downloads a fresh file through fetch', async () => {
    const payload = bytes('hello resumable world');
    const base = await start((request, response) => {
      expect(request.headers.range).toBeUndefined();
      response.writeHead(200, { 'Content-Length': String(payload.byteLength) });
      response.end(payload);
    });
    const sink = new MemorySink();
    const result = await downloadWithResume({
      url: `${base}/track`,
      expectedBytes: payload.byteLength,
      openSink: async () => sink,
      fetchImpl: fetch,
    });
    expect(result).toEqual({ bytesWritten: payload.byteLength, resumedFrom: 0, attempts: 1 });
    expect(new TextDecoder().decode(sink.data)).toBe('hello resumable world');
    expect(sink.closed).toBe(true);
  });

  it('resumes an existing partial file with a Range request', async () => {
    const payload = bytes('0123456789abcdef');
    const requestedRanges: (string | undefined)[] = [];
    const base = await start((request, response) => {
      requestedRanges.push(request.headers.range);
      const match = /^bytes=(\d+)-$/.exec(request.headers.range ?? '');
      if (match) {
        const start = Number(match[1]);
        response.writeHead(206, {
          'Content-Range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
          'Content-Length': String(payload.byteLength - start),
        });
        response.end(payload.subarray(start));
      } else {
        response.writeHead(200, { 'Content-Length': String(payload.byteLength) });
        response.end(payload);
      }
    });
    const sink = new MemorySink();
    sink.data = payload.slice(0, 6);
    const result = await downloadWithResume({
      url: `${base}/track`,
      expectedBytes: payload.byteLength,
      openSink: async () => sink,
      fetchImpl: fetch,
    });
    expect(requestedRanges).toEqual(['bytes=6-']);
    expect(result.resumedFrom).toBe(6);
    expect(result.bytesWritten).toBe(payload.byteLength);
    expect(new TextDecoder().decode(sink.data)).toBe('0123456789abcdef');
  });

  it('retries a cut-off stream and resumes from the bytes already persisted', async () => {
    const payload = bytes('abcdefghijklmnopqrstuvwxyz');
    const ranges: (string | undefined)[] = [];
    let requests = 0;
    const base = await start((request, response) => {
      requests += 1;
      ranges.push(request.headers.range);
      if (requests === 1) {
        response.writeHead(200, { 'Content-Length': String(payload.byteLength) });
        response.write(payload.subarray(0, 9));
        setTimeout(() => request.socket.destroy(), 15);
        return;
      }
      const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? '')?.[1] ?? 0);
      response.writeHead(start > 0 ? 206 : 200, {
        ...(start > 0
          ? { 'Content-Range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}` }
          : {}),
        'Content-Length': String(payload.byteLength - start),
      });
      response.end(payload.subarray(start));
    });
    const sink = new MemorySink();
    const retries: number[] = [];
    const result = await downloadWithResume({
      url: `${base}/flaky`,
      expectedBytes: payload.byteLength,
      openSink: async () => sink,
      fetchImpl: fetch,
      retryDelayMs: 5,
      onRetry: ({ attempt }) => retries.push(attempt),
    });
    expect(retries).toEqual([1]);
    expect(result.attempts).toBe(2);
    expect(ranges.length).toBe(2);
    expect(ranges[1]).toMatch(/^bytes=\d+-$/);
    expect(result.bytesWritten).toBe(payload.byteLength);
    expect(new TextDecoder().decode(sink.data)).toBe('abcdefghijklmnopqrstuvwxyz');
  });

  it('overwrites instead of appending when the host ignores Range with HTTP 200', async () => {
    const payload = bytes('fresh-full-body');
    const ranges: (string | undefined)[] = [];
    const base = await start((request, response) => {
      ranges.push(request.headers.range);
      response.writeHead(200, { 'Content-Length': String(payload.byteLength) });
      response.end(payload);
    });
    const sink = new MemorySink();
    sink.data = bytes('stale');
    const result = await downloadWithResume({
      url: `${base}/track`,
      expectedBytes: payload.byteLength,
      openSink: async () => sink,
      fetchImpl: fetch,
    });
    expect(ranges).toEqual(['bytes=5-']);
    expect(result.resumedFrom).toBe(5);
    expect(new TextDecoder().decode(sink.data)).toBe('fresh-full-body');
  });

  it('restarts from zero after an incompatible 416 partial', async () => {
    const payload = bytes('new-eight');
    const ranges: (string | undefined)[] = [];
    let requests = 0;
    const base = await start((request, response) => {
      requests += 1;
      ranges.push(request.headers.range);
      if (requests === 1) {
        response.writeHead(416, { 'Content-Range': 'bytes */3' });
        response.end();
        return;
      }
      response.writeHead(200, { 'Content-Length': String(payload.byteLength) });
      response.end(payload);
    });
    const sink = new MemorySink();
    sink.data = bytes('stale');
    const result = await downloadWithResume({
      url: `${base}/track`,
      expectedBytes: payload.byteLength,
      openSink: async () => sink,
      fetchImpl: fetch,
      retryDelayMs: 5,
    });
    expect(ranges).toEqual(['bytes=5-', undefined]);
    expect(result.attempts).toBe(2);
    expect(new TextDecoder().decode(sink.data)).toBe('new-eight');
  });

  it('keeps partial bytes and stops retrying when aborted', async () => {
    const payload = bytes('abcdefghijklmnopqrstuvwxyz');
    const base = await start((request, response) => {
      response.writeHead(200, { 'Content-Length': String(payload.byteLength) });
      response.write(payload.subarray(0, 6));
      const timer = setInterval(() => {
        if (response.writableEnded || request.destroyed) {
          clearInterval(timer);
          return;
        }
        response.write(payload.subarray(6, 8));
        if (!response.writableEnded) response.end(payload.subarray(8));
        clearInterval(timer);
      }, 500);
      request.on('close', () => clearInterval(timer));
    });
    const controller = new AbortController();
    const sink = new MemorySink();
    const pending = downloadWithResume({
      url: `${base}/slow`,
      expectedBytes: payload.byteLength,
      openSink: async () => sink,
      fetchImpl: fetch,
      signal: controller.signal,
      maxAttempts: 3,
      onProgress: (progress) => {
        if (progress.bytesWritten >= 1) controller.abort();
      },
    });
    await expect(pending).rejects.toBeInstanceOf(DownloadAbortError);
    expect(sink.closed).toBe(true);
    expect(sink.data.byteLength).toBeGreaterThan(0);
    expect(sink.data.byteLength).toBeLessThan(payload.byteLength);
    expect(new TextDecoder().decode(sink.data)).toBe(
      new TextDecoder().decode(payload.subarray(0, sink.data.byteLength)),
    );
  });

  it('does not retry an HTTP 404', async () => {
    let requests = 0;
    const base = await start((_request, response) => {
      requests += 1;
      response.writeHead(404);
      response.end('missing');
    });
    await expect(
      downloadWithResume({
        url: `${base}/missing`,
        expectedBytes: 10,
        openSink: async () => new MemorySink(),
        fetchImpl: fetch,
        retryDelayMs: 5,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(requests).toBe(1);
  });

  it('rejects an oversized body as corrupt without retrying', async () => {
    let requests = 0;
    const base = await start((_request, response) => {
      requests += 1;
      const payload = bytes('much-too-long-body');
      response.writeHead(200, { 'Content-Length': String(payload.byteLength) });
      response.end(payload);
    });
    await expect(
      downloadWithResume({
        url: `${base}/track`,
        expectedBytes: 4,
        openSink: async () => new MemorySink(),
        fetchImpl: fetch,
        retryDelayMs: 5,
      }),
    ).rejects.toBeInstanceOf(DownloadCorruptError);
    expect(requests).toBe(1);
  });

  it('cancels the response body on an HTTP error before returning', async () => {
    let cancelled = 0;
    await expect(
      downloadWithResume({
        url: 'http://host/missing',
        expectedBytes: 10,
        openSink: async () => new MemorySink(),
        maxAttempts: 1,
        retryDelayMs: 1,
        fetchImpl: async () => ({
          status: 404,
          headers: { get: () => null },
          body: {
            getReader: () => {
              throw new Error('an error response body must not be read');
            },
            cancel: async () => {
              cancelled += 1;
            },
          },
        }),
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(cancelled).toBe(1);
  });

  it('cancels the reader and releases its lock when aborted mid-stream', async () => {
    let cancelled = 0;
    let released = 0;
    let reads = 0;
    const controller = new AbortController();
    const sink = new MemorySink();
    const pending = downloadWithResume({
      url: 'http://host/stream',
      expectedBytes: 10,
      openSink: async () => sink,
      signal: controller.signal,
      maxAttempts: 1,
      retryDelayMs: 1,
      fetchImpl: async () => ({
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              reads += 1;
              return { done: false as const, value: new Uint8Array([1, 2, 3]) };
            },
            cancel: async () => {
              cancelled += 1;
            },
            releaseLock: () => {
              released += 1;
            },
          }),
        },
      }),
      onProgress: () => controller.abort(),
    });
    await expect(pending).rejects.toBeInstanceOf(DownloadAbortError);
    expect(reads).toBe(1);
    expect(cancelled).toBe(1);
    expect(released).toBe(1);
    expect(sink.closed).toBe(true);
    expect(sink.data.byteLength).toBe(3);
  });

  it('rejects a response whose Content-Length disagrees with the expected bytes', async () => {
    let reads = 0;
    let cancelled = 0;
    await expect(
      downloadWithResume({
        url: 'http://host/bad-length',
        expectedBytes: 10,
        openSink: async () => new MemorySink(),
        maxAttempts: 1,
        fetchImpl: async () => ({
          status: 200,
          headers: {
            get: (name: string) => (name.toLowerCase() === 'content-length' ? '4' : null),
          },
          body: {
            getReader: () => {
              reads += 1;
              return {
                read: async () => ({ done: true as const }),
                releaseLock: () => undefined,
              };
            },
            cancel: async () => {
              cancelled += 1;
            },
          },
        }),
      }),
    ).rejects.toBeInstanceOf(DownloadCorruptError);
    expect(reads).toBe(0);
    expect(cancelled).toBe(1);
  });

  it('rejects a resumed 206 whose Content-Range disagrees with the expected representation', async () => {
    const contentRanges = [
      { header: 'bytes 4-19/30', length: '16', chunks: ['x'.repeat(16)] },
      { header: 'bytes 4-15/20', length: '12', chunks: ['x'.repeat(12), 'y'.repeat(4)] },
    ];
    for (const contentRange of contentRanges) {
      let requests = 0;
      let reads = 0;
      const sink = new MemorySink();
      sink.data = bytes('abcd');
      await expect(
        downloadWithResume({
          url: 'http://host/bad-range',
          expectedBytes: 20,
          openSink: async () => sink,
          maxAttempts: 1,
          fetchImpl: async () => {
            requests += 1;
            let index = 0;
            return {
              status: 206,
              headers: {
                get: (name: string) => {
                  if (name.toLowerCase() === 'content-range') return contentRange.header;
                  if (name.toLowerCase() === 'content-length') return contentRange.length;
                  return null;
                },
              },
              body: {
                getReader: () => ({
                  read: async () => {
                    reads += 1;
                    const next = contentRange.chunks[index++];
                    return next === undefined
                      ? { done: true as const }
                      : { done: false as const, value: bytes(next) };
                  },
                  releaseLock: () => undefined,
                }),
                cancel: async () => undefined,
              },
            };
          },
        }),
      ).rejects.toBeInstanceOf(DownloadCorruptError);
      expect(requests).toBe(1);
      expect(reads).toBe(0);
      expect(new TextDecoder().decode(sink.data)).toBe('abcd');
    }
  });

  it('reports HTTP failures with a retryable flag', () => {
    expect(new DownloadHttpError(503, 'u').retryable).toBe(true);
    expect(new DownloadHttpError(429, 'u').retryable).toBe(true);
    expect(new DownloadHttpError(403, 'u').retryable).toBe(false);
  });
});

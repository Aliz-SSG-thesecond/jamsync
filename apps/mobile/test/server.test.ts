import { Buffer } from 'buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionSummary } from '@jamsync/core';

const net = vi.hoisted(() => ({
  connectionListener: null as ((socket: unknown) => void) | null,
}));

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

vi.mock('react-native-tcp-socket', () => {
  class MockServer {
    private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    on(event: string, listener: (...args: unknown[]) => void): this {
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(listener);
      return this;
    }

    once(event: string, listener: (...args: unknown[]) => void): this {
      const wrapped = (...args: unknown[]) => {
        this.removeListener(event, wrapped);
        listener(...args);
      };
      return this.on(event, wrapped);
    }

    removeListener(event: string, listener: (...args: unknown[]) => void): this {
      this.listeners.get(event)?.delete(listener);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
    }

    listen(_options: unknown, callback?: () => void): void {
      queueMicrotask(() => {
        this.emit('listening');
        callback?.();
      });
    }

    close(callback?: () => void): void {
      callback?.();
    }
  }

  return {
    default: {
      createServer: (_options: unknown, listener: (socket: unknown) => void) => {
        net.connectionListener = listener;
        return new MockServer();
      },
    },
  };
});

import { JamSyncServer, parseRequestHead } from '../src/lib/server/jamsyncServer';

type Listener = (...args: never[]) => void;

class TestEmitter {
  private readonly listeners = new Map<string, Set<Listener>>();

  on(event: string, listener: Listener): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  once(event: string, listener: Listener): this {
    const wrapped: Listener = (...args) => {
      this.removeListener(event, wrapped);
      listener(...args);
    };
    return this.on(event, wrapped);
  }

  removeListener(event: string, listener: Listener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      (listener as (...values: unknown[]) => void)(...args);
    }
  }
}

class FakeSocket extends TestEmitter {
  readonly written: Buffer[] = [];
  readonly ended: Buffer[] = [];
  destroyed = false;

  write(
    data: string | Buffer | Uint8Array,
    encodingOrCallback?: unknown,
    maybeCallback?: unknown,
  ): boolean {
    const callback =
      typeof encodingOrCallback === 'function' ? encodingOrCallback : maybeCallback;
    if (Buffer.isBuffer(data)) this.written.push(data);
    else if (typeof data === 'string') this.written.push(Buffer.from(data, 'utf8'));
    else this.written.push(Buffer.from(data));
    if (typeof callback === 'function') callback();
    return true;
  }

  end(data?: string | Buffer | Uint8Array): this {
    if (data !== undefined) {
      if (Buffer.isBuffer(data)) this.ended.push(data);
      else if (typeof data === 'string') this.ended.push(Buffer.from(data, 'utf8'));
      else this.ended.push(Buffer.from(data));
    }
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }

  responseText(): string {
    return Buffer.concat([...this.written, ...this.ended]).toString('utf8');
  }
}

const summary: SessionSummary = {
  v: 1,
  id: 'session-1',
  hostName: 'Host',
  port: 8765,
  track: null,
  startedAt: 1,
  guestCount: 0,
  token: 'secret',
};

const servers: JamSyncServer[] = [];

async function startServer(
  getManifest?: () => {
    v: 1;
    sessionId: string;
    tracks: {
      id: string;
      sha256: string;
      sizeBytes: number;
      mimeType: string;
      durationMs: number;
    }[];
  },
): Promise<FakeSocket> {
  const server = new JamSyncServer({
    port: 8765,
    getSummary: () => summary,
    getPlayback: () => ({ track: null, state: null, queue: [] }),
    getTrack: () => null,
    ...(getManifest ? { getManifest } : {}),
  });
  servers.push(server);
  await server.start();
  const listener = net.connectionListener;
  if (!listener) throw new Error('Expected the server to register a connection listener');
  const socket = new FakeSocket();
  listener(socket);
  return socket;
}

function feed(socket: FakeSocket, raw: string | Buffer): void {
  socket.emit('data', typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw);
}

function withPlainSubarray<T>(fn: () => T): T {
  const original = Buffer.prototype.subarray;
  Buffer.prototype.subarray = function subarray(
    this: Buffer,
    start?: number,
    end?: number,
  ): Buffer {
    return new Uint8Array(original.call(this, start, end)) as unknown as Buffer;
  };
  try {
    return fn();
  } finally {
    Buffer.prototype.subarray = original;
  }
}

beforeEach(() => {
  net.connectionListener = null;
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.stop();
  }
});

describe('parseRequestHead', () => {
  it('parses the method, path, decoded query and headers', () => {
    const head = [
      'get /session?token=a%20b&name=Host HTTP/1.1',
      'Host: 192.168.1.5:8765',
      'Upgrade: WebSocket',
      '',
      '',
    ].join('\r\n');
    expect(parseRequestHead(head)).toEqual({
      method: 'GET',
      pathname: '/session',
      searchParams: { token: 'a b', name: 'Host' },
      headers: { host: '192.168.1.5:8765', upgrade: 'WebSocket' },
    });
  });

  it('returns null for a malformed query value instead of throwing', () => {
    const head = 'GET /session?token=%E0%A4%A HTTP/1.1\r\nHost: x\r\n\r\n';
    expect(() => parseRequestHead(head)).not.toThrow();
    expect(parseRequestHead(head)).toBeNull();
  });

  it('returns null for a malformed query key instead of throwing', () => {
    const head = 'GET /session?%ZZ=1 HTTP/1.1\r\nHost: x\r\n\r\n';
    expect(() => parseRequestHead(head)).not.toThrow();
    expect(parseRequestHead(head)).toBeNull();
  });

  it('returns null when the request line is missing', () => {
    expect(parseRequestHead('')).toBeNull();
    expect(parseRequestHead('GET')).toBeNull();
  });
});

describe('JamSyncServer request handling', () => {
  it('serves GET /session', async () => {
    const socket = await startServer();
    feed(socket, 'GET /session HTTP/1.1\r\nHost: 192.168.1.5:8765\r\n\r\n');
    const response = socket.responseText();
    expect(response.startsWith('HTTP/1.1 200 OK')).toBe(true);
    const body = JSON.parse(response.split('\r\n\r\n')[1] ?? '') as {
      id: string;
      guestCount: number;
      state: unknown;
    };
    expect(body.id).toBe('session-1');
    expect(body.guestCount).toBe(0);
    expect(body.state).toBeNull();
  });

  it('serves a lightweight manifest with no filenames or titles', async () => {
    const sha = 'a'.repeat(64);
    const manifest = {
      v: 1 as const,
      sessionId: 'session-1',
      tracks: [
        { id: sha, sha256: sha, sizeBytes: 1234, mimeType: 'audio/mpeg', durationMs: 5000 },
      ],
    };
    const socket = await startServer(() => manifest);
    feed(socket, 'GET /manifest HTTP/1.1\r\nHost: 192.168.1.5:8765\r\n\r\n');
    const response = socket.responseText();
    expect(response.startsWith('HTTP/1.1 200 OK')).toBe(true);
    const body = JSON.parse(response.split('\r\n\r\n')[1] ?? '') as typeof manifest;
    expect(body).toEqual(manifest);
    expect(response).not.toContain('title');
    expect(response).not.toContain('uri');
  });

  it('returns an empty manifest when the host does not provide one', async () => {
    const socket = await startServer();
    feed(socket, 'GET /manifest HTTP/1.1\r\nHost: x\r\n\r\n');
    const response = socket.responseText();
    expect(response.startsWith('HTTP/1.1 200 OK')).toBe(true);
    const body = JSON.parse(response.split('\r\n\r\n')[1] ?? '') as { sessionId: string; tracks: unknown[] };
    expect(body.sessionId).toBe('session-1');
    expect(body.tracks).toEqual([]);
  });

  it('rejects a malformed query string with 400 instead of crashing', async () => {
    const socket = await startServer();
    expect(() =>
      feed(socket, 'GET /session?token=%E0%A4%A HTTP/1.1\r\nHost: x\r\n\r\n'),
    ).not.toThrow();
    const response = socket.responseText();
    expect(response.startsWith('HTTP/1.1 400 Bad Request')).toBe(true);
    expect(response).toContain('Bad request: GET /session?token=');
  });

  it('decodes the request head when Buffer#subarray returns a plain Uint8Array', async () => {
    const socket = await startServer();
    const raw = Buffer.from('GET /session HTTP/1.1\r\nHost: x\r\n\r\n', 'utf8');
    withPlainSubarray(() => {
      feed(socket, raw);
    });
    const response = socket.responseText();
    expect(response.startsWith('HTTP/1.1 200 OK')).toBe(true);
    const body = JSON.parse(response.split('\r\n\r\n')[1] ?? '') as { id: string };
    expect(body.id).toBe('session-1');
  });
});

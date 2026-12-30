import { Buffer } from 'buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROTOCOL_VERSION, type SessionSummary, type Track } from '@jamsync/core';

const net = vi.hoisted(() => ({
  connectionListener: null as ((socket: unknown) => void) | null,
}));

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

vi.mock('expo-file-system', async () => {
  const helper = await import('./helpers/fakeExpoFileSystem');
  return {
    File: helper.expoFileSystemModule.File,
    FileMode: helper.expoFileSystemModule.FileMode,
  };
});

vi.mock('expo-file-system/legacy', async () => {
  const helper = await import('./helpers/fakeExpoFileSystem');
  return helper.expoFileSystemLegacyModule;
});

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

import {
  JamSyncServer,
  parseRequestHead,
  type JamSyncServerOptions,
} from '../src/lib/server/jamsyncServer';
import {
  TRACK_STREAM_CHUNK_BYTES,
  TRACK_STREAM_WRITE_WINDOW,
} from '../src/lib/server/streamConfig';
import type { TransferMetricsSnapshot } from '../src/lib/transferMetrics';
import { fakeFs, tracksDirectory } from './helpers/fakeExpoFileSystem';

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
  endedCalled = false;
  holdWrites = false;
  inFlightWrites = 0;
  maxInFlightWrites = 0;
  readonly pendingWrites: Array<(error?: Error) => void> = [];
  readonly listenerRegistrations = { add: 0, remove: 0 };

  override on(event: string, listener: Listener): this {
    if (event === 'error' || event === 'close') this.listenerRegistrations.add += 1;
    return super.on(event, listener);
  }

  override removeListener(event: string, listener: Listener): this {
    if (event === 'error' || event === 'close') this.listenerRegistrations.remove += 1;
    return super.removeListener(event, listener);
  }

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
    if (typeof callback === 'function') {
      if (this.holdWrites) {
        this.inFlightWrites += 1;
        this.maxInFlightWrites = Math.max(this.maxInFlightWrites, this.inFlightWrites);
        this.pendingWrites.push((error?: Error) => {
          this.inFlightWrites -= 1;
          callback(error);
        });
      } else {
        callback();
      }
    }
    return true;
  }

  releaseWrite(error?: Error): void {
    const callback = this.pendingWrites.shift();
    if (callback) callback(error);
  }

  releaseWriteAt(index: number, error?: Error): void {
    const callback = this.pendingWrites[index];
    if (!callback) throw new Error(`No pending write at index ${index}`);
    this.pendingWrites.splice(index, 1);
    callback(error);
  }

  end(data?: string | Buffer | Uint8Array): this {
    this.endedCalled = true;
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

  responseBytes(): Buffer {
    return Buffer.concat([...this.written, ...this.ended]);
  }

  responseText(): string {
    return this.responseBytes().toString('utf8');
  }

  responseParts(): { head: string; body: Buffer } {
    const raw = this.responseBytes();
    const separator = raw.indexOf('\r\n\r\n');
    if (separator < 0) throw new Error('HTTP response has no header terminator');
    return {
      head: raw.subarray(0, separator).toString('utf8'),
      body: raw.subarray(separator + 4),
    };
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
  getTrack: JamSyncServerOptions['getTrack'] = () => null,
  options: Partial<JamSyncServerOptions> = {},
): Promise<FakeSocket> {
  const server = new JamSyncServer({
    port: 8765,
    getSummary: () => summary,
    getPlayback: () => ({ track: null, state: null, queue: [] }),
    getTrack,
    ...(getManifest ? { getManifest } : {}),
    ...options,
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

async function waitForDone(socket: FakeSocket): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (socket.endedCalled || socket.destroyed) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Timed out waiting for the socket response to finish');
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function bytes(length: number, offset = 7): Uint8Array {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = (index + offset) % 251;
  }
  return out;
}

function hostedTrack(id: string, uri: string, data: Uint8Array) {
  return {
    uri,
    track: {
      id,
      title: `Track ${id}`,
      artist: 'Host',
      album: '',
      durationMs: 1000,
      mimeType: 'audio/mpeg',
      sizeBytes: data.byteLength,
      sha256: 'a'.repeat(64),
      artworkColor: '#D6FF3F',
      addedAt: 1,
    },
  };
}

function maskedClientTextFrame(payload: string): Buffer {
  const body = Buffer.from(payload, 'utf8');
  const mask = Buffer.from([1, 2, 3, 4]);
  let header: Buffer;
  if (body.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | body.length;
  } else if (body.length < 65_536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(body.length, 6);
  }
  header[0] = 0x80 | 0x1;
  const frame = Buffer.alloc(header.length + 4 + body.length);
  header.copy(frame, 0);
  mask.copy(frame, header.length);
  for (let index = 0; index < body.length; index += 1) {
    frame[header.length + 4 + index] =
      (body[index] as number) ^ (mask[index % 4] as number);
  }
  return frame;
}

function decodeUnmaskedServerFrames(buffer: Buffer): Array<{ opcode: number; text: string }> {
  const frames: Array<{ opcode: number; text: string }> = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = (buffer[offset] as number) & 0x0f;
    let length = (buffer[offset + 1] as number) & 0x7f;
    offset += 2;
    if (length === 126) {
      if (offset + 2 > buffer.length) break;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (offset + 8 > buffer.length) break;
      length = buffer.readUInt32BE(offset + 4);
      offset += 8;
    }
    if (offset + length > buffer.length) break;
    frames.push({ opcode, text: buffer.subarray(offset, offset + length).toString('utf8') });
    offset += length;
  }
  return frames;
}

function serverMessageTracks(tracks: Array<{ id: string; title: string }>): Track[] {
  return tracks.map((item, index) => ({
    id: item.id,
    title: item.title,
    artist: 'Host',
    album: '',
    durationMs: 1000,
    mimeType: 'audio/mpeg',
    sizeBytes: 100 + index,
    sha256: `${(index + 1).toString(16).repeat(64)}`.slice(0, 64),
    artworkColor: '#D6FF3F',
    addedAt: 1,
  }));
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
  fakeFs.reset();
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

  it('answers HEAD for a hosted track without reading its body', async () => {
    const data = bytes(600 * 1024);
    const uri = `${tracksDirectory}head.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('head', uri, data);
    const socket = await startServer(undefined, () => hosted);

    feed(socket, 'HEAD /track/head HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitForDone(socket);

    const { head, body } = socket.responseParts();
    expect(head.startsWith('HTTP/1.1 200 OK')).toBe(true);
    expect(head).toContain(`Content-Length: ${data.byteLength}`);
    expect(head).toContain('Accept-Ranges: bytes');
    expect(body.byteLength).toBe(0);
    expect(fakeFs.counters.nativeOpenCalls).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
  });

  it('streams a full track through a native handle without legacy Base64 reads', async () => {
    const data = bytes(600 * 1024);
    const uri = `${tracksDirectory}full.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('full', uri, data);
    const socket = await startServer(undefined, () => hosted);

    feed(socket, 'GET /track/full HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitForDone(socket);

    const { head, body } = socket.responseParts();
    expect(head.startsWith('HTTP/1.1 200 OK')).toBe(true);
    expect(head).toContain(`Content-Length: ${data.byteLength}`);
    expect(head).toContain(`Content-Range: bytes 0-${data.byteLength - 1}/${data.byteLength}`);
    expect(head).toContain('Accept-Ranges: bytes');
    expect(Buffer.from(body).equals(Buffer.from(data))).toBe(true);
    expect(fakeFs.counters.nativeReadCalls).toBe(
      Math.ceil(data.byteLength / TRACK_STREAM_CHUNK_BYTES),
    );
    expect(fakeFs.counters.nativeReadBytes).toBe(data.byteLength);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
    expect(socket.destroyed).toBe(false);
  });

  it('seeks a native reader to the requested Range offset', async () => {
    const data = bytes(600 * 1024, 19);
    const uri = `${tracksDirectory}range.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('range', uri, data);
    const starts: number[] = [];
    fakeFs.config.onNativeRead = (_uri, position) => starts.push(position);
    const socket = await startServer(undefined, () => hosted);

    feed(socket, 'GET /track/range HTTP/1.1\r\nHost: x\r\nRange: bytes=100000-599999\r\n\r\n');
    await waitForDone(socket);

    const { head, body } = socket.responseParts();
    expect(head.startsWith('HTTP/1.1 206 Partial Content')).toBe(true);
    expect(head).toContain('Content-Length: 500000');
    expect(head).toContain(`Content-Range: bytes 100000-599999/${data.byteLength}`);
    expect(Buffer.from(body).equals(Buffer.from(data.subarray(100000, 600000)))).toBe(true);
    expect(starts).toEqual([100000]);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('falls back to the legacy reader when a content handle is unseekable', async () => {
    const data = bytes(4000, 31);
    const uri = 'content://com.example.provider/document/song';
    fakeFs.putFile(uri, data);
    fakeFs.config.contentHandleEmpty = true;
    const hosted = hostedTrack('content', uri, data);
    const socket = await startServer(undefined, () => hosted);

    feed(socket, 'GET /track/content HTTP/1.1\r\nHost: x\r\nRange: bytes=1000-2000\r\n\r\n');
    await waitForDone(socket);

    const { head, body } = socket.responseParts();
    expect(head.startsWith('HTTP/1.1 206 Partial Content')).toBe(true);
    expect(head).toContain('Content-Length: 1001');
    expect(head).toContain('Content-Range: bytes 1000-2000/4000');
    expect(Buffer.from(body).equals(Buffer.from(data.subarray(1000, 2001)))).toBe(true);
    expect(fakeFs.counters.nativeReadCalls).toBe(1);
    expect(fakeFs.counters.legacyReadCalls).toBe(1);
    expect(fakeFs.counters.legacyReadBytes).toBe(1001);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('re-reads the current chunk with the legacy reader after a native read failure', async () => {
    const data = bytes(3000, 43);
    const uri = `${tracksDirectory}native-error.mp3`;
    fakeFs.putFile(uri, data);
    fakeFs.config.onNativeRead = () => {
      throw new Error('native descriptor failed');
    };
    const hosted = hostedTrack('native-error', uri, data);
    const socket = await startServer(undefined, () => hosted);

    feed(socket, 'GET /track/native-error HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitForDone(socket);

    const { head, body } = socket.responseParts();
    expect(head.startsWith('HTTP/1.1 200 OK')).toBe(true);
    expect(head).toContain(`Content-Length: ${data.byteLength}`);
    expect(Buffer.from(body).equals(Buffer.from(data))).toBe(true);
    expect(fakeFs.counters.nativeReadCalls).toBe(1);
    expect(fakeFs.counters.legacyReadCalls).toBe(1);
    expect(fakeFs.counters.legacyReadBytes).toBe(data.byteLength);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('bounds pipelined writes to the configured window while streaming large files', async () => {
    const data = bytes(TRACK_STREAM_CHUNK_BYTES * 3 + 1000, 53);
    const uri = `${tracksDirectory}pipelined.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('pipelined', uri, data);
    const socket = await startServer(undefined, () => hosted);
    socket.holdWrites = true;

    feed(socket, 'GET /track/pipelined HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitFor(() => socket.pendingWrites.length === 1, 'headers write');
    expect(socket.written).toHaveLength(1);
    socket.releaseWrite();

    await waitFor(
      () => socket.pendingWrites.length === TRACK_STREAM_WRITE_WINDOW,
      'bounded payload window',
    );
    expect(socket.maxInFlightWrites).toBe(TRACK_STREAM_WRITE_WINDOW);
    expect(socket.written).toHaveLength(1 + TRACK_STREAM_WRITE_WINDOW);

    while (!socket.endedCalled && !socket.destroyed) {
      if (socket.pendingWrites.length > 0) socket.releaseWrite();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    const { head, body } = socket.responseParts();
    expect(head.startsWith('HTTP/1.1 200 OK')).toBe(true);
    expect(Buffer.from(body).equals(Buffer.from(data))).toBe(true);
    expect(socket.maxInFlightWrites).toBeLessThanOrEqual(TRACK_STREAM_WRITE_WINDOW);
    expect(socket.destroyed).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('reuses one pair of error/close listeners for the whole response', async () => {
    const data = bytes(TRACK_STREAM_CHUNK_BYTES * 4 + 17, 59);
    const uri = `${tracksDirectory}listeners.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('listeners', uri, data);
    const socket = await startServer(undefined, () => hosted);
    const before = { ...socket.listenerRegistrations };

    feed(socket, 'GET /track/listeners HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitForDone(socket);

    expect(Buffer.from(socket.responseParts().body).equals(Buffer.from(data))).toBe(true);
    expect(socket.listenerRegistrations.add - before.add).toBeLessThanOrEqual(2);
    expect(socket.listenerRegistrations.remove - before.remove).toBeLessThanOrEqual(2);
    expect(socket.written.length + socket.ended.length).toBeGreaterThanOrEqual(5);
  });

  it('stops without ending the response when a pipelined write reports an error', async () => {
    const data = bytes(TRACK_STREAM_CHUNK_BYTES * 3, 61);
    const uri = `${tracksDirectory}write-error.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('write-error', uri, data);
    const socket = await startServer(undefined, () => hosted);
    socket.holdWrites = true;

    feed(socket, 'GET /track/write-error HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitFor(() => socket.pendingWrites.length === 1, 'headers write');
    socket.releaseWrite();
    await waitFor(
      () => socket.pendingWrites.length === TRACK_STREAM_WRITE_WINDOW,
      'first payload window',
    );
    socket.releaseWrite(new Error('native write failed'));

    await waitFor(() => socket.destroyed, 'destroyed socket after write failure');
    expect(socket.endedCalled).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('aborts the other pending write when a later pipelined write fails first', async () => {
    const data = bytes(TRACK_STREAM_CHUNK_BYTES * 3, 71);
    const uri = `${tracksDirectory}out-of-order-error.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('out-of-order-error', uri, data);
    const socket = await startServer(undefined, () => hosted);
    socket.holdWrites = true;

    feed(socket, 'GET /track/out-of-order-error HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitFor(() => socket.pendingWrites.length === 1, 'headers write');
    socket.releaseWrite();
    await waitFor(
      () => socket.pendingWrites.length === TRACK_STREAM_WRITE_WINDOW,
      'first payload window',
    );

    // Resolve the newer callback with an error while the older callback is
    // still pending. The writer must fail the whole response instead of
    // waiting forever on the older callback.
    socket.releaseWriteAt(1, new Error('later write failed'));

    await waitFor(() => socket.destroyed, 'destroyed socket after out-of-order error');
    expect(socket.endedCalled).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('destroys instead of ending when the client closes before final end', async () => {
    const data = bytes(1024, 73);
    const uri = `${tracksDirectory}close-before-end.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('close-before-end', uri, data);
    const socket = await startServer(undefined, () => hosted);
    socket.holdWrites = true;

    feed(socket, 'GET /track/close-before-end HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitFor(() => socket.pendingWrites.length === 1, 'headers write');
    socket.releaseWrite();
    await waitFor(() => socket.pendingWrites.length === 1, 'payload write');
    socket.releaseWrite();
    socket.emit('close');

    await waitForDone(socket);
    expect(socket.destroyed).toBe(true);
    expect(socket.endedCalled).toBe(false);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('cleans up pending writes and listeners when the client disconnects mid-stream', async () => {
    const data = bytes(TRACK_STREAM_CHUNK_BYTES * 3, 79);
    const uri = `${tracksDirectory}disconnect.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('disconnect', uri, data);
    const socket = await startServer(undefined, () => hosted);
    const before = { ...socket.listenerRegistrations };
    socket.holdWrites = true;

    feed(socket, 'GET /track/disconnect HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitFor(() => socket.pendingWrites.length === 1, 'headers write');
    socket.releaseWrite();
    await waitFor(
      () => socket.pendingWrites.length === TRACK_STREAM_WRITE_WINDOW,
      'pipelined payload window',
    );
    socket.emit('close');

    await waitFor(() => socket.destroyed, 'destroyed socket after disconnect');
    expect(socket.endedCalled).toBe(false);
    expect(socket.listenerRegistrations.add - before.add).toBeLessThanOrEqual(2);
    expect(socket.listenerRegistrations.remove - before.remove).toBeLessThanOrEqual(2);
    expect(fakeFs.openHandles).toBe(0);
  });

  it('reports host read and socket-write stages for a full response', async () => {
    const data = bytes(TRACK_STREAM_CHUNK_BYTES + 1234, 67);
    const uri = `${tracksDirectory}metrics.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('metrics', uri, data);
    const reports: TransferMetricsSnapshot[] = [];
    const socket = await startServer(undefined, () => hosted, {
      onTransferMetrics: (report) => reports.push(report),
    });

    feed(socket, 'GET /track/metrics HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitForDone(socket);

    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(report.role).toBe('host');
    expect(report.traceId).toBe(hosted.track.sha256);
    expect(report.transferredBytes).toBe(data.byteLength);
    expect(report.chunks).toBe(2);
    expect(report.firstChunkMs).toBeGreaterThanOrEqual(0);
    expect(report.maxChunkIntervalMs).toBeGreaterThanOrEqual(0);
    expect(report.stages.hostFileRead).toMatchObject({ count: 2, bytes: data.byteLength });
    expect(report.stages.hostSocketWrite).toMatchObject({ count: 2, bytes: data.byteLength });
    expect(Buffer.from(socket.responseParts().body).equals(Buffer.from(data))).toBe(true);
  });

  it('streams a full track and independent Ranges to simultaneous guests', async () => {
    const data = bytes(TRACK_STREAM_CHUNK_BYTES * 2 + 2345, 83);
    const uri = `${tracksDirectory}concurrent.mp3`;
    fakeFs.putFile(uri, data);
    const hosted = hostedTrack('concurrent', uri, data);
    const first = await startServer(undefined, () => hosted);
    const listener = net.connectionListener;
    if (!listener) throw new Error('Expected the server to register a connection listener');
    const sockets = [first, new FakeSocket(), new FakeSocket()];
    for (const socket of sockets.slice(1)) listener(socket);

    const rangeStart = 123_456;
    const rangeEnd = data.byteLength - 543_210;
    feed(sockets[0]!, 'GET /track/concurrent HTTP/1.1\r\nHost: x\r\n\r\n');
    feed(
      sockets[1]!,
      `GET /track/concurrent HTTP/1.1\r\nHost: x\r\nRange: bytes=${rangeStart}-${rangeEnd}\r\n\r\n`,
    );
    feed(sockets[2]!, 'GET /track/concurrent HTTP/1.1\r\nHost: x\r\n\r\n');
    await Promise.all(sockets.map(waitForDone));

    expect(Buffer.from(sockets[0]!.responseParts().body).equals(Buffer.from(data))).toBe(true);
    expect(Buffer.from(sockets[2]!.responseParts().body).equals(Buffer.from(data))).toBe(true);
    const ranged = sockets[1]!.responseParts();
    expect(ranged.head.startsWith('HTTP/1.1 206 Partial Content')).toBe(true);
    expect(ranged.head).toContain(`Content-Range: bytes ${rangeStart}-${rangeEnd}/${data.byteLength}`);
    expect(
      Buffer.from(ranged.body).equals(Buffer.from(data.subarray(rangeStart, rangeEnd + 1))),
    ).toBe(true);
    expect(fakeFs.openHandles).toBe(0);
    expect(fakeFs.counters.legacyReadCalls).toBe(0);
  });

  it('sends the ordered initial queue to joining clients after welcome', async () => {
    const ordered = serverMessageTracks([
      { id: '1', title: 'First' },
      { id: '2', title: 'Second' },
      { id: '3', title: 'Third' },
    ]);
    const current = ordered[0]!;
    const upcoming = ordered.slice(1);
    const state = {
      trackId: current.id,
      positionMs: 0,
      rate: 1,
      epochMs: 1000,
      playing: false,
    };
    const socket = await startServer(undefined, () => null, {
      getPlayback: () => ({ track: current, state, queue: upcoming }),
    });

    feed(
      socket,
      [
        'GET /ws HTTP/1.1',
        'Host: x',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'),
    );
    const beforeHello = socket.written.length;
    feed(
      socket,
      maskedClientTextFrame(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          type: 'hello',
          sessionId: 'session-1',
          guestId: 'guest-1',
          displayName: 'Guest',
          token: 'secret',
        }),
      ),
    );

    const frames = socket.written
      .slice(beforeHello)
      .flatMap((buffer) => decodeUnmaskedServerFrames(buffer));
    const messages = frames
      .filter((frame) => frame.opcode === 0x1)
      .map((frame) => JSON.parse(frame.text) as { type: string; [key: string]: unknown });
    expect(messages.map((message) => message.type)).toEqual([
      'welcome',
      'queue',
      'guests',
    ]);
    expect(messages[0]!.track).toMatchObject({ id: current.id });
    const queueMessage = messages[1]!;
    expect(queueMessage.currentTrackId).toBe(current.id);
    expect((queueMessage.tracks as Track[]).map((track) => track.id)).toEqual(
      upcoming.map((track) => track.id),
    );
  });
});

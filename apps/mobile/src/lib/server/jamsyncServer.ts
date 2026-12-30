import { Buffer } from 'buffer';
import { Platform } from 'react-native';
import TcpSocket from 'react-native-tcp-socket';
import {
  PROTOCOL_VERSION,
  encodeMessage,
  parseClientMessage,
  parseJson,
  type ClientMessage,
  type Guest,
  type HostChangeReason,
  type LibraryManifest,
  type PlaybackState,
  type ServerMessage,
  type SessionSummary,
  type Track,
} from '@jamsync/core';

import { JAMSYNC_BASE_PORT, JAMSYNC_PORT_ATTEMPTS } from './ports';
import { TRACK_STREAM_CHUNK_BYTES, TRACK_STREAM_WRITE_WINDOW } from './streamConfig';
import { TransferMetrics, type TransferMetricsSnapshot } from '../transferMetrics';
import { acceptKey, view, WsConnection, type WsSendable } from './ws';

type Server = InstanceType<typeof TcpSocket.Server>;
type Socket = InstanceType<typeof TcpSocket.Socket>;

export interface HostedTrack {
  track: Track;
  /** Local file URI on the host device. */
  uri: string;
}

export interface HostPlaybackView {
  track: Track | null;
  state: PlaybackState | null;
  queue: Track[];
}

export interface JamSyncServerOptions {
  /** First port to try. Neighbours are tried on EADDRINUSE. */
  port?: number;
  getSummary: () => SessionSummary;
  getPlayback: () => HostPlaybackView;
  getTrack: (trackId: string) => HostedTrack | null;
  /** Lightweight SHA-256 library manifest served at `GET /manifest`. */
  getManifest?: () => LibraryManifest;
  /** Return true to accept a guest's suggestion. */
  onSuggest?: (guestId: string, trackId: string) => boolean;
  onGuestsChanged?: (guests: Guest[]) => void;
  onError?: (message: string) => void;
  /** Optional host-side trace for each track stream (diagnostics/benchmarks). */
  onTransferMetrics?: (report: TransferMetricsSnapshot) => void;
}

interface Client {
  conn: WsConnection;
  socket: Socket;
  guest: Guest | null;
  closed: boolean;
}

const CHUNK_SIZE = TRACK_STREAM_CHUNK_BYTES;

interface TrackChunkReader {
  read(length: number): Promise<Uint8Array>;
  close(): void;
}

// Load each Expo filesystem module once and share the in-flight import across
// simultaneous guest streams. The imports stay lazy so pure protocol/server
// tests do not need native Expo modules installed.
let expoFileSystemPromise: Promise<typeof import('expo-file-system')> | null = null;
let legacyFileSystemPromise: Promise<typeof import('expo-file-system/legacy')> | null = null;

async function loadExpoFileSystem(): Promise<typeof import('expo-file-system')> {
  if (!expoFileSystemPromise) {
    expoFileSystemPromise = import('expo-file-system').catch((error: unknown) => {
      expoFileSystemPromise = null;
      throw error;
    });
  }
  return expoFileSystemPromise;
}

async function loadLegacyFileSystem(): Promise<typeof import('expo-file-system/legacy')> {
  if (!legacyFileSystemPromise) {
    legacyFileSystemPromise = import('expo-file-system/legacy').catch((error: unknown) => {
      legacyFileSystemPromise = null;
      throw error;
    });
  }
  return legacyFileSystemPromise;
}

async function openNativeTrackReader(uri: string, offset: number): Promise<TrackChunkReader | null> {
  if (Platform.OS === 'web') return null;
  try {
    // Imported lazily so the pure protocol helpers remain loadable in tests
    // that do not install native Expo modules.
    const { File, FileMode } = await loadExpoFileSystem();
    const handle = new File(uri).open(FileMode.ReadOnly);
    if (typeof handle.readBytes !== 'function') {
      handle.close();
      return null;
    }
    try {
      handle.offset = offset;
    } catch {
      try {
        handle.close();
      } catch {
        // Ignore close failure after an invalid handle.
      }
      return null;
    }
    let closed = false;
    return {
      async read(length: number) {
        const bytes = await handle.readBytes(length);
        return bytes instanceof Uint8Array
          ? bytes
          : new Uint8Array(bytes as unknown as ArrayBuffer);
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          handle.close();
        } catch {
          // The handle may already be closed after a socket failure.
        }
      },
    };
  } catch {
    return null;
  }
}

/**
 * A tiny HTTP + WebSocket server that runs on the host phone's LAN interface.
 *
 * HTTP is used only for the session handshake and for downloading the track.
 * WebSocket is a control channel: no audio ever flows over it.
 */
export class JamSyncServer {
  private server: Server | null = null;
  private readonly clients = new Set<Client>();
  private readonly options: JamSyncServerOptions;
  private _port: number | null = null;
  private stopping = false;
  private readonly ownsWebSocketUpgrade = true;

  constructor(options: JamSyncServerOptions) {
    this.options = options;
  }

  get port(): number | null {
    return this._port;
  }

  get guestCount(): number {
    let count = 0;
    for (const client of this.clients) {
      if (client.guest) count += 1;
    }
    return count;
  }

  getGuests(): Guest[] {
    return [...this.clients]
      .map((client) => client.guest)
      .filter((guest): guest is Guest => guest !== null)
      .sort((a, b) => a.joinedAt - b.joinedAt);
  }

  /** Start listening. Resolves with the actual bound port. */
  async start(): Promise<number> {
    if (this._port !== null) return this._port;
    const preferred = this.options.port ?? JAMSYNC_BASE_PORT;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < JAMSYNC_PORT_ATTEMPTS; attempt += 1) {
      const port = preferred + attempt;
      try {
        const bound = await this.listenOnce(port);
        this._port = bound;
        return bound;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('No free port for JamSync');
  }

  private listenOnce(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = TcpSocket.createServer(
        { keepAlive: true, noDelay: true },
        (socket: Socket) => this.handleConnection(socket),
      );
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        try {
          server.close();
        } catch {
          // Ignore close errors on a server that never started.
        }
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      server.once('error', fail);
      server.once('listening', () => {
        if (settled) return;
        settled = true;
        server.removeListener('error', fail);
        server.on('error', (error: Error) => this.options.onError?.(error.message));
        this.server = server;
        resolve(port);
      });
      try {
        server.listen({ port, host: '0.0.0.0' }, () => undefined);
      } catch (error) {
        fail(error);
      }
    });
  }

  async stop(reason: 'host_left' | 'ended' = 'ended'): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: 'session_end',
      reason,
    });
    for (const client of [...this.clients]) {
      client.conn.close(1000, reason);
      this.removeClient(client);
    }
    const server = this.server;
    this.server = null;
    this._port = null;
    if (server) {
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  }

  /* ----------------------------- outbound ----------------------------- */

  sendTo(guestId: string, message: ServerMessage): void {
    const encoded = encodeMessage(message);
    for (const client of this.clients) {
      if (client.guest?.id === guestId) client.conn.sendText(encoded);
    }
  }

  broadcast(message: ServerMessage): void {
    const encoded = encodeMessage(message);
    for (const client of this.clients) {
      if (client.guest) client.conn.sendText(encoded);
    }
  }

  broadcastState(reason: HostChangeReason): void {
    const playback = this.options.getPlayback();
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: 'state',
      serverNow: Date.now(),
      track: playback.track,
      state: playback.state,
      reason,
    });
  }

  broadcastQueue(): void {
    const playback = this.options.getPlayback();
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: 'queue',
      tracks: playback.queue,
      currentTrackId: playback.track?.id ?? null,
    });
  }

  private broadcastGuests(): void {
    const guests = this.getGuests();
    this.broadcast({
      v: PROTOCOL_VERSION,
      type: 'guests',
      guests,
    });
    this.options.onGuestsChanged?.(guests);
  }

  /* ----------------------------- inbound ------------------------------ */

  private handleConnection(socket: Socket): void {
    let raw: Buffer = Buffer.alloc(0);
    let upgraded = false;
    let client: Client | null = null;
    let handledHttp = false;

    const onData = (chunk: string | Uint8Array) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : Buffer.from(chunk);
      if (upgraded) {
        client?.conn.feed(bytes);
        return;
      }
      raw = Buffer.concat([raw, bytes]);
      if (raw.length > 64 * 1024) {
        socket.destroy();
        return;
      }
      const headerEnd = raw.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      if (handledHttp) return;
      handledHttp = true;

      const head = view(raw, 0, headerEnd).toString('utf8');
      const remainder = view(raw, headerEnd + 4);
      const request = parseRequestHead(head);
      if (!request) {
        writeResponse(
          socket,
          400,
          'Bad Request',
          'text/plain',
          Buffer.from(`Bad request${describeRequestLine(head)}`),
        );
        return;
      }

      if (isWebSocketUpgrade(request)) {
        const key = request.headers['sec-websocket-key'];
        if (!key) {
          writeResponse(socket, 400, 'Bad Request', 'text/plain', Buffer.from('Missing key'));
          return;
        }
        upgraded = true;
        writeRaw(
          socket,
          [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${acceptKey(key)}`,
            '',
            '',
          ].join('\r\n'),
        );
        const conn = new WsConnection(socket as unknown as WsSendable, {
          onText: (text) => {
            if (client) this.handleText(client, text);
          },
          onClose: () => {
            if (client) this.removeClient(client);
          },
          onError: (message) => this.options.onError?.(message),
        });
        client = { conn, socket, guest: null, closed: false };
        this.clients.add(client);
        if (remainder.length > 0) conn.feed(remainder);
        socket.on('close', () => {
          if (client) this.removeClient(client);
        });
        socket.on('error', () => {
          if (client) this.removeClient(client);
        });
        return;
      }

      void this.handleHttp(socket, request).catch((error: unknown) => {
        this.options.onError?.(error instanceof Error ? error.message : String(error));
        try {
          writeResponse(socket, 500, 'Internal Server Error', 'text/plain', Buffer.from('Server error'));
        } catch {
          socket.destroy();
        }
      });
    };

    socket.on('data', onData);
    socket.on('error', () => {
      if (client) this.removeClient(client);
    });
    socket.on('close', () => {
      if (client) this.removeClient(client);
    });
  }

  private handleText(client: Client, text: string): void {
    const raw = parseJson(text);
    if (raw === null) {
      this.sendError(client, 'bad_message', 'Message was not valid JSON');
      return;
    }
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      this.sendError(client, 'bad_message', parsed.error);
      return;
    }
    this.dispatch(client, parsed.value);
  }

  private dispatch(client: Client, message: ClientMessage): void {
    switch (message.type) {
      case 'hello': {
        const summary = this.options.getSummary();
        if (message.sessionId !== summary.id) {
          this.sendError(client, 'wrong_session', 'That session is no longer active');
          client.conn.close(1008, 'wrong session');
          return;
        }
        if (summary.token && message.token !== summary.token) {
          this.sendError(client, 'unauthorized', 'This session needs a fresh QR code');
          client.conn.close(1008, 'unauthorized');
          return;
        }
        const now = Date.now();
        const guest: Guest = {
          id: message.guestId,
          displayName: message.displayName.trim().slice(0, 80) || 'Guest',
          joinedAt: now,
          lastSeenAt: now,
        };
        // Reconnecting with the same guest id replaces the old socket.
        for (const other of [...this.clients]) {
          if (other !== client && other.guest?.id === guest.id) {
            other.conn.close(1000, 'replaced');
            this.removeClient(other);
          }
        }
        client.guest = guest;
        const playback = this.options.getPlayback();
        client.conn.sendText(
          encodeMessage({
            v: PROTOCOL_VERSION,
            type: 'welcome',
            sessionId: summary.id,
            hostName: summary.hostName,
            serverNow: now,
            track: playback.track,
            state: playback.state,
            guests: this.getGuests().filter((item) => item.id !== guest.id),
          }),
        );
        client.conn.sendText(
          encodeMessage({
            v: PROTOCOL_VERSION,
            type: 'queue',
            tracks: playback.queue,
            currentTrackId: playback.track?.id ?? null,
          }),
        );
        this.broadcastGuests();
        return;
      }
      case 'ping': {
        if (!this.requireGuest(client)) return;
        const now = Date.now();
        if (client.guest) client.guest.lastSeenAt = now;
        client.conn.sendText(
          encodeMessage({
            v: PROTOCOL_VERSION,
            type: 'pong',
            id: message.id,
            t0: message.t0,
            t1: now,
            t2: Date.now(),
          }),
        );
        return;
      }
      case 'resync': {
        if (!this.requireGuest(client)) return;
        const playback = this.options.getPlayback();
        client.conn.sendText(
          encodeMessage({
            v: PROTOCOL_VERSION,
            type: 'state',
            serverNow: Date.now(),
            track: playback.track,
            state: playback.state,
            reason: 'resync',
          }),
        );
        return;
      }
      case 'suggest': {
        if (!this.requireGuest(client) || !client.guest) return;
        const accepted = this.options.onSuggest?.(client.guest.id, message.trackId) ?? false;
        client.conn.sendText(
          encodeMessage({
            v: PROTOCOL_VERSION,
            type: 'suggest_ack',
            trackId: message.trackId,
            accepted,
            reason: accepted ? undefined : 'not_in_host_library',
          }),
        );
        return;
      }
      case 'leave': {
        client.conn.close(1000, 'left');
        this.removeClient(client);
        return;
      }
    }
  }

  private requireGuest(client: Client): boolean {
    if (client.guest) return true;
    this.sendError(client, 'bad_message', 'Say hello before sending that');
    return false;
  }

  private sendError(
    client: Client,
    code: 'bad_message' | 'wrong_session' | 'unauthorized' | 'unknown_track' | 'internal',
    message: string,
  ): void {
    client.conn.sendText(
      encodeMessage({
        v: PROTOCOL_VERSION,
        type: 'error',
        code,
        message,
      }),
    );
  }

  private removeClient(client: Client): void {
    if (client.closed) return;
    client.closed = true;
    const wasGuest = client.guest !== null;
    this.clients.delete(client);
    if (wasGuest && !this.stopping) this.broadcastGuests();
  }

  /* ------------------------------- HTTP ------------------------------- */

  private async handleHttp(
    socket: Socket,
    request: ParsedRequest,
  ): Promise<void> {
    const { pathname } = request;
    const summary = this.options.getSummary();

    if (request.method === 'OPTIONS') {
      writeRaw(
        socket,
        [
          'HTTP/1.1 204 No Content',
          'Access-Control-Allow-Origin: *',
          'Access-Control-Allow-Methods: GET, OPTIONS',
          'Access-Control-Allow-Headers: Range, Content-Type',
          `Access-Control-Max-Age: 600`,
          'Content-Length: 0',
          'Connection: close',
          '',
          '',
        ].join('\r\n'),
      );
      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      writeResponse(socket, 405, 'Method Not Allowed', 'text/plain', Buffer.from('GET only'));
      return;
    }

    if (pathname === '/health') {
      writeJson(socket, 200, {
        ok: true,
        app: 'jamsync',
        v: PROTOCOL_VERSION,
      });
      return;
    }

    if (pathname === '/manifest') {
      const manifest = this.options.getManifest?.() ?? {
        v: PROTOCOL_VERSION,
        sessionId: summary.id,
        tracks: [],
      };
      writeJson(socket, 200, manifest);
      return;
    }

    if (pathname === '/session') {
      // JamSync is LAN-only and account-free, so the room token is part of the
      // session descriptor. It prevents joining a stale room, not a hostile LAN.
      const playback = this.options.getPlayback();
      writeJson(socket, 200, {
        ...summary,
        guestCount: this.guestCount,
        state: playback.state,
      });
      return;
    }

    if (pathname.startsWith('/track/')) {
      const trackId = pathname.slice('/track/'.length);
      const hosted = this.options.getTrack(trackId);
      if (!hosted) {
        writeJson(socket, 404, { error: 'track_not_found' });
        return;
      }
      if (request.method === 'HEAD') {
        writeRaw(
          socket,
          [
            'HTTP/1.1 200 OK',
            `Content-Type: ${hosted.track.mimeType}`,
            `Content-Length: ${hosted.track.sizeBytes}`,
            'Accept-Ranges: bytes',
            'Access-Control-Allow-Origin: *',
            'Connection: close',
            '',
            '',
          ].join('\r\n'),
        );
        socket.end();
        return;
      }
      await this.streamTrack(socket, hosted, request.headers.range);
      return;
    }

    if (pathname === '/' || pathname === '/join') {
      const html = renderJoinPage(summary);
      writeResponse(socket, 200, 'OK', 'text/html; charset=utf-8', Buffer.from(html));
      return;
    }

    writeJson(socket, 404, { error: 'not_found' });
  }

  private async streamTrack(
    socket: Socket,
    hosted: HostedTrack,
    rangeHeader?: string,
  ): Promise<void> {
    const total = hosted.track.sizeBytes;
    if (total <= 0) {
      writeJson(socket, 404, { error: 'empty_file' });
      return;
    }

    let start = 0;
    let end = total - 1;
    let status = '200 OK';
    const range = parseRange(rangeHeader, total);
    if (range === 'invalid') {
      writeRaw(
        socket,
        [
          'HTTP/1.1 416 Range Not Satisfiable',
          `Content-Range: bytes */${total}`,
          'Content-Length: 0',
          'Connection: close',
          '',
          '',
        ].join('\r\n'),
      );
      socket.end();
      return;
    }
    if (range) {
      start = range.start;
      end = range.end;
      status = '206 Partial Content';
    }

    const length = end - start + 1;
    const headers = [
      `HTTP/1.1 ${status}`,
      `Content-Type: ${hosted.track.mimeType}`,
      `Content-Length: ${length}`,
      `Content-Range: bytes ${start}-${end}/${total}`,
      'Accept-Ranges: bytes',
      'Access-Control-Allow-Origin: *',
      'Cache-Control: no-store',
      'Connection: close',
      '',
      '',
    ].join('\r\n');
    const metrics = this.options.onTransferMetrics
      ? new TransferMetrics('host', { traceId: hosted.track.sha256 })
      : null;
    const writer = new SocketWriter(socket);
    let reader: TrackChunkReader | null = null;
    try {
      if (!(await writer.write(Buffer.from(headers, 'ascii')))) {
        socket.destroy();
        return;
      }
      reader = await openNativeTrackReader(hosted.uri, start);
      const inflight: Promise<boolean>[] = [];
      let failed = false;

      const settleOldest = async (): Promise<boolean> => {
        const pending = inflight.shift();
        if (!pending) return true;
        const ok = await pending;
        if (!ok) {
          failed = true;
          // Unblock any remaining pipelined writers before destroying; their
          // native callbacks may never fire after a socket error/close.
          writer.abort();
          socket.destroy();
        }
        return ok;
      };

      let offset = start;
      while (offset <= end && !failed) {
        if (inflight.length >= TRACK_STREAM_WRITE_WINDOW) {
          if (!(await settleOldest())) break;
        }
        const chunkLength = Math.min(CHUNK_SIZE, end - offset + 1);
        const readStarted = metrics?.now();
        let payload: Buffer | null = null;
        if (reader) {
          const activeReader = reader;
          try {
            const bytes = await activeReader.read(chunkLength);
            if (bytes.byteLength > 0 && bytes.byteLength <= chunkLength) {
              payload = bytesToBuffer(bytes);
            } else if (bytes.byteLength > chunkLength) {
              // Defensive: never send more than the advertised range. Drop the
              // native handle and let the legacy reader re-read this chunk.
              activeReader.close();
              reader = null;
            } else {
              // A zero-length read can mean an unseekable content-provider
              // descriptor; fall back to the legacy stream reader at `offset`.
              activeReader.close();
              reader = null;
            }
          } catch {
            activeReader.close();
            reader = null;
          }
        }
        if (!payload) {
          let base64: string;
          try {
            base64 = await readFileChunk(hosted.uri, offset, chunkLength);
          } catch (error) {
            this.options.onError?.(
              `Track read failed at ${offset}: ${error instanceof Error ? error.message : String(error)}`,
            );
            failed = true;
            writer.abort();
            socket.destroy();
            break;
          }
          if (!base64) {
            failed = true;
            writer.abort();
            socket.destroy();
            break;
          }
          payload = Buffer.from(base64, 'base64');
          if (payload.byteLength === 0) {
            failed = true;
            writer.abort();
            socket.destroy();
            break;
          }
          if (payload.byteLength > chunkLength) payload = payload.subarray(0, chunkLength);
        }
        if (metrics) {
          metrics.record('hostFileRead', metrics.now() - (readStarted ?? 0), payload.byteLength);
        }
        const chunk = payload;
        inflight.push(
          (async () => {
            const ok = metrics
              ? await metrics.measure('hostSocketWrite', chunk.byteLength, () =>
                  writer.write(chunk),
                )
              : await writer.write(chunk);
            if (ok) metrics?.markChunk(chunk.byteLength);
            return ok;
          })(),
        );
        offset += chunk.byteLength;
      }

      while (inflight.length > 0) {
        if (!(await settleOldest())) {
          failed = true;
          break;
        }
      }
      if (!failed && !writer.isAborted) {
        socket.end();
      } else {
        socket.destroy();
      }
    } finally {
      reader?.close();
      writer.dispose();
      if (metrics && this.options.onTransferMetrics) {
        try {
          this.options.onTransferMetrics(metrics.snapshot());
        } catch {
          // Diagnostics must never break a response.
        }
      }
    }
  }

  // Kept as a field so the intent of the upgrade path is explicit to readers.
  readonly supportsWebSocket = this.ownsWebSocketUpgrade;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

interface ParsedRequest {
  method: string;
  pathname: string;
  searchParams: Record<string, string>;
  headers: Record<string, string>;
}

/** Printable snippet of the malformed request line, for diagnosing 400s. */
function describeRequestLine(head: string): string {
  const firstLine = head.split('\r\n', 1)[0] ?? '';
  let snippet = '';
  for (const character of firstLine) {
    const code = character.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) snippet += character;
    if (snippet.length >= 120) break;
  }
  return snippet ? `: ${snippet}` : '';
}

export function parseRequestHead(head: string): ParsedRequest | null {
  const lines = head.split('\r\n');
  const requestLine = lines[0];
  if (!requestLine) return null;
  const [method, target] = requestLine.split(' ');
  if (!method || !target) return null;

  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    headers[key] = line.slice(colon + 1).trim();
  }

  const [rawPath, query = ''] = target.split('?');
  let pathname = rawPath || '/';
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const searchParams: Record<string, string> = {};
  try {
    for (const pair of query.split('&')) {
      if (!pair) continue;
      const [key, value = ''] = pair.split('=');
      if (key) searchParams[decodeURIComponent(key)] = decodeURIComponent(value);
    }
  } catch {
    return null;
  }
  return { method: method.toUpperCase(), pathname, searchParams, headers };
}

function isWebSocketUpgrade(request: ParsedRequest): boolean {
  return (
    request.headers.upgrade?.toLowerCase() === 'websocket' &&
    request.headers['sec-websocket-key'] !== undefined
  );
}

function parseRange(
  header: string | undefined,
  total: number,
): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return 'invalid';
  const startText = match[1] ?? '';
  const endText = match[2] ?? '';
  if (startText === '' && endText === '') return 'invalid';

  let start: number;
  let end: number;
  if (startText === '') {
    const suffix = Number(endText);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(startText);
    end = endText === '' ? total - 1 : Number(endText);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 'invalid';
  if (start < 0 || start >= total || end < start) return 'invalid';
  return { start, end: Math.min(end, total - 1) };
}

function writeRaw(socket: Socket, text: string): void {
  try {
    socket.write(Buffer.from(text, 'utf8'));
  } catch {
    socket.destroy();
  }
}

function writeResponse(
  socket: Socket,
  status: number,
  statusText: string,
  contentType: string,
  body: Buffer,
): void {
  const headers = [
    `HTTP/1.1 ${status} ${statusText}`,
    `Content-Type: ${contentType}`,
    `Content-Length: ${body.length}`,
    'Access-Control-Allow-Origin: *',
    'Cache-Control: no-store',
    'Connection: close',
    '',
    '',
  ].join('\r\n');
  try {
    socket.end(Buffer.concat([Buffer.from(headers, 'ascii'), body]));
  } catch {
    socket.destroy();
  }
}

function writeJson(socket: Socket, status: number, value: unknown): void {
  const statusText =
    status === 200 ? 'OK' : status === 404 ? 'Not Found' : status === 405 ? 'Method Not Allowed' : 'Error';
  writeResponse(
    socket,
    status,
    statusText,
    'application/json; charset=utf-8',
    Buffer.from(JSON.stringify(value), 'utf8'),
  );
}

type SocketEncoding = 'utf8' | 'base64' | 'ascii';

/** Wrap native bytes without copying when they already live in an ArrayBuffer. */
function bytesToBuffer(bytes: Uint8Array): Buffer {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes.buffer instanceof ArrayBuffer) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return Buffer.from(bytes);
}

/**
 * Per-response socket writer. Listens for error/close once instead of adding
 * and removing listeners for every chunk, resolves all pending write promises
 * on failure, and lets the stream keep a bounded number of native writes in
 * flight (react-native-tcp-socket serializes writes per socket on an executor).
 */
class SocketWriter {
  private readonly socket: Socket;
  private readonly pending = new Set<() => void>();
  private failed = false;
  private disposed = false;
  private readonly onError = () => this.abort();
  private readonly onClose = () => this.abort();

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  get isAborted(): boolean {
    return this.failed;
  }

  write(data: Buffer | string, encoding?: SocketEncoding): Promise<boolean> {
    if (this.failed || this.disposed) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const abort = () => finish(false);
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.pending.delete(abort);
        resolve(ok);
      };
      this.pending.add(abort);
      try {
        const callback = (error?: Error) => {
          if (error) {
            finish(false);
            // A failed native write means the response is unusable. Abort all
            // other in-flight writes so no promise waits on a callback that
            // may never arrive.
            this.abort();
            return;
          }
          finish(!this.failed);
        };
        if (encoding) this.socket.write(data, encoding, callback);
        else this.socket.write(data, 'utf8', callback);
      } catch {
        finish(false);
        this.abort();
      }
    });
  }

  abort(): void {
    if (this.failed) return;
    this.failed = true;
    for (const finish of [...this.pending]) finish();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
    this.abort();
  }
}

/** Reads a byte range from a local file as base64. Injectable for tests. */
export async function readFileChunk(
  uri: string,
  position: number,
  length: number,
): Promise<string> {
  if (Platform.OS === 'web') {
    const response = await fetch(uri, {
      headers: { Range: `bytes=${position}-${position + length - 1}` },
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.toString('base64');
  }
  // Imported lazily so the pure protocol helpers remain loadable in tests.
  const FileSystem = await loadLegacyFileSystem();
  return FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
    position,
    length,
  });
}

function renderJoinPage(summary: SessionSummary): string {
  const name = escapeHtml(summary.hostName);
  const title = summary.track ? escapeHtml(summary.track.title) : 'Nothing queued yet';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JamSync · ${name}</title>
<style>
body{margin:0;background:#08090a;color:#f6f5ef;font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}
main{max-width:420px;padding:32px}h1{font-size:40px;line-height:1.05;margin:0 0 12px;letter-spacing:-.03em}
p{color:#9a9d97}a{color:#d6ff3f}.tag{display:inline-block;border:1px solid #2a2d33;border-radius:999px;padding:6px 12px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#d6ff3f}
</style></head><body><main><span class="tag">JamSync session</span><h1>${title}</h1>
<p><strong>${name}</strong> is hosting. Open JamSync on your phone and join from the nearby list, or scan the host's QR code.</p>
<p>Session <code>${escapeHtml(summary.id)}</code></p></main></body></html>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

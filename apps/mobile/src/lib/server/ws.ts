import { Buffer } from 'buffer';
import { sha1 } from 'js-sha1';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = {
  continuation: 0x0,
  text: 0x1,
  binary: 0x2,
  close: 0x8,
  ping: 0x9,
  pong: 0xa,
} as const;

/**
 * A view of `buf` that is still a Buffer. Hermes can return a plain Uint8Array
 * from Buffer#subarray, whose toString() gives "71,69,84" instead of "GET".
 */
export function view(buf: Buffer, start = 0, end = buf.length): Buffer {
  const from = Math.max(0, Math.min(start, buf.length));
  const to = Math.max(from, Math.min(end, buf.length));
  return Buffer.from(buf.buffer as ArrayBuffer, buf.byteOffset + from, to - from);
}

export interface WsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

/** Sec-WebSocket-Accept value for a client's Sec-WebSocket-Key. */
export function acceptKey(clientKey: string): string {
  const digestHex = sha1(`${clientKey.trim()}${WS_GUID}`);
  return Buffer.from(digestHex, 'hex').toString('base64');
}

export function encodeFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const length = payload.length;
  let header: Buffer;

  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    // Payloads are capped well below 2^32, so the high word is always zero.
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(length, 6);
  }

  header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  return Buffer.concat([header, payload]);
}

export function encodeText(text: string): Buffer {
  return encodeFrame(OPCODE.text, Buffer.from(text, 'utf8'));
}

export function encodeClose(code = 1000, reason = ''): Buffer {
  const reasonBytes = Buffer.from(reason, 'utf8');
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  return encodeFrame(OPCODE.close, payload);
}

export interface DecodeResult {
  frames: WsFrame[];
  rest: Buffer;
  error?: string;
}

/**
 * Incremental WebSocket frame decoder. Client frames must be masked; this is
 * enforced by RFC 6455 and keeps the parser honest.
 */
export function decodeFrames(input: Buffer | Uint8Array): DecodeResult {
  let buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const frames: WsFrame[] = [];

  while (buffer.length >= 2) {
    const first = buffer[0] as number;
    const second = buffer[1] as number;
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (buffer.length < offset + 2) break;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) break;
      const high = buffer.readUInt32BE(offset);
      const low = buffer.readUInt32BE(offset + 4);
      if (high !== 0) {
        return { frames, rest: Buffer.alloc(0), error: 'Frame too large' };
      }
      length = low;
      offset += 8;
    }

    if (length > 1_048_576) {
      return { frames, rest: Buffer.alloc(0), error: 'Frame too large' };
    }

    if (!masked) {
      return { frames, rest: Buffer.alloc(0), error: 'Client frame must be masked' };
    }

    if (buffer.length < offset + 4 + length) break;
    const mask = view(buffer, offset, offset + 4);
    offset += 4;
    const payload = Buffer.alloc(length);
    for (let index = 0; index < length; index += 1) {
      payload[index] = (buffer[offset + index] as number) ^ (mask[index % 4] as number);
    }
    offset += length;

    frames.push({ fin, opcode, payload });
    buffer = view(buffer, offset);
  }

  return { frames, rest: Buffer.from(buffer) };
}

export interface WsHandlers {
  onText: (text: string) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (message: string) => void;
}

type WsEncoding = 'utf8' | 'base64' | 'ascii';

export interface WsSendable {
  write(data: string | Buffer | Uint8Array, encoding?: WsEncoding, cb?: (err?: Error) => void): boolean;
  end(data?: string | Buffer | Uint8Array, encoding?: WsEncoding): unknown;
  destroy(): unknown;
  on(event: 'drain' | 'close' | 'error', listener: (...args: never[]) => void): unknown;
}

/**
 * Server-side WebSocket session over an already-upgraded TCP socket.
 * Handles fragmentation, ping/pong and close.
 */
export class WsConnection {
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode: number | null = null;
  private closed = false;
  private readonly socket: WsSendable;
  private readonly handlers: WsHandlers;

  constructor(socket: WsSendable, handlers: WsHandlers) {
    this.socket = socket;
    this.handlers = handlers;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  feed(chunk: Buffer | Uint8Array | string): void {
    if (this.closed) return;
    const bytes =
      typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : Buffer.from(chunk);
    this.buffer = Buffer.concat([this.buffer, bytes]);

    const result = decodeFrames(this.buffer);
    this.buffer = result.rest;
    if (result.error) {
      this.handlers.onError?.(result.error);
      this.close(1002, result.error);
      return;
    }

    for (const frame of result.frames) {
      this.handleFrame(frame);
      if (this.closed) return;
    }
  }

  private handleFrame(frame: WsFrame): void {
    switch (frame.opcode) {
      case OPCODE.text:
      case OPCODE.binary:
        if (frame.fin) {
          if (frame.opcode === OPCODE.text) this.handlers.onText(frame.payload.toString('utf8'));
          return;
        }
        this.fragmentOpcode = frame.opcode;
        this.fragments = [frame.payload];
        return;
      case OPCODE.continuation: {
        if (this.fragmentOpcode === null) return;
        this.fragments.push(frame.payload);
        if (!frame.fin) return;
        const payload = Buffer.concat(this.fragments);
        const opcode = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = null;
        if (opcode === OPCODE.text) this.handlers.onText(payload.toString('utf8'));
        return;
      }
      case OPCODE.ping:
        this.sendFrame(OPCODE.pong, frame.payload);
        return;
      case OPCODE.pong:
        return;
      case OPCODE.close: {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
        const reason =
          frame.payload.length > 2 ? view(frame.payload, 2).toString('utf8') : '';
        this.sendFrame(OPCODE.close, view(frame.payload, 0, 2));
        this.closed = true;
        this.handlers.onClose?.(code, reason);
        return;
      }
      default:
        this.close(1002, 'Unsupported opcode');
    }
  }

  sendText(text: string): void {
    if (this.closed) return;
    this.sendFrame(OPCODE.text, Buffer.from(text, 'utf8'));
  }

  ping(payload: Buffer = Buffer.alloc(0)): void {
    if (this.closed) return;
    this.sendFrame(OPCODE.ping, payload);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.sendFrame(OPCODE.close, encodeClosePayload(code, reason));
    try {
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
    this.handlers.onClose?.(code, reason);
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    const frame = encodeFrame(opcode, payload);
    try {
      const flushed = this.socket.write(frame);
      if (!flushed) {
        // The native socket buffers internally; a failed write surfaces via error.
      }
    } catch {
      // Socket already gone.
    }
  }
}

function encodeClosePayload(code: number, reason: string): Buffer {
  const reasonBytes = view(Buffer.from(reason, 'utf8'), 0, 123);
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  return payload;
}

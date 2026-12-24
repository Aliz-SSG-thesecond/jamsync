import { Buffer } from 'buffer';
import { describe, expect, it } from 'vitest';

import {
  OPCODE,
  decodeFrames,
  encodeClose,
  view,
  WsConnection,
  type WsSendable,
} from '../src/lib/server/ws';

function maskedFrame(opcode: number, body: Buffer, fin = true): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  const length = body.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | length;
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(length, 6);
  }
  header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const frame = Buffer.alloc(header.length + 4 + length);
  header.copy(frame, 0);
  mask.copy(frame, header.length);
  for (let index = 0; index < length; index += 1) {
    frame[header.length + 4 + index] =
      (body[index] as number) ^ (mask[index % 4] as number);
  }
  return frame;
}

function maskedClientFrame(payload: string): Buffer {
  return maskedFrame(OPCODE.text, Buffer.from(payload, 'utf8'));
}

function maskedCloseFrame(code: number, reason: string): Buffer {
  const reasonBytes = Buffer.from(reason, 'utf8');
  const body = Buffer.alloc(2 + reasonBytes.length);
  body.writeUInt16BE(code, 0);
  reasonBytes.copy(body, 2);
  return maskedFrame(OPCODE.close, body);
}

function collectingSocket(sent: Buffer[]): WsSendable {
  return {
    write(data) {
      sent.push(Buffer.isBuffer(data) ? data : Buffer.from(data as Buffer));
      return true;
    },
    end() {},
    destroy() {},
    on() {},
  };
}

/**
 * Hermes returns a plain Uint8Array from Buffer#subarray. Simulate that so
 * decoding paths that assume a real Buffer fail here.
 */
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

describe('Buffer views', () => {
  it('view returns a real Buffer over the requested range', () => {
    const source = Buffer.from('GET /session HTTP/1.1', 'utf8');
    const slice = view(source, 0, 3);
    expect(Buffer.isBuffer(slice)).toBe(true);
    expect(slice.toString('utf8')).toBe('GET');
    expect(view(source, 100).length).toBe(0);
    expect(view(source, -5, 3).toString('utf8')).toBe('GET');
  });
});

describe('decodeFrames', () => {
  it('decodes a masked client frame as text', () => {
    const decoded = decodeFrames(maskedClientFrame('{"type":"hello"}'));
    expect(decoded.error).toBeUndefined();
    expect(decoded.frames).toHaveLength(1);
    expect(decoded.frames[0]?.payload.toString('utf8')).toBe('{"type":"hello"}');
    expect(decoded.rest.length).toBe(0);
  });

  it('survives Buffer#subarray returning a plain Uint8Array (Hermes)', () => {
    withPlainSubarray(() => {
      const decoded = decodeFrames(maskedClientFrame('GET /session'));
      expect(decoded.error).toBeUndefined();
      expect(decoded.frames).toHaveLength(1);
      expect(Buffer.isBuffer(decoded.frames[0]?.payload)).toBe(true);
      expect(decoded.frames[0]?.payload.toString('utf8')).toBe('GET /session');
      expect(decoded.rest.length).toBe(0);
    });
  });

  it('decodes two frames from a single chunk', () => {
    const decoded = decodeFrames(
      Buffer.concat([maskedClientFrame('first'), maskedClientFrame('second')]),
    );
    expect(decoded.frames).toHaveLength(2);
    expect(decoded.frames.map((frame) => frame.payload.toString('utf8'))).toEqual([
      'first',
      'second',
    ]);
    expect(decoded.rest.length).toBe(0);
  });
});

describe('WsConnection', () => {
  it('handles close frames', () => {
    const close = encodeClose(1000, 'left');
    expect(close[0]).toBe(0x80 | OPCODE.close);
    const payload = Buffer.from(close).subarray(2);
    expect(payload.readUInt16BE(0)).toBe(1000);
    expect(payload.subarray(2).toString('utf8')).toBe('left');

    const sent: Buffer[] = [];
    let closed: { code: number; reason: string } | null = null;
    const connection = new WsConnection(collectingSocket(sent), {
      onText: () => undefined,
      onClose: (code, reason) => {
        closed = { code, reason };
      },
    });
    connection.feed(maskedCloseFrame(1000, 'left'));
    expect(closed).toEqual({ code: 1000, reason: 'left' });
    expect(connection.isClosed).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[0]).toBe(0x80 | OPCODE.close);
  });

  it('decodes the close reason when Buffer#subarray returns a Uint8Array', () => {
    withPlainSubarray(() => {
      const sent: Buffer[] = [];
      let closed: { code: number; reason: string } | null = null;
      const connection = new WsConnection(collectingSocket(sent), {
        onText: () => undefined,
        onClose: (code, reason) => {
          closed = { code, reason };
        },
      });
      connection.feed(maskedCloseFrame(1000, 'left'));
      expect(closed).toEqual({ code: 1000, reason: 'left' });
      expect(connection.isClosed).toBe(true);
      expect(sent).toHaveLength(1);
    });
  });

  it('truncates long close reasons when Buffer#subarray returns a Uint8Array', () => {
    withPlainSubarray(() => {
      const sent: Buffer[] = [];
      const connection = new WsConnection(collectingSocket(sent), {
        onText: () => undefined,
      });
      expect(() => connection.close(1000, 'x'.repeat(200))).not.toThrow();
      const frame = sent[0];
      expect(frame).toBeDefined();
      expect(frame?.[0]).toBe(0x80 | OPCODE.close);
      expect(frame?.length).toBe(2 + 2 + 123);
      expect(view(frame as Buffer, 4).toString('utf8')).toBe('x'.repeat(123));
    });
  });

  it('decodes two frames in one chunk when Buffer#subarray returns a Uint8Array', () => {
    withPlainSubarray(() => {
      const texts: string[] = [];
      const connection = new WsConnection(collectingSocket([]), {
        onText: (text) => texts.push(text),
      });
      const long = 'b'.repeat(200);
      connection.feed(Buffer.concat([maskedClientFrame('a'), maskedClientFrame(long)]));
      expect(texts).toEqual(['a', long]);
    });
  });
});

import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  encodeMessage,
  parseClientMessage,
  parseJoinPayload,
  parseServerMessage,
  sessionDescriptorSchema,
  type PingMessage,
} from '../src/protocol';

const ping: PingMessage = {
  v: PROTOCOL_VERSION,
  type: 'ping',
  id: 'p1',
  t0: 1_000,
};

describe('wire protocol', () => {
  it('accepts a valid client message', () => {
    expect(parseClientMessage(ping).ok).toBe(true);
  });

  it('rejects a mismatched protocol version', () => {
    expect(parseClientMessage({ ...ping, v: 2 }).ok).toBe(false);
  });

  it('rejects malformed messages', () => {
    expect(parseClientMessage({ ...ping, t0: 'soon' }).ok).toBe(false);
    expect(parseClientMessage({ type: 'ping' }).ok).toBe(false);
  });

  it('validates a server state message', () => {
    const result = parseServerMessage({
      v: 1,
      type: 'state',
      serverNow: 10,
      reason: 'play',
      track: null,
      state: null,
    });
    expect(result.ok).toBe(true);
  });

  it('round-trips through JSON', () => {
    const encoded = encodeMessage(ping);
    expect(parseClientMessage(JSON.parse(encoded))).toEqual({ ok: true, value: ping });
  });
});

describe('parseJoinPayload', () => {
  it('reads a jamsync deep link', () => {
    expect(
      parseJoinPayload('jamsync://192.168.1.8:8765?session=s1&token=abc&name=Ada'),
    ).toMatchObject({
      host: '192.168.1.8',
      port: 8765,
      sessionId: 's1',
      token: 'abc',
      name: 'Ada',
    });
  });

  it('reads the JSON QR payload', () => {
    expect(
      parseJoinPayload(
        JSON.stringify({ v: 1, host: '10.0.0.2', port: 4000, sessionId: 's2' }),
      ),
    ).toMatchObject({ host: '10.0.0.2', port: 4000, sessionId: 's2' });
  });

  it('rejects junk', () => {
    expect(parseJoinPayload('hello')).toBeNull();
    expect(parseJoinPayload('jamsync://host')).toBeNull();
  });
});

describe('sessionDescriptorSchema', () => {
  const track = {
    id: 'a'.repeat(64),
    title: 'Night Drive',
    artist: 'Ada',
    album: '',
    durationMs: 180_000,
    mimeType: 'audio/mpeg',
    sizeBytes: 4_000_000,
    sha256: 'a'.repeat(64),
    artworkColor: '#D6FF3F',
    addedAt: 1,
  };

  it('accepts the HTTP session descriptor with an anchor', () => {
    const parsed = sessionDescriptorSchema.safeParse({
      v: 1,
      id: 's1',
      hostName: 'Ada',
      port: 8765,
      track,
      startedAt: 1,
      guestCount: 2,
      token: 'abc',
      state: { trackId: track.id, positionMs: 10, rate: 1, epochMs: 5, playing: true },
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects a descriptor without a state field or wrong version', () => {
    const base = {
      v: 1,
      id: 's1',
      hostName: 'Ada',
      port: 8765,
      track: null,
      startedAt: 1,
      guestCount: 0,
    };
    expect(sessionDescriptorSchema.safeParse(base).success).toBe(false);
    expect(
      sessionDescriptorSchema.safeParse({ ...base, v: 2, state: null }).success,
    ).toBe(false);
  });
});

import { z } from 'zod';

/** Bumped whenever a wire-compatible change is made. */
export const PROTOCOL_VERSION = 1 as const;

export const protocolVersionSchema = z.literal(PROTOCOL_VERSION);

const hexColor = z
  .string()
  .regex(/^#[0-9a-f]{6}$/i, 'Expected a six-digit hex color');

export const trackSchema = z.object({
  /** Content hash is the identity. Two copies of the same file are one track. */
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  artist: z.string().max(240).default(''),
  album: z.string().max(240).default(''),
  durationMs: z.number().int().nonnegative(),
  mimeType: z.string().min(1).max(120),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i, 'Expected a SHA-256 hex digest'),
  artworkColor: hexColor.default('#D6FF3F'),
  addedAt: z.number().int().nonnegative().default(0),
});

export type Track = z.infer<typeof trackSchema>;

export const playbackStateSchema = z.object({
  trackId: z.string().min(1),
  /** Position at epochMs, in milliseconds. */
  positionMs: z.number().finite().nonnegative(),
  /** Host playback rate. 1 is normal. */
  rate: z.number().finite().positive().max(4),
  /** Host wall-clock time (Date.now) at which positionMs was captured. */
  epochMs: z.number().finite().nonnegative(),
  playing: z.boolean(),
});

export type PlaybackState = z.infer<typeof playbackStateSchema>;

export const sessionSummarySchema = z.object({
  v: protocolVersionSchema,
  id: z.string().min(1),
  hostName: z.string().min(1).max(80),
  port: z.number().int().positive().max(65535),
  track: trackSchema.nullable(),
  startedAt: z.number().int().nonnegative(),
  guestCount: z.number().int().nonnegative(),
  /** Optional bearer token embedded in the QR code. */
  token: z.string().optional(),
});

export type SessionSummary = z.infer<typeof sessionSummarySchema>;

/** `GET /session` response: the room summary plus the current host anchor. */
export const sessionDescriptorSchema = sessionSummarySchema.extend({
  state: playbackStateSchema.nullable(),
});

export type SessionDescriptor = z.infer<typeof sessionDescriptorSchema>;


export const guestSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1).max(80),
  joinedAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative(),
});

export type Guest = z.infer<typeof guestSchema>;

export const resyncReasonSchema = z.enum([
  'start',
  'foreground',
  'network',
  'reconnect',
  'manual',
  'drift',
]);

export type ResyncReason = z.infer<typeof resyncReasonSchema>;

export const hostChangeReasonSchema = z.enum([
  'tick',
  'play',
  'pause',
  'seek',
  'track',
  'resync',
  'queue',
]);

export type HostChangeReason = z.infer<typeof hostChangeReasonSchema>;

const envelope = {
  v: protocolVersionSchema,
};

/**
 * Lightweight host library manifest (`GET /manifest`). Only identity and
 * transfer facts live here — guests compare SHA-256 digests against their own
 * SQLite library before deciding what to fetch. Filenames are deliberately
 * absent: they are never used to match tracks.
 */
export const manifestTrackSchema = z.object({
  id: z.string().min(1).max(128),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i, 'Expected a SHA-256 hex digest'),
  sizeBytes: z.number().int().nonnegative(),
  mimeType: z.string().min(1).max(120),
  durationMs: z.number().int().nonnegative(),
});

export type ManifestTrack = z.infer<typeof manifestTrackSchema>;

export const libraryManifestSchema = z.object({
  ...envelope,
  sessionId: z.string().min(1),
  tracks: z.array(manifestTrackSchema),
});

export type LibraryManifest = z.infer<typeof libraryManifestSchema>;

/* -------------------------------------------------------------------------- */
/* Client -> host                                                             */
/* -------------------------------------------------------------------------- */

export const helloMessageSchema = z.object({
  ...envelope,
  type: z.literal('hello'),
  sessionId: z.string().min(1),
  guestId: z.string().min(1).max(80),
  displayName: z.string().min(1).max(80),
  token: z.string().optional(),
});

export const pingMessageSchema = z.object({
  ...envelope,
  type: z.literal('ping'),
  id: z.string().min(1).max(80),
  /** Client clock at send. */
  t0: z.number().finite().nonnegative(),
});

export const resyncMessageSchema = z.object({
  ...envelope,
  type: z.literal('resync'),
  reason: resyncReasonSchema,
});

export const suggestMessageSchema = z.object({
  ...envelope,
  type: z.literal('suggest'),
  trackId: z.string().min(1).max(128),
});

export const leaveMessageSchema = z.object({
  ...envelope,
  type: z.literal('leave'),
});

export const clientMessageSchema = z.discriminatedUnion('type', [
  helloMessageSchema,
  pingMessageSchema,
  resyncMessageSchema,
  suggestMessageSchema,
  leaveMessageSchema,
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type HelloMessage = z.infer<typeof helloMessageSchema>;
export type PingMessage = z.infer<typeof pingMessageSchema>;
export type ResyncMessage = z.infer<typeof resyncMessageSchema>;
export type SuggestMessage = z.infer<typeof suggestMessageSchema>;
export type LeaveMessage = z.infer<typeof leaveMessageSchema>;

/* -------------------------------------------------------------------------- */
/* Host -> client                                                             */
/* -------------------------------------------------------------------------- */

export const welcomeMessageSchema = z.object({
  ...envelope,
  type: z.literal('welcome'),
  sessionId: z.string().min(1),
  hostName: z.string().min(1).max(80),
  serverNow: z.number().finite().nonnegative(),
  track: trackSchema.nullable(),
  state: playbackStateSchema.nullable(),
  guests: z.array(guestSchema),
});

export const pongMessageSchema = z.object({
  ...envelope,
  type: z.literal('pong'),
  id: z.string().min(1).max(80),
  /** Echo of the client send time. */
  t0: z.number().finite().nonnegative(),
  /** Host receive time. */
  t1: z.number().finite().nonnegative(),
  /** Host send time. */
  t2: z.number().finite().nonnegative(),
});

export const stateMessageSchema = z.object({
  ...envelope,
  type: z.literal('state'),
  serverNow: z.number().finite().nonnegative(),
  track: trackSchema.nullable(),
  state: playbackStateSchema.nullable(),
  reason: hostChangeReasonSchema,
});

export const queueMessageSchema = z.object({
  ...envelope,
  type: z.literal('queue'),
  tracks: z.array(trackSchema),
  currentTrackId: z.string().nullable(),
});

export const guestsMessageSchema = z.object({
  ...envelope,
  type: z.literal('guests'),
  guests: z.array(guestSchema),
});

export const suggestAckMessageSchema = z.object({
  ...envelope,
  type: z.literal('suggest_ack'),
  trackId: z.string().min(1).max(128),
  accepted: z.boolean(),
  reason: z.string().optional(),
});

export const sessionEndMessageSchema = z.object({
  ...envelope,
  type: z.literal('session_end'),
  reason: z.enum(['host_left', 'ended']),
});

export const errorMessageSchema = z.object({
  ...envelope,
  type: z.literal('error'),
  code: z.enum([
    'bad_message',
    'wrong_session',
    'unauthorized',
    'unknown_track',
    'internal',
  ]),
  message: z.string(),
});

export const serverMessageSchema = z.discriminatedUnion('type', [
  welcomeMessageSchema,
  pongMessageSchema,
  stateMessageSchema,
  queueMessageSchema,
  guestsMessageSchema,
  suggestAckMessageSchema,
  sessionEndMessageSchema,
  errorMessageSchema,
]);

export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type WelcomeMessage = z.infer<typeof welcomeMessageSchema>;
export type PongMessage = z.infer<typeof pongMessageSchema>;
export type StateMessage = z.infer<typeof stateMessageSchema>;
export type QueueMessage = z.infer<typeof queueMessageSchema>;
export type GuestsMessage = z.infer<typeof guestsMessageSchema>;
export type SuggestAckMessage = z.infer<typeof suggestAckMessageSchema>;
export type SessionEndMessage = z.infer<typeof sessionEndMessageSchema>;
export type ErrorMessage = z.infer<typeof errorMessageSchema>;

/* -------------------------------------------------------------------------- */
/* Parsers                                                                    */
/* -------------------------------------------------------------------------- */

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export function parseClientMessage(input: unknown): ParseResult<ClientMessage> {
  const result = clientMessageSchema.safeParse(input);
  if (!result.success) {
    return { ok: false, error: z.prettifyError(result.error) };
  }
  return { ok: true, value: result.data };
}

export function parseServerMessage(input: unknown): ParseResult<ServerMessage> {
  const result = serverMessageSchema.safeParse(input);
  if (!result.success) {
    return { ok: false, error: z.prettifyError(result.error) };
  }
  return { ok: true, value: result.data };
}

export function parseJson(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return null;
  }
}

export function encodeMessage(message: ClientMessage | ServerMessage): string {
  return JSON.stringify(message);
}

/** Parse a QR/manual join link into a host endpoint. */
export const joinPayloadSchema = z.object({
  v: z.literal(1).default(1),
  host: z.string().min(1),
  port: z.number().int().positive().max(65535),
  sessionId: z.string().min(1),
  token: z.string().optional(),
  name: z.string().optional(),
});

export type JoinPayload = z.infer<typeof joinPayloadSchema>;

export function parseJoinPayload(raw: string): JoinPayload | null {
  const text = raw.trim();
  if (!text) return null;

  // Accept a bare URL as well as the JSON payload we put in the QR code.
  try {
    const url = new URL(text);
    if (url.protocol === 'jamsync:') {
      const host = url.hostname || url.searchParams.get('host');
      const port = Number(url.port || url.searchParams.get('port') || 0);
      const sessionId = url.searchParams.get('session') ?? '';
      if (!host || !port || !sessionId) return null;
      return {
        v: 1,
        host,
        port,
        sessionId,
        token: url.searchParams.get('token') ?? undefined,
        name: url.searchParams.get('name') ?? undefined,
      };
    }
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      const sessionId = url.searchParams.get('session') ?? '';
      if (!sessionId) return null;
      return {
        v: 1,
        host: url.hostname,
        port,
        sessionId,
        token: url.searchParams.get('token') ?? undefined,
        name: url.searchParams.get('name') ?? undefined,
      };
    }
  } catch {
    // Not a URL; try JSON below.
  }

  try {
    const parsed = joinPayloadSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

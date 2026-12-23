# `@jamsync/core`

Transport-agnostic protocol and playback-sync engine for JamSync. Zero React Native or DOM dependencies — just `zod`. Use it from the mobile app, a Node test harness, or another transport (for example CineSync).

```bash
npm install @jamsync/core
```

## What's inside

| Module | Exports | Purpose |
| --- | --- | --- |
| `protocol` | `PROTOCOL_VERSION`, all zod schemas (`clientMessageSchema`, `serverMessageSchema`, `trackSchema`, `playbackStateSchema`, …), `parseClientMessage`, `parseServerMessage`, `parseJson`, `encodeMessage`, `parseJoinPayload`, `sessionDescriptorSchema` | Every wire message is `{ v: 1, type, ... }`, validated with zod. `encodeMessage` validates before serialising. |
| `clock` | `sampleOffset`, `estimateOffset`, `median`, `ClockSynchronizer`, `DEFAULT_MAX_SAMPLES` | NTP-style offset estimation. Median of up to 8 samples with MAD outlier rejection; `ClockSynchronizer.add()` returns `{ offsetMs, rttMs, samples, jitterMs, confident }` (with `confident: true` once ≥ 4 samples agree). |
| `sync` | `SYNC`, `positionAtHostTime`, `planDriftCorrection`, `SyncController` | Drift policy and stateful guest controller. |
| `host` | `HostPlayback`, `formatTime`, `formatTimeLong`, `formatBytes`, `makeId`, `clamp` | Host-authoritative anchor + optional queue. |

## Host side

```ts
import { HostPlayback } from '@jamsync/core';

const playback = new HostPlayback(); // inject a clock with new HostPlayback(() => now)
playback.load(track, { autoplay: false });
playback.addToQueue(otherTrack);

playback.play();
playback.seek(42_000);
const { track, state, queue } = playback.snapshot();
// state = { trackId, positionMs, rate, epochMs, playing }

// Broadcast this anchor whenever it changes (play/pause/seek/track). Guests
// extrapolate from `positionMs + (hostNow - epochMs) * rate`.
```

`state()` clamps to the track duration, so a phone that slept for ten minutes computes the right position the moment it wakes. `next({ autoplay })` moves to the next queued track or pauses at the end of the queue.

## Guest side

```ts
import { ClockSynchronizer, SyncController } from '@jamsync/core';

const clock = new ClockSynchronizer(8);

// On each pong: { id, t0, t1, t2 } with t3 = Date.now() locally
const estimate = clock.add({ t0, t1, t2, t3: Date.now() });
if (estimate) controller.setClock(estimate.offsetMs, estimate.rttMs);

const controller = new SyncController({
  durationMs: track.durationMs,
  onSeek: (positionMs) => player.seekTo(positionMs / 1000),
  onRate: (rate) => player.setPlaybackRate(rate, 'medium'),
  onChange: (snapshot) => render(snapshot.status, snapshot.driftMs),
});

// On host state messages
controller.setHostState(state);          // transport change: play/pause/seek/track
controller.setAnchor(softRefreshedState); // soft refresh: update anchor, keep corrections
controller.forceResync('foreground', player.currentTime * 1000); // start, foreground, network, reconnect, manual

// Every ~1500 ms (SYNC.checkIntervalMs)
controller.tick(player.currentTime * 1000);
```

### Rules enforced by `planDriftCorrection` / `SyncController`

- `< 40 ms` (`SYNC.deadbandMs`): nothing.
- `40–250 ms`: nudge rate by `±0.03` (`SYNC.maxRateDelta`) relative to the host rate, restoring it below `15 ms` or after `7 s`.
- `> 250 ms` (`SYNC.hardSeekMs`): hard seek to `positionAtHostTime(state, localNow + offsetMs)`.
- Forced resync: always hard seek, except inside the final `2000 ms` (`SYNC.endGuardMs`), where no seek is ever performed.
- Paused host: no drift actions; the guest simply follows play/pause/seek events.

## Wire messages (v1)

Client → host: `hello`, `ping`, `resync`, `suggest`, `leave`.
Host → client: `welcome`, `pong`, `state`, `queue`, `guests`, `suggest_ack`, `session_end`, `error`.

```ts
import { parseClientMessage, encodeMessage, PROTOCOL_VERSION } from '@jamsync/core';

const parsed = parseClientMessage(JSON.parse(raw));
if (parsed.ok) {
  // parsed.value is a discriminated union on `type`
}

const text = encodeMessage({ v: PROTOCOL_VERSION, type: 'resync', reason: 'foreground' });
```

Join payloads (`parseJoinPayload`) accept a JSON QR payload, a `jamsync://host:port?session=…` URL or an `http://host:port/?session=…` URL.

## Build & test

```bash
npm run typecheck
npm test
npm run build
```

`dist/` is compiled as CommonJS with declarations so it works from both `require()` and ESM `import` in Node, while React Native/Metro consumers use the `react-native` condition pointing at `src/index.ts`. The package declares `sideEffects: false` and ships `dist`, `src` and this README.

## Notes

- The session token is an anti-stale-room nonce, not an authentication mechanism. Pair JamSync with a trusted LAN.
- All timing uses `epochMs` anchors and the receiver's local clock plus the estimated offset; there is no shared wall clock and no server.

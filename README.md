# JamSync

**Same track. Same beat.** JamSync lets a host phone play a song from its own library and have friends on the same Wi-Fi hear it at the same moment — no internet, no account, no cloud.

One phone hosts: it runs a tiny HTTP + WebSocket server on the LAN. Guests discover it with mDNS/Bonjour or scan a QR code, download the audio file over Wi-Fi, play it through their own native audio stack, and keep themselves lined up with the host over a lightweight control channel.

This repository is an npm-workspaces monorepo:

| Workspace | Package | What it is |
| --- | --- | --- |
| `packages/core` | `@jamsync/core` | Transport-agnostic wire protocol, clock estimation, sync algorithm and host anchor. No React Native dependencies; publishable to npm. |
| `apps/mobile` | `@jamsync/mobile` | Expo (iOS + Android) dev-client app: UI, native audio, SQLite library, embedded HTTP/WS server, mDNS discovery, QR scanning. |

## What works

- **Host mode** — embedded LAN HTTP + WebSocket server on the phone, mDNS/Bonjour advertisement, QR code and shareable `jamsync://` invite links, live guest list, searchable multi-select setup with an ordered shared queue, guest suggestions (only accepted if the host owns the same file).
- **Guest mode** — automatic nearby discovery, QR scan, manual `host:port` entry, recent-room rejoin, real Range-resumable `.part` downloads, local playback, clock sync, live sync status and per-queue-track readiness.
- **Library import** — multi-select audio picker on both platforms, recursive Android folder import via the Storage Access Framework (iOS uses multi-select; no folder picker), bounded 3-worker native single-pass copy+SHA-256 pipeline, duplicate detection by SHA-256 with staging cleanup, corruption-aware repair, cancellation/retry, staging files and cleanup of picker cache copies.
- **Prefetch policy** — configurable Off / Next song / Next 3 / Whole queue (default Next song), at most two background transfers, cancelled while the current track loads or when the queue/policy changes. Partial `.part` files survive cancellation.
- **Manifest sync** — host `GET /manifest` exposes only content SHA-256 identity and transfer facts (no filenames or titles); guests compare against SQLite by SHA-256 and prioritize current/upcoming missing tracks.
- **Sync** — host is always authoritative; guests estimate the host's clock from a burst of pings and correct drift with the rules below. Seeks are never performed in the final two seconds of a track.
- **Local library** — files are imported into app storage, SHA-256 fingerprinted (the hash is the track id), stored in SQLite with editable title/artist, and never uploaded anywhere except directly to guests in a session.
- **Ephemeral sessions** — ending or leaving the host screen broadcasts `session_end`, so every guest stops with a clear "The host left the session" message. Display names only; no accounts.

Non-goals for v1: remote/internet sessions, accounts, cloud storage, recommendations, video, Telegram, a web app, DRM.

## How it works

```
 Host phone                                     Guest phone
┌──────────────────────────┐   mDNS _jamsync._tcp   ┌──────────────────────────┐
│ JamSyncServer (TCP)      │◄───────────────────────│ discoverSessions()       │
│  GET /session            │                        │                          │
│  GET /track/:id (audio)  │─────── audio ─────────►│ expo-file-system         │
│  GET /ws  (WS upgrade)   │                        │ SQLite library           │
│                          │◄── hello / ping / ...──│                          │
│  HostPlayback (anchor)   │─── welcome/state/...──►│ ClockSynchronizer        │
│  expo-audio (speaker)    │                        │ SyncController           │
│                          │                        │ expo-audio (speaker)     │
└──────────────────────────┘                        └──────────────────────────┘
```

- **Audio never travels over the control channel.** The WebSocket only carries small JSON messages. The guest downloads the file once over HTTP, then plays its local copy.
- **Host anchor.** `HostPlayback` stores the authoritative position as an anchor `{ trackId, positionMs, rate, epochMs }`. Whenever the position is needed it computes `positionMs + (now - epochMs) * rate`. Pauses, seeks and track changes simply reset the anchor. The host broadcasts a fresh anchor on play, pause, seek, track change, resync and when it returns to the foreground.
- **Clock estimation.** The guest sends a burst of 8 pings ~130 ms apart. The host echoes `t1` (receive) and `t2` (send). From `t0..t3` the guest computes RTT and offset `((t1+t2)/2 - (t0+t3)/2)`. The estimator uses the median offset and discards outliers beyond 3.5× MAD; four good samples make the offset usable. An ongoing single ping every 12 s refreshes it quietly.
- **Every wire message is validated** with `zod` on both sides and carries `v: 1`. Unknown versions, malformed JSON, unknown types and extra invalid fields are rejected.

### Sync policy (`@jamsync/core/src/sync.ts`)

The guest ticks once per second using its own native player position; between ticks the native audio clock does the work.

| Condition | Action |
| --- | --- |
| Drift < 40 ms | Nothing. |
| 40–250 ms | Temporary rate nudge of ±0.03× (played to the guest only), restored when drift drops below 15 ms or after 7 s. |
| Drift > 250 ms | Hard seek to the host's extrapolated position. |
| Playback start, host pause/play, host seek, track change | Hard seek to the new anchor. |
| App foreground, network change, WebSocket reconnect, manual resync | Fresh ping burst, then hard seek. |
| Within final 2 s of the track | Never seek; let the track finish. |

The host is authoritative. Guests never send transport commands back.

### Wire protocol (`@jamsync/core/src/protocol.ts`)

Client → host: `hello`, `ping`, `resync`, `suggest`, `leave`.
Host → client: `welcome`, `pong`, `state`, `queue`, `guests`, `suggest_ack`, `session_end`, `error`.
HTTP: `GET /health`, `GET /session`, `GET /manifest`, `GET /track/:id` (supports `Range`), `GET /` (tiny info page).

Join payloads (QR / links) are validated by `parseJoinPayload`, which accepts JSON `{ v: 1, host, port, sessionId, name?, token? }`, `jamsync://host:port?session=...&token=...&name=...` and `http://host:port/?session=...`. The `GET /session` response is validated against `sessionDescriptorSchema` on the guest before it is trusted.

> The session token is a convenience nonce to avoid joining a stale room, not a security boundary. JamSync assumes a trusted local network. Audio is served unencrypted over the LAN by design.

**Anyone on the same local network can join.** There are no accounts, passwords or host approval prompts. The room token is shared through the host's QR code, invite link and mDNS record; any device that can reach the host's LAN address can use it to join and listen. Guests cannot control the host's transport.

## Getting started

Requirements: Node 20+ (tested on Node 24), npm 10+, JDK 17, Xcode for iOS and/or Android Studio + SDK for Android. You need physical devices to try host/guest together; simulators cannot form a real LAN pair.

```bash
npm install
npm run test         # @jamsync/core + @jamsync/mobile unit tests (Vitest)
npm run typecheck    # core + mobile TypeScript, strict mode
npm run lint         # expo lint (mobile)
```

### Run the mobile app (development build)

JamSync uses native modules that are not part of Expo Go (`react-native-tcp-socket`, `react-native-zeroconf`, `expo-audio`, `expo-camera`, `expo-sqlite`, the local `JamSyncFiles` import module under `modules/jamsync-files`, …), so it requires a development build / prebuild:

```bash
cd apps/mobile

# One-time native project generation (ios/ and android/ are gitignored)
npx expo prebuild

# iOS (Mac + Xcode)
npx expo run:ios --device

# Android (Android Studio / SDK installed)
npx expo run:android --device

# Then, for JS-only reloads during development
npm run start        # expo start --dev-client
```

`npx expo-doctor` and `npx expo export --platform ios --no-bytecode` are useful sanity checks without native toolchains.

### Fast edit loop (install the development build once)

The first native build installs the JamSync development build on the phone. After that, JS/TS changes do **not** need a native rebuild:

```bash
cd apps/mobile
npm start            # expo start --dev-client; open the installed app and just edit/reload
```

The installed dev build connects to Metro, so save-to-reload works normally. Re-run `npx expo run:android --device` / `npx expo run:ios --device` (or an EAS build) only when native dependencies, `app.json`, or native code change.

### Release builds

`apps/mobile/eas.json` holds the EAS profiles. Before using EAS, log in and initialize the project once (this adds `extra.eas.projectId` to `app.json`):

```bash
cd apps/mobile
npx eas-cli login
npx eas-cli init
npx eas-cli build --platform android --profile preview    # internal APK
npx eas-cli build --platform ios --profile preview        # requires Apple Developer signing
```

For a local Android release APK (debug-signed unless a real keystore is configured), use JDK 17 and install the SDK components required by React Native 0.88 / Expo 58 (`platforms;android-37.0`, `build-tools;37.0.0`, `build-tools;36.0.0`, `cmake;3.22.1`, `ndk;27.1.12297006`), then run:

```bash
cd apps/mobile
npx expo prebuild --platform android --clean --no-install
cd android
./gradlew assembleRelease
# -> app/build/outputs/apk/release/app-release.apk
```

#### Faster local test APK

Modern physical Android phones are arm64. For quick on-device testing, build only that ABI instead of compiling every architecture:

```bash
cd apps/mobile
npx expo prebuild --platform android --clean --no-install
cd android
./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
# or for a debug test build: ./gradlew assembleDebug -PreactNativeArchitectures=arm64-v8a
```

That flag is for local testing speed only; an arm64-only APK will not install on 32-bit or x86 emulators. Omit it (or use the release workflow / EAS profile) to produce the universal release APK for sharing.

The `withAndroidReleaseSigning` config plugin switches release builds to a real keystore when these environment variables are set; otherwise it falls back to the debug key so test APKs remain installable:

```bash
export JAMSYNC_ANDROID_KEYSTORE=/absolute/path/to/release.keystore
export JAMSYNC_ANDROID_KEYSTORE_PASSWORD=...
export JAMSYNC_ANDROID_KEY_ALIAS=...
export JAMSYNC_ANDROID_KEY_PASSWORD=...
```

To create a keystore (keep it out of git):

```bash
keytool -genkeypair -v -keystore release.keystore -alias jamsync \
  -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 release.keystore   # repository secret: ANDROID_KEYSTORE_BASE64
```

Pushing a `v*` or `jamsync-v*` tag runs `.github/workflows/release.yml`, which builds the signed APK when the repository secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` are present (otherwise it produces a debug-signed test APK) and attaches it plus a SHA-256 checksum to a GitHub Release.

### Try it with two phones

1. Put both phones on the same Wi-Fi network (or see hotspot notes below).
2. On phone A: **Library → Import audio → pick a song → tap it → Go live**.
3. On phone B: **Join a friend**. The room should appear from mDNS within a second or two. Otherwise tap the QR icon on phone B and scan phone A's QR code (top-right of the Live session screen), or enter the shown `ip:port` manually.
4. Phone B downloads the file, aligns its clock, then follows phone A. Press play on phone A; both speakers should be in step. Pause, seek and queue changes propagate instantly.

## Downloading, prefetching and manifests

- **Import path.** Each picked file is copied and fingerprinted in one native pass by the local `JamSyncFiles` Expo module (`modules/jamsync-files` on Android Kotlin and iOS Swift): the module opens `file://` or Android `content://`/SAF URIs, streams through a reused 256 KiB buffer into a unique `.importing` staging file, computes SHA-256 incrementally while writing, and returns only `{sha256, sizeBytes}` to JS. No audio bytes cross the React Native bridge during import; progress is delivered as throttled `importProgress` events (100 ms interval, clamped to 50 ms minimum) and cancellation uses `cancelAsync(operationId)`. The staging layer verifies the reported byte count, cleans partial `.importing` files on failure/cancel and reports meaningful errors for unavailable modules, unsupported providers or native read/write failures instead of falling back to `copyAsync` + rehashed staging. After the digest is known, a per-digest lock checks SQLite: verified same-size existing files return as duplicates and delete staging; missing or corrupted entries are repaired by promoting the already-hashed staging file; new files move into `jamsync/tracks/<sha256>.<ext>`. Replacing an existing destination moves it to a deterministic `.bak` sibling first, promotes the validated source, then deletes the backup; a failed move restores the backup, and startup reconciliation resolves interrupted backups. A duplicate therefore pays one temporary staging write that is removed, while a unique import avoids the old second read of the source. Imports insert with `durationMs = 0` immediately; duration probing runs later on a serialized background queue and updates SQLite/UI.
- **Resume path.** Downloads stream with `expo/fetch` into `jamsync/tracks/<sha256>.<ext>.part` using appending `expo-file-system` file handles. An interrupted transfer keeps its partial bytes; the next attempt sends `Range: bytes=<size>-`. HTTP 200 resets safely, HTTP 206 validates `Content-Range`, HTTP 416 restarts from zero, transient statuses/network errors retry with bounded backoff, aborts keep `.part`. When the installed `expo-file-system` exposes native `File.digest('SHA-256')` (present on Android via `MessageDigest` on an IO dispatcher and on iOS via CryptoKit), the sink writes only and computes the finished partial's digest in native code once at the end, avoiding per-chunk JS SHA-256 and avoiding any JavaScript read of a resumed prefix; if native digest is unavailable, fails or returns an invalid digest, the sink falls back to resuming with a sequential JS hash of the prefix plus incoming chunks. Either path rejects corruption before promotion, without a second JS verification read after download. Completion also reuses an already-complete `.part` without a network request. Only after a completed transfer passes byte-size and SHA-256 verification is the `.part` promoted to the final path and inserted into SQLite. Progress is throttled to 100 ms and reported from actual bytes, capped below 100% until promotion and insertion succeed. SQLite rows are the fast persistent cache check; an orphaned final file is re-verified before reuse (using native digest first when available).
- **Startup reconciliation.** Startup recovery resolves interrupted `.bak` promotions, removes abandoned `.importing` staging files only when they are not owned by an active in-process operation, keeps `.part` downloads resumable, and preserves all registered tracks. Unregistered final audio files are identified and left untouched rather than adopted heuristically: the managed filename contains only the digest and extension, so original title/artist/source metadata cannot be reconstructed safely without a durable metadata journal. Re-importing or re-downloading the same content repairs those paths.
- **Hybrid streaming decision.** Guest playback intentionally still starts only after a complete, verified local file is available. The current native audio player opens local URIs and cannot safely seek an incomplete `.part` file: Range restarts/truncation, a host disconnect or cancellation, under-runs, and unknown final duration would make sync/seek state unreliable, and playback could trust bytes that later fail SHA-256 verification. Instead, prefetching (`Off` / `Next song` / `Next 3` / `Whole queue`) plus native digest/stream tuning reduces time-to-ready while preserving Range resume, corruption rejection, deterministic seeking and temp-file recovery. A future hybrid design would need a native range-backed cache/player that verifies chunks and handles under-run/disconnect explicitly, verified on physical devices.
- **Host stream and transfer diagnostics.** Track downloads use 512 KiB native reads/writes, at most two socket writes in flight per response, and one reused `error`/`close` listener pair per response instead of re-registering listeners for every chunk. Lazy Expo filesystem imports are shared across simultaneous guest streams. `TransferMetrics` can attribute host file reads, host socket-write waits, guest receive intervals, resumed-prefix reads, guest sink writes, JS/native hashes, promotion and SQLite insertion; host and guest engine hooks emit these as `[JamSync:transfer]` logcat diagnostics.
- **Prefetch scheduling.** The guest uses `planLibraryTransfer` with the saved policy. It confirms local files by SHA-256, checks the host manifest (or falls back to queue metadata for older hosts), skips current-track downloads (those get exclusive priority), and runs missing queue window tracks with at most two workers. Queue changes, policy changes and manifest refreshes cancel stale workers; their `.part` files remain for resume.
- **Experimental hybrid HTTP streaming — investigated, postponed.** The current architecture downloads a complete verified local copy before playback, then syncs a native local player. Hybrid streaming (play while downloading over Range requests) was evaluated and intentionally not implemented: it would require reliable mid-stream seeks/restarts in the native player, careful interaction with host seeks/reconnects/queue changes, and on-device validation that cannot be performed in this environment. The existing full-file path preserves reliable clock alignment and corruption detection; the new resumable downloader reduces repeat cost. Revisit only with device measurements showing a meaningful time-to-first-audio gain that does not risk sync reliability.

## Networking notes

- **Same Wi-Fi, no client isolation.** Many guest networks and some routers block device-to-device traffic; if nearby discovery never shows the host, the QR code or manual address still works as long as direct LAN packets are allowed.
- **iOS Local Network permission** (`NSLocalNetworkUsageDescription`, `NSBonjourServices: ["_jamsync._tcp"]`) is requested the first time a device hosts, discovers or connects. If it was denied, enable it in Settings → Privacy & Security → Local Network.
- **Android hotspot.** When there is no Wi-Fi, one phone can share a hotspot and the other joins it. Either phone can host on Android: JamSync reads the hotspot interface's LAN address when hosting (`modules/jamsync-network`) and pins guest traffic to that Wi-Fi so mobile data does not steal the connection. If mDNS is blocked, scan the QR code or type the `ip:port` shown on the host screen.
- **Cleartext HTTP.** Because JamSync serves audio over plain HTTP/WS on the LAN, `app.json` enables `NSAllowsArbitraryLoads`/`NSAllowsLocalNetworking` on iOS and `usesCleartextTraffic` via `expo-build-properties` on Android. This is deliberate for a local-network-only app; do not repurpose this config for internet traffic.
- **Discovery blocked?** Discovery uses multicast DNS. Some networks block multicast; QR/manual entry remains available. Discovery failures are non-fatal and surfaced as hints.
- **Background audio.** `expo-audio` is configured with `shouldPlayInBackground` and a lock-screen now-playing panel; iOS has `UIBackgroundModes: ["audio"]` and Android gets the media playback foreground service from the `expo-audio` config plugin. When a guest returns to the foreground it forces a fresh clock burst and hard seek. When the host app is backgrounded, the host player keeps playing; guests resync when they return or reconnect.
- **Sessions are LAN-only and ephemeral.** Closing or ending the host session stops the server and disconnects guests.

## Publishing `@jamsync/core`

`@jamsync/core` is designed to be reused by other playback apps. It has only one runtime dependency (`zod`) and no React Native imports.

```bash
cd packages/core
npm run typecheck
npm test
npm run build          # tsc -> dist/ (CommonJS + .d.ts, importable from both require() and ESM import)
npm pack --dry-run     # inspect the tarball: dist, src, README.md
npm publish --access public
```

Consumer usage (React Native/Metro resolves the `react-native` source condition; Node resolves `dist/`):

```ts
import {
  HostPlayback,
  ClockSynchronizer,
  SyncController,
  parseClientMessage,
  parseServerMessage,
  encodeMessage,
  PROTOCOL_VERSION,
} from '@jamsync/core';
```

See [`packages/core/README.md`](packages/core/README.md) for API details.

## Verification status

- `@jamsync/core`: 62 Vitest tests pass (protocol, clock/sync simulation, host playback including ordered queues, library manifest build/compare); strict typecheck and build pass.
- `@jamsync/mobile`: 152 Vitest tests pass (server request parsing, `/manifest`, track streaming/Range fallback, simultaneous guest full/range streams, ordered queue WebSocket sync, bounded write window/listener reuse/write-failure handling, native `JamSyncFiles` single-pass file/content URI copy+SHA-256 contract, native unavailable/read/write/cancel failure cleanup, large-file hash consistency and unknown-size progress, resumable download sink with native `File.digest` and JS fallback/abort handling, complete-part recovery, import/download verification and progress, host/guest transfer metrics, startup reconciliation/backup recovery, host setup search/ordered multi-select/selection persistence across search/large libraries/initial queue route params, importer concurrency/cancel/retry, folder walker, prefetch/manifest planning); strict TypeScript passes; `expo lint` passes with 0 errors and 0 warnings; Android debug assembly (`:app:assembleDebug`) succeeds; Android and iOS JS export bundles build successfully.
- **Benchmarks:** `npm run benchmark` runs the Node/Linux harness against real temp files and a local Range HTTP server (5, 10 and 50 MiB synthetic imports/downloads; 3 repetitions by default; medians; per-stage timing, read/write/hash/copy counters and RSS/CPU checkpoints). It compares hash-then-copy vs single-pass JS-mediated imports, adds synthetic Node mirrors of the native Kotlin/Swift 256 KiB sequential **file URI** and **unknown-size content-stream** copy+SHA-256 loop, sweeps import concurrency (1/2/3/4/6 workers over 6 × 5 MiB files), mirrors transport chunk sizes (128–1024 KiB), sequential vs bounded pipelining, Base64 call/listener counts, records guest download stage metrics, adds synthetic `nativeDigestMirror` download/verify timing and simultaneous 3-guest download/transport runs. It exercises production pure modules and mirrors the mobile strategies in Node; `npm run benchmark -- --compare` additionally runs legacy/Base64 import and post-download-verify mirrors. The `nativeSinglePass`/`nativeContentStream`/`nativeDigestMirror` results are **synthetic Node mirrors only**: they are **not** measurements of the Android/iOS native modules, the RN bridge, real storage/content providers, SQLite, audio decode, UI frames, Wi-Fi/hotspot throughput or physical devices. Real-device benchmarks are still required, and the synthetic concurrency sweep does not establish an optimal worker count for devices.
- **Not verified here:** physical Android/iOS devices (native `JamSyncFiles` runtime behavior over real SAF/content providers, `File.digest('SHA-256')` speed in Android MessageDigest/iOS CryptoKit, `expo/fetch` streaming, `File`/`FileHandle` append/truncate behavior, SAF folder picker permissions, SQLite migrations on device, mDNS/hotspot networking, audio-session sync, progressive playback feasibility), and iOS native compilation/Xcode tooling (Linux host). Those require an on-device build/run before release.

## More docs

- [Quickstart](./docs/QUICKSTART.md) — two phones in about a minute.
- [Gym and public Wi-Fi networks](./docs/GYM-NETWORKS.md) — client isolation, multicast, hotspot fallback.
- [Background audio](./docs/BACKGROUND-AUDIO.md) — what survives a locked screen and how to test it.

## Project layout

```
packages/core/
  src/protocol.ts     zod wire schemas, join payload parsing
  src/clock.ts        sample math + median/MAD offset estimation
  src/sync.ts         thresholds, drift planner, SyncController
  src/host.ts         HostPlayback anchor, queue, formatters, ids
  test/               protocol, clock, sync, host tests
apps/mobile/
  app.json            permissions, ATS/cleartext, plugins, background modes
  src/app/            Expo Router screens (home, library, host, join, guest, scan, settings)
  src/components/     design system components (artwork, waveform, radar, buttons, ...)
  src/lib/server/     WebSocket framing + embedded HTTP/WS server
  src/lib/            SQLite, files/hashing, library, resumable download, transfer metrics, mDNS discovery, audio session
  src/state/          app provider, host engine hook, guest engine hook
  src/theme/          colors, type, spacing
```

## License

MIT — see [LICENSE](./LICENSE).
